import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { exec } from 'node:child_process'
import { handleHook } from '../lib/hook.js'
import { archiveTurn } from '../lib/archive.js'
import { keyOf } from '../lib/state.js'
import { containsSecret, recallText } from '../lib/memory.js'
import { containsSecret as runtimeContainsSecret } from '../vendor/respire-runtime-client.mjs'

const hit = { id: '12345678-1234-1234-1234-123456789012', title: '项目使用TypeScript', score: 0.8 }
const base = { session_id: 'session', turn_id: 'turn', cwd: process.cwd(), prompt: '项目约定是什么', hook_event_name: 'UserPromptSubmit' }
const textOf = output => output.hookSpecificOutput?.additionalContext ?? ''

async function fixture(t, call = async () => ({ hits: [{ memory: hit, score: hit.score }] })) {
  const dataDir = await mkdtemp(join(tmpdir(), 'respire codex '))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  return { dataDir, call, showStatus: false, archive: async () => ({ result: 'nothing-to-store', records: [], calls: 2 }) }
}

test('Stop completes pending pre-submission failures and persists only safe phases for unknown commits', async t => {
  for (const stage of ['connect_health', 'prewrite_health', 'queue_timeout', 'receipt_not_found', 'commit_unknown', 'unsafe phase', 'recovery_show']) {
    const calls = []
    const options = await fixture(t, async input => {
      calls.push(input)
      if (input.command === 'agent-config') return { readonly: false, memory_off: false, workspace_mode: 'normal' }
      if (input.command === 'recall') return { hits: [] }
      if (input.command === 'prompt') return { instructions: 'policy' }
      if (stage === 'recovery_show') {
        if (input.command === 'receipt') return { outcome: 'committed', memory_id: hit.id }
        if (input.command === 'show' && calls.some(call => call.command === 'receipt')) {
          throw Object.assign(new Error('readback unavailable'), { status: 503 })
        }
      }
      if (input.command === 'show') return { id: hit.id, content: 'body' }
      if (input.command === 'receipt') throw Object.assign(new Error('private receipt text'), { status: stage === 'receipt_not_found' ? 404 : 503 })
      if (input.command === 'update') throw Object.assign(new Error('private write text'), {
        status: 503, phase: stage.endsWith('_health') ? stage : 'request', serverPhase: stage === 'recovery_show' ? 'commit_unknown' : stage,
      })
      assert.fail('unexpected command')
    })
    let toolFailure
    options.archive = (event, args) => archiveTurn(event, { ...args, connect: handlers => ({
      notify() {}, close() {}, exited: new Promise(() => {}),
      async request(method, params) {
        if (method === 'config/read') return { config: {} }
        if (method === 'thread/read') return { thread: {} }
        if (method === 'thread/turns/list') return { data: [{ id: base.turn_id, items: params.itemsView === 'full' ? [{ type: 'agentMessage', text: 'Checked task' }] : [] }], nextCursor: null }
        if (method === 'thread/start') return { thread: { id: 'worker' } }
        if (method === 'turn/start') {
          for (const command of ['agent-config', 'recall', 'prompt', 'show', 'update']) {
            const payload = command === 'show' ? { id: hit.id } : command === 'recall' ? { query: 'task' } : command === 'update' ? { id: hit.id, title: 'Fact', content: 'Fact' } : {}
            const response = await handlers.onRequest({ method: 'item/tool/call', params: { tool: 'respire_memory', arguments: { command, payload } } })
            if (command === 'update') toolFailure = response
            else assert.equal(response.success, true)
          }
          handlers.onNotification({ method: 'item/completed', params: { item: { type: 'agentMessage', text: '{"result":"pending","ids":[]}' } } })
          handlers.onNotification({ method: 'turn/completed', params: { turn: { status: 'completed' } } })
        }
        return {}
      },
    }) })
    await handleHook(base, options)
    const result = await handleHook({ ...base, hook_event_name: 'Stop' }, options)
    const state = JSON.parse(await readFile(join(options.dataDir, 'sessions', `${keyOf(base.session_id)}.json`), 'utf8'))
    const archive = state.turns[keyOf(base.turn_id)].archive
    assert.equal(toolFailure.success, false)
    const definitive = !['commit_unknown', 'unsafe phase', 'recovery_show'].includes(stage)
    if (definitive) {
      assert.deepEqual(result, {})
      assert.equal(archive.status, 'completed')
      assert.equal(archive.result, 'pending')
      assert.match(toolFailure.contentItems[0].text, /No write was committed/)
      assert.ok(toolFailure.contentItems[0].text.includes(stage === 'queue_timeout' ? 'request' : stage))
      assert.ok(toolFailure.contentItems[0].text.includes('{"result":"pending","ids":[]}'))
    } else {
      assert.equal(archive.status, 'unconfirmed')
      if (stage === 'recovery_show') {
        assert.equal(calls.filter(call => call.command === 'show').length, 2)
        assert.deepEqual(archive.records, [hit.id])
      }
      assert.equal(archive.error, 'archive-unconfirmed')
      assert.equal(archive.failurePhase, 'commit_unknown')
      assert.ok(result.systemMessage.includes('archive-unconfirmed'))
      assert.ok(!JSON.stringify(archive).includes('private'))
      assert.ok(!JSON.stringify(archive).includes('unsafe phase'))
    }
    assert.equal(calls.filter(call => call.command === 'update').length, 1)
    assert.equal(calls.filter(call => call.command === 'receipt').length, stage.endsWith('_health') || stage === 'queue_timeout' ? 0 : 1)
  }
})

test('Stop refuses to persist malformed archive phase diagnostics', async t => {
  for (const archivePhase of ['secret=value', 'x'.repeat(65), 123, null]) {
    const options = await fixture(t)
    options.archive = async () => { throw Object.assign(new Error('archive-unconfirmed'), { archivePhase }) }
    await handleHook(base, options)
    await handleHook({ ...base, hook_event_name: 'Stop' }, options)
    const state = JSON.parse(await readFile(join(options.dataDir, 'sessions', `${keyOf(base.session_id)}.json`), 'utf8'))
    assert.equal(Object.hasOwn(state.turns[keyOf(base.turn_id)].archive, 'failurePhase'), false)
  }
})

test('recall injects bounded titles and archives silently only once', async t => {
  const calls = []
  const options = await fixture(t, async args => { calls.push(args); return { hits: [{ memory: hit, score: hit.score }] } })
  assert.match(textOf(await handleHook(base, options)), /auto-recall.*\n.*12345678/s)
  assert.equal(calls[0].command, 'recall')
  const stop = { ...base, hook_event_name: 'Stop', stop_hook_active: false }
  let archives = 0
  options.archive = async () => { archives++; return { result: 'nothing-to-store', records: [], calls: 2 } }
  assert.deepEqual(await handleHook(stop, options), {})
  assert.deepEqual(await handleHook(stop, options), {})
  assert.equal(archives, 1)
  assert.equal(calls.length, 1)
  await handleHook({ ...base, turn_id: 'next-user' }, options)
  assert.equal(calls.length, 2)
})

test('索引待就绪和明确禁止重试的 503 不重放，也不发起收尾补查', async t => {
  for (const failure of [
    { status: 503, code: 'index_pending' },
    { status: 503, problem: { code: 'index_pending' } },
    { status: 'fail', error: { code: 503 }, summary: { reason: 'index_pending' } },
    { status: 503, problem: { retryable: false } },
  ]) {
    let reads = 0, archives = 0
    const options = await fixture(t, async () => {
      reads++
      if (failure.status === 'fail') return failure
      throw Object.assign(new Error('index pending'), failure)
    })
    options.archive = async () => { archives++ }
    assert.match(textOf(await handleHook(base, options)), /Automatic recall failed/)
    await handleHook({ ...base, hook_event_name: 'Stop' }, options)
    assert.equal(reads, 1)
    assert.equal(archives, 0)
  }
})

test('自动召回首次 503 后只补查一次，恢复时只提示真实候选数', async t => {
  let reads = 0
  const options = await fixture(t, async () => {
    if (++reads === 1) throw Object.assign(new Error('private'), { status: 503 })
    return { hits: [{ memory: hit, score: hit.score }] }
  })
  const context = textOf(await handleHook(base, { ...options, showStatus: true }))
  assert.equal(reads, 2)
  assert.match(context, /Memory: 1 found/)
  assert.doesNotMatch(context, /Automatic recall failed|private/)
})

test('持续 503 后保留失败提示，Stop 独立检查并仅归档一次', async t => {
  const calls = []
  const options = await fixture(t, async ({ command }) => {
    calls.push(command)
    if (command === 'agent-config') return { memory_off: false, readonly: false, workspace_mode: 'normal' }
    return calls.length <= 2 ? { status: 'fail', error: { code: 503 }, hits: [] } : { hits: [] }
  })
  let archives = 0
  options.archive = async (event, { call }) => {
    archives++
    assert.deepEqual(await call({ command: 'recall' }), { hits: [] })
    return { result: 'nothing-to-store', records: [] }
  }
  assert.match(textOf(await handleHook(base, options)), /Automatic recall failed \(503\)/)
  const stop = { ...base, hook_event_name: 'Stop' }
  await Promise.all([handleHook(stop, options), handleHook(stop, options)])
  assert.equal(archives, 1)
  assert.deepEqual(calls, ['recall', 'recall', 'agent-config', 'recall'])
  assert.match(textOf(await handleHook({ ...base, turn_id: 'next' }, { ...options, showStatus: true })), /Last save: not needed/)
})

test('复查必须确定可写，模式查询仍失败时仅留下未确认回执', async t => {
  for (const mode of [{ memory_off: true }, { readonly: true }, { status: 'error', readonly: false, memory_off: false, workspace_mode: 'normal' }, {}, null]) {
    const options = await fixture(t, async ({ command }) => {
      if (command === 'recall' || !mode) throw Object.assign(new Error('private'), { code: 'timeout' })
      return mode
    })
    let archives = 0
    options.archive = async () => { archives++ }
    await handleHook(base, options)
    const stop = { ...base, hook_event_name: 'Stop' }
    const output = await handleHook(stop, options)
    const paused = mode?.memory_off || mode?.readonly
    if (paused) assert.deepEqual(output, {})
    else assert.match(output.systemMessage, /unconfirmed/)
    assert.deepEqual(await handleHook(stop, options), {})
    assert.equal(archives, 0)
  }
})

test('拒绝访问、计划模式、敏感输入和取消均不会转入故障补查', async t => {
  for (const [event, failure, count] of [
    [base, { status: 403 }, 1],
    [{ ...base, permission_mode: 'plan' }, { code: 'timeout' }, 1],
    [{ ...base, prompt: '记：password=hidden' }, {}, 0],
    [base, { status: 503 }, 1],
  ]) {
    const abort = new AbortController()
    let calls = 0
    const options = await fixture(t, async () => {
      calls++
      if (failure.status === 503) abort.abort()
      throw failure
    })
    options.archive = async () => { calls++ }
    await handleHook(event, { ...options, signal: abort.signal })
    await handleHook({ ...event, hook_event_name: 'Stop' }, options)
    assert.equal(calls, count)
  }
})

test('收尾复查遇到一次 503 后恢复，成功后仍只运行一个归档任务', async t => {
  let checks = 0, archives = 0
  const options = await fixture(t, async ({ command }, { signal }) => {
    if (command === 'recall') throw Object.assign(new Error('timeout'), { code: 'timeout' })
    assert.equal(command, 'agent-config')
    assert.ok(signal instanceof AbortSignal)
    if (++checks === 1) throw Object.assign(new Error('unavailable'), { status: 503 })
    return { memory_off: false, readonly: false, workspace_mode: 'normal' }
  })
  options.archive = async () => { archives++; return { result: 'nothing-to-store', records: [] } }
  await handleHook(base, options)
  const stop = { ...base, hook_event_name: 'Stop' }
  assert.deepEqual(await handleHook(stop, options), {})
  assert.deepEqual(await handleHook(stop, options), {})
  assert.equal(checks, 2)
  assert.equal(archives, 1)
})

test('归档重试白名单排除新增、更新和查询反馈，未知结果不重放', async t => {
  for (const command of ['remember', 'update', 'query-log-mark']) {
    let attempts = 0
    const options = await fixture(t, async () => {
      attempts++
      throw Object.assign(new Error('unavailable'), { status: 503 })
    })
    options.archive = async (event, { call }) => call({ command })
    await handleHook({ ...base, prompt: '记住：归档测试' }, options)
    const stop = { ...base, hook_event_name: 'Stop' }
    assert.match((await handleHook(stop, options)).systemMessage, /unconfirmed/)
    assert.deepEqual(await handleHook(stop, options), {})
    assert.equal(attempts, 1)
  }
})

test('explicit storage stays pending until Stop archives once without foreground engine calls', async t => {
  let calls = 0, archives = 0
  const options = await fixture(t, async () => { calls++; throw new Error('must not call the engine') })
  options.archive = async () => { archives++; return {} }
  for (const [index, prefix] of ['记：', '存：', '记录：', '记住：', 'remember:'].entries()) {
    const event = { ...base, turn_id: `prefix-${index}`, prompt: `${prefix}项目使用TypeScript` }
    const text = textOf(await handleHook(event, options))
    for (const phrase of ['Nothing was written', 'the worker MUST read GET /v1/agent-config, recall same-subject candidates, then read GET /v1/prompt for the complete policy', 'background worker handles this storage request at Stop', 'without a foreground memory write or a success claim', 'show their full bodies', 'Prefer update, then remember with parent_id for new facts', 'GET /v1/taxonomy or GET /v1/tree', 'permitted ONLY AFTER', 'DO NOT retry automatically or claim success', 'Verification does not authorize an automatic retry', 'After every actual write, the worker MUST read it back with show', 'no justified parent exists, the worker MUST remain pending', 'DO NOT execute the engineering task']) assert.ok(text.includes(phrase), phrase)
    assert.doesNotMatch(text, /Saved:|may have been written/)
    assert.match(textOf(await handleHook(event, options)), /background worker handles the original storage request at Stop/)
    assert.equal(archives, index)
    const stop = { ...event, hook_event_name: 'Stop' }
    assert.deepEqual(await handleHook(stop, options), {})
    assert.deepEqual(await handleHook(stop, options), {})
    assert.equal(archives, index + 1)
  }
  assert.equal(calls, 0)
  assert.equal(archives, 5)
  const files = await readdir(join(options.dataDir, 'sessions'))
  assert.doesNotMatch(await readFile(join(options.dataDir, 'sessions', files[0]), 'utf8'), /TypeScript|项目|记住/)
})

test('pending handoff differs from an unknown actual write outcome', async t => {
  const options = await fixture(t, async () => assert.fail('a prefix does not send a write'))
  const text = textOf(await handleHook({ ...base, prompt: '存：项目约定' }, options))
  assert.match(text, /hook made no write request/)
  assert.match(text, /background worker handles this storage request at Stop/)
  assert.doesNotMatch(text, /MUST resolve this storage request in this turn/)
  const { RULES } = await import('../lib/memory.js')
  assert.match(RULES, /background worker handles this storage request at Stop/)
  assert.match(RULES, /wait for the background worker at Stop/)
  assert.doesNotMatch(RULES, /MUST resolve this storage request in this turn/)
})

test('secret, skip, empty, plan and paused inputs do not write', async t => {
  let calls = 0
  const options = await fixture(t, async () => { calls++; return { status: 'skip' } })
  for (const [index, prompt] of ['记：password=hidden', '/nomem project', '记：', '', 'a'].entries()) {
    await handleHook({ ...base, turn_id: `skip-${index}`, prompt }, options)
  }
  await handleHook({ ...base, turn_id: 'plan', permission_mode: 'plan', prompt: '记：项目约定' }, options)
  assert.equal(calls, 0)
  assert.match(textOf(await handleHook({ ...base, turn_id: 'paused', prompt: '记：项目约定' }, options)), /store pending/)
  assert.deepEqual(await handleHook({ ...base, turn_id: 'paused', hook_event_name: 'Stop' }, options), {})
})

test('sessions and concurrent duplicate prefix events stay pending without writes', async t => {
  const options = await fixture(t, async () => assert.fail('no engine call'))
  const event = { ...base, prompt: 'remember: confirmed fact' }
  const results = await Promise.all([handleHook(event, options), handleHook(event, options)])
  for (const result of results) assert.match(textOf(result), /store pending/)
  assert.match(textOf(await handleHook({ ...event, session_id: 'other' }, options)), /background worker handles this storage request at Stop/)
})

test('Stop guards missing turn, active continuation, failed recall and duplicate text new turn', async t => {
  const options = await fixture(t)
  const stop = { ...base, hook_event_name: 'Stop' }
  assert.deepEqual(await handleHook(stop, options), {})
  await handleHook(base, options)
  assert.deepEqual(await handleHook({ ...stop, stop_hook_active: true }, options), {})
  assert.deepEqual(await handleHook(stop, options), {})
  const failure = await fixture(t, async () => { throw new Error('timeout') })
  await handleHook(base, failure)
  assert.deepEqual(await handleHook(stop, failure), {})
})

test('SessionStart restores rules on startup, resume, compact and fork, reports unavailable engine', async t => {
  const options = await fixture(t, async () => ({ readonly: true, memory_off: true, workspace_mode: 'off' }))
  for (const source of ['startup', 'resume', 'compact', 'fork']) {
    const output = textOf(await handleHook({ ...base, hook_event_name: 'SessionStart', source }, options))
    assert.match(output, /memory layer/)
    assert.match(output, /paused, read-only/)
    assert.match(output, /never force a write/)
  }
  assert.match(textOf(await handleHook({ ...base, hook_event_name: 'SessionStart' }, { call: async () => { throw Error('secret') } })), /Runtime unavailable/)
})

test('invalid input, missing data and corrupt state fail without writing memories', async t => {
  await assert.rejects(handleHook({}), /invalid-input/)
  assert.match((await handleHook(base, { dataDir: '', call: () => assert.fail() })).systemMessage, /PLUGIN_DATA/)
  const options = await fixture(t)
  await handleHook(base, options)
  const { writeFile } = await import('node:fs/promises')
  const [file] = await readdir(join(options.dataDir, 'sessions'))
  await writeFile(join(options.dataDir, 'sessions', file), 'invalid')
  await assert.rejects(handleHook({ ...base, turn_id: 'other' }, options), /invalid-state/)
  const parent = hit.id
  const requests = []
  const pre = (command, tool_name = 'Bash', tool_input = { command }) => handleHook({ ...base, hook_event_name: 'PreToolUse', tool_name, tool_input }, {
    call: async args => { requests.push(args); return { id: parent, content: 'real parent body' } },
  })
  for (const command of [
    'rsrs remember "fact"', 'rsrs remember "fact --parent ' + parent + '"',
    'rsrs remember "fact" --parent=', 'rsrs remember "fact" --parent "$parent"',
    'env MODE=x rsrs remember "fact"', 'X=x rsrs remember "fact"', 'command rsrs remember "fact"',
    '>out rsrs remember fact', '2>/dev/null rsrs remember fact', 'rsrs >out remember fact --importance important --force',
    'rsrs 2>/dev/null remember fact', 'rsrs 2>&1 remember fact', 'echo $(rsrs remember fact)', 'echo "$(rsrs remember fact)"',
    'rsrs remember fact --importance trivial --merge-ids A,B',
    'npx rsrs remember fact', 'command -- rsrs remember fact', 'env -- rsrs remember fact',
    "bash -c 'rsrs remember fact --force'", "bash -lc 'rsrs remember fact --force'",
    "pwsh -NoProfile -NonInteractive -Command 'rsrs remember fact --force'", 'echo `rsrs remember fact --force`',
    'rsrs --model-task-id audit remember fact', 'rsrs --progress-id=audit remember fact',
    'rsrs remember "fact" --force=false --parent ' + parent,
    'rsrs update ' + parent + ' --clear-parent', 'rsrs update ' + parent + ' --clear-parent=true',
    'rsrs update ' + parent + ' --parent=not-an-id', 'rsrs update ' + parent + ' --parent ""',
    'echo done && rsrs remember "fact"', 'rsrs remember "$fact" --parent ' + parent,
    'rsrs remember "fact" --parent ' + parent + ' | cat',
    'rsrs remember --help',
    'rsrs remember "process diary" --importance=trivial', 'rsrs update ' + parent + ' --content "ordinary update"',
    'rsrs update ' + parent + ' --content "--clear-parent"',
    'rsrs remember "fact --force --parent=fake" --parent ' + parent,
    'rsrs update ' + parent + ' --content "quoted --clear-parent" --parent=' + parent,
    'rsrs remember fact --parent ' + parent + ' --project project --tags a,b --type context --summary "--force in data"',
    'rsrs --client-only --json --model-task-id audit --progress-id=audit remember fact --parent ' + parent,
    'rsrs update ' + parent + ' --importance=important',
  ]) assert.equal((await pre(command)).hookSpecificOutput?.permissionDecision, 'deny', command)
  assert.equal(requests.length, 0)
  for (const command of [
    'echo "rsrs remember --force"', "echo '$(rsrs remember fact)'", "echo '`rsrs remember fact --force`'",
    "bash -c 'echo \"rsrs remember fact --force\"'", "bash -c 'rsrs recall remember --titles --json'",
    "pwsh -Command 'rsrs recall remember --titles --json'", 'rsrs recall "--force --parent=fake"',
    'rsrs recall remember --titles --json', 'rsrs --client-only --json recall remember --titles --json',
    'rsrs --addr http://example.invalid recall remember',
  ]) assert.deepEqual(await pre(command), {}, command)
  assert.equal(requests.length, 0)
  assert.deepEqual(await pre('rsrs remember "fact"', 'apply_patch'), {})
  const { hooks } = JSON.parse(await readFile(new URL('../hooks/hooks.json', import.meta.url), 'utf8'))
  const matcher = new RegExp(hooks.PreToolUse[0].matcher)
  const shells = ['Bash', 'shell', 'shell_command', 'exec_command'].flatMap(name => [name, `functions.${name}`])
  const writes = ['remember', 'update', 'attach', 'extract', 'forget', 'restore'].flatMap(action => [`mcp__respire__memory_${action}`, `functions.mcp__respire__memory_${action}`])
  for (const tool of [...shells, ...writes]) {
    assert.ok(matcher.test(tool), tool)
    assert.equal((await pre('rsrs remember fact', tool, { command: 'rsrs remember fact', content: 'fact', parent, force: true })).hookSpecificOutput?.permissionDecision, 'deny', tool)
  }
  for (const tool of ['mcp__respire__memory_recall', 'functions.mcp__respire__memory_recall', 'other.exec_command', 'functions.exec_command.extra']) {
    assert.equal(matcher.test(tool), false, tool)
    assert.deepEqual(await pre('', tool, { query: 'remember' }), {})
  }
  const endpoint = 'http://127.0.0.1:15169/v1/memories'
  for (const command of [
    `curl -XPOST ${endpoint}`, `curl -XDELETE ${endpoint}/${parent}`,
    `curl -d@body.json ${endpoint}`, `curl --data-binary=@body.json ${endpoint}`,
    `curl -Tbody.json ${endpoint}`, `curl -Fcontent=fact ${endpoint}`,
    `curl -X GET -d@body.json ${endpoint}`, `curl -K config ${endpoint}`,
    `Invoke-RestMethod -Method Post -Uri ${endpoint} -Body '{}'`,
    `Invoke-WebRequest -Method Patch -Uri ${endpoint}/${parent} -Body '{}'`,
    `node -e "fetch('${endpoint}', {method:'POST', body:'{}'})"`,
    `node -e "require('http').request('${endpoint}', {method:'PATCH'})"`,
    `python -c "import urllib.request; urllib.request.urlopen('${endpoint}', b'{}')"`,
    `python -c "import requests; requests.post('${endpoint}', json={})"`,
    `bash -c 'curl -d@body.json ${endpoint}'`,
    `pwsh -Command 'Invoke-RestMethod -Method Post ${endpoint}'`,
    ...[';', '&', '&&', '|', '||', '>', '<', '\n'].map(separator => `curl -XPOST ${endpoint}${separator}echo done`),
    ...['//memories', '/./memories', '/nested/../memories', '/memories/recall/../' + parent, '/%2e/memories', '/memories/resolve/%2e%2e/' + parent].map(path => `curl -XPOST http://127.0.0.1:15169/v1${path}`),
    `curl -XPOST ${endpoint}$suffix`, `curl -XPOST ${endpoint}\${suffix}`,
    `curl -XPOST ${endpoint}/recall$suffix`, `curl -XPOST \${base}/v1/memories`,
    `curl \${base}/v1/memories`, `curl ${endpoint} --header \${headers}`,
    `curl -XPOST ${endpoint}/recall/../${parent}`,
    `curl -XPOST http://127.0.0.1:15169/v1//memories/recall/../${parent}`,
  ]) {
    for (const tool of shells) {
      assert.equal((await pre(command, tool, { cmd: command })).hookSpecificOutput?.permissionDecision, 'deny', `${tool}: ${command}`)
    }
  }
  for (const command of [
    `curl ${endpoint}/${parent}`, `curl -sS -H 'Accept: application/json' -X GET ${endpoint}/${parent}`,
    `curl -I ${endpoint}/${parent}`, `curl -XGET ${endpoint}/${parent}`,
    `curl -X POST ${endpoint}/recall -d '{}'`, `curl -X POST ${endpoint}/candidates -d '{}'`,
    `curl ${endpoint}/resolve?prefix=12345678`,
    `curl http://127.0.0.1:15169/v1//memories/${parent}`,
    `curl http://127.0.0.1:15169/v1/./memories/${parent}`,
    `curl -X POST ${endpoint}/nested/../recall -d '{}'`,
    `curl -XPOST http://127.0.0.1:15169/v1/status`,
    'node -e "console.log(1)"',
  ]) assert.deepEqual(await pre(command), {}, command)
})

test('title budgets, malformed envelopes and credential heuristics', () => {
  assert.equal(containsSecret, runtimeContainsSecret)
  assert.ok(containsSecret('token=hidden'))
  assert.ok(containsSecret('Bearer abcdefgh'))
  assert.ok(containsSecret({ nested: [{ api_key: 'hidden' }] }))
  assert.equal(containsSecret({ content: 'ordinary fact' }), false)
  assert.throws(() => recallText({ status: 'ok', details: null }))
  assert.equal(recallText({ hits: [] }), '')
  assert.equal(recallText({ hits: [{ memory: { ...hit, title: 'password=hidden' }, score: hit.score }] }), '')
  assert.ok(recallText({ hits: Array(10).fill({ memory: hit, score: hit.score }) }).length <= 1500)
  const superseded = recallText({ hits: [{ memory: { ...hit, superseded_by: hit.id }, score: hit.score }] })
  assert.match(superseded, /superseded; MUST read the replacing record before using this record/)
  assert.doesNotMatch(superseded, /已被取代|先查新条/)
})

test('short ID reads unlock updates only for the returned full ID', async () => {
  const { memoryTools } = await import('../lib/archive.js')
  const { runtimeCall } = await import('../lib/runtime.js')
  const requests = [], prefixes = []
  let target = hit.id, responseId = hit.id, storedContent = 'reviewed body'
  const call = runtimeCall({
    async resolve(prefix) { prefixes.push(prefix); return { id: target } },
    async request(method, path, body) {
      requests.push({ method, path, body })
      if (path === '/v1/agent-config') return { readonly: false, memory_off: false, workspace_mode: 'normal' }
      if (path === '/v1/prompt') return { instructions: 'engine policy' }
      if (method === 'PATCH' && typeof body?.content === 'string') storedContent = body.content
      return { id: responseId, content: body?.content ?? storedContent }
    },
    async recall() { return { hits: [{ memory: hit, score: hit.score }] } },
  })
  const memory = memoryTools(call)
  for (const command of ['recall', 'prompt', 'agent-config']) await memory.run({ command, payload: {} })
  const shown = await memory.run({ command: 'show', payload: { id: hit.id.slice(0, 8) } })
  assert.equal(shown.id, hit.id)
  assert.deepEqual([...memory.shown], [hit.id])
  await assert.rejects(memory.run({ command: 'update', payload: { id: hit.id.slice(0, 8), content: 'changed', title: 'fact' } }), /show-before-update/)
  await memory.run({ command: 'update', payload: { id: shown.id, content: 'changed', title: 'fact' } })
  await memory.run({ command: 'show', payload: { id: shown.id } })
  assert.deepEqual(memory.finish(JSON.stringify({ result: 'stored', ids: [shown.id] })).records, [hit.id])
  assert.deepEqual(prefixes, [hit.id.slice(0, 8)])
  assert.deepEqual(requests.filter(request => request.path.startsWith('/v1/memories/')).map(({ method, path }) => [method, path]), [
    ['GET', `/v1/memories/${hit.id}`], ['PATCH', `/v1/memories/${hit.id}`], ['GET', `/v1/memories/${hit.id}`],
  ])
  responseId = hit.id.slice(0, -1) + '3'
  await assert.rejects(memory.run({ command: 'show', payload: { id: hit.id.slice(0, 8) } }), /invalid-readback/)
  target = '87654321-4321-4321-4321-210987654321'
  await assert.rejects(memory.run({ command: 'show', payload: { id: hit.id.slice(0, 8) } }), /invalid-memory-id/)
  await assert.rejects(memory.run({ command: 'show', payload: { id: '' } }), /invalid-memory-id/)
  const wrong = memoryTools(async () => ({ id: target, content: 'unrelated body' }))
  for (const id of ['', hit.id.slice(0, 8), hit.id]) await assert.rejects(wrong.run({ command: 'show', payload: { id } }), /invalid-readback/)
})





test('validId accepts only canonical UUIDs or 16+ char hex strings', async () => {
  const { validId } = await import('../lib/memory.js')
  for (const bad of ['--------', 12345678, null, undefined, {}, 'short', 'abcd-1234-xyz-', '12345678-1234-1234-1234-12345678901z']) {
    assert.equal(validId(bad), false, String(bad))
  }
  for (const good of [hit.id, 'abcdef0123456789', 'ABCDEF0123456789', 'f'.repeat(60)]) {
    assert.equal(validId(good), true, String(good))
  }
})

test('packaged command runs through the real platform shell with spaces in PLUGIN_ROOT', async t => {
  const options = await fixture(t)
  const { cp } = await import('node:fs/promises')
  await cp('lib', join(options.dataDir, 'lib'), { recursive: true })
  await cp('vendor', join(options.dataDir, 'vendor'), { recursive: true })
  await cp('package.json', join(options.dataDir, 'package.json'))
  const hooks = JSON.parse(await readFile('hooks/hooks.json', 'utf8'))
  const command = hooks.hooks.Stop[0].hooks[0].command
  const input = JSON.stringify({ ...base, hook_event_name: 'Stop' })
  const child = exec(command, { shell: process.platform === 'win32' ? 'powershell.exe' : '/bin/sh', env: { ...process.env, PLUGIN_ROOT: resolve(options.dataDir), PLUGIN_DATA: options.dataDir }, windowsHide: true, timeout: 10000 })
  let stdout = ''
  child.stdout.on('data', data => { stdout += data })
  child.stdin.end(input)
  await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', code => code === 0 ? resolve() : reject(Error(`exit ${code}`))) })
  assert.equal(stdout.trim(), '')
  const guardCommand = hooks.hooks.PreToolUse[0].hooks[0].command
  const guard = exec(guardCommand, { shell: process.platform === 'win32' ? 'powershell.exe' : '/bin/sh', env: { ...process.env, PLUGIN_ROOT: resolve(options.dataDir), PLUGIN_DATA: options.dataDir }, windowsHide: true, timeout: 10000 })
  let denied = ''
  guard.stdout.on('data', data => { denied += data })
  guard.stdin.end(JSON.stringify({ ...base, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'rsrs remember "missing parent"' } }))
  await new Promise((resolve, reject) => { guard.on('error', reject); guard.on('close', code => code === 0 ? resolve() : reject(Error('guard exit ' + code))) })
  assert.equal(JSON.parse(denied).hookSpecificOutput.permissionDecision, 'deny')
  for (const input of ['not-json', JSON.stringify({ ...base, prompt: 'x'.repeat(1024 * 1024) }), JSON.stringify({ ...base, hook_event_name: 'Stop' })]) {
    const failed = exec(guardCommand, { shell: process.platform === 'win32' ? 'powershell.exe' : '/bin/sh', env: { ...process.env, PLUGIN_ROOT: resolve(options.dataDir), PLUGIN_DATA: options.dataDir }, windowsHide: true, timeout: 10000 })
    let output = ''
    failed.stdout.on('data', chunk => { output += chunk })
    failed.stdin.on('error', error => { if (error.code !== 'EPIPE') throw error })
    failed.stdin.end(input)
    await new Promise((resolve, reject) => { failed.on('error', reject); failed.on('close', code => code === 0 ? resolve() : reject(Error('guard exit ' + code))) })
    assert.equal(JSON.parse(output).hookSpecificOutput.permissionDecision, 'deny')
  }
})





test('successful zero-match recall still archives once, paused and errors do not', async t => {
  for (const [name, response, expected] of [
    ['empty', { hits: [] }, 1],
    ['paused', { status: 'skip', summary: { reason: 'paused' } }, 0],
    ['error', { status: 'error', errors: ['unavailable'] }, 0],
  ]) {
    const options = await fixture(t, async () => response)
    let archives = 0
    options.archive = async () => { archives++; return { result: 'nothing-to-store', records: [], calls: 2 } }
    const event = { ...base, turn_id: name }
    await handleHook(event, options)
    await handleHook({ ...event, hook_event_name: 'Stop' }, options)
    await handleHook({ ...event, hook_event_name: 'Stop' }, options)
    assert.equal(archives, expected, name)
  }
})
