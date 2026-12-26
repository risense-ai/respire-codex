import { setTimeout as delay } from 'node:timers/promises'
import { previousNotice, recallFailureCode, visibleContext } from './visibility.js'
import { runtimeCall } from './runtime.js'
import { guardWrite } from './write-guard.js'
import { memoryStatus } from './settings.js'
import { archiveTurn } from './archive.js'
import { keyOf, withState } from './state.js'
import { RULES, STORE_PREFIX, SKIP_PREFIX, containsSecret, recallText, record } from './memory.js'

const context = (event, text) => text ? { hookSpecificOutput: { hookEventName: event, additionalContext: text } } : {}
const warning = code => ({ systemMessage: `Respire: ${code}. The current task continues; check Runtime GET /v1/health and GET /v1/status/light.` })

// 仅重试明确可重放的读取。写入与反馈即使返回 503 也不能重发。
const RETRY_READS = new Set(['status', 'agent-config', 'recall', 'candidates', 'chain', 'prompt', 'show', 'tree', 'taxonomy', 'diary-search', 'diary-fragment'])
const TRANSIENT = new Set(['502', '503', '504', 'timeout', 'transport_error', 'runtime_transport', 'runtime_unavailable'])

// 状态码相同也可能要求等待索引就绪。以 Runtime 的明确限制为准。
function mayRecover(failure) {
  return [failure, failure?.problem, failure?.error, failure?.summary].every(value =>
    value?.retryable !== false && value?.code !== 'index_pending' && value?.reason !== 'index_pending')
}

/** 仅对快速返回的临时不可用退避一次，给 30 秒输入钩子预留完整的第二次读取预算。 */
async function callRuntime(runtime, input, signal) {
  if (!RETRY_READS.has(input.command)) return runtime(input, { signal })
  const started = Date.now()
  try {
    const doc = await runtime(input, { signal })
    if (Date.now() - started > 6000 || !['fail', 'error'].includes(doc?.status) || !mayRecover(doc) || String(recallFailureCode(doc)) !== '503') return doc
  } catch (error) {
    if (!mayRecover(error) || String(recallFailureCode(error ?? {})) !== '503' || Date.now() - started > 6000) throw error
  }
  await delay(1000, undefined, { signal })
  signal?.throwIfAborted()
  return runtime(input, { signal })
}

/** 前台临时故障不等于已召回。先独立复核模式，再由归档工具重新查重、读取策略和正文。 */
async function runArchive(start, archive, event, options) {
  if (start === 'recheck') {
    // Stop 总窗口为 300 秒，原归档最多 280 秒，预检不能挤占收尾回执的时间。
    const deadline = AbortSignal.timeout(12000)
    const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline
    const mode = await options.call({ command: 'agent-config' }, { signal })
    if (['skip', 'fail', 'error'].includes(mode?.status)) throw new Error('archive-mode-unconfirmed')
    if (mode?.readonly === true || mode?.memory_off === true) return { result: 'read-only', records: [], calls: 1 }
    if (mode?.readonly !== false || mode.memory_off !== false || mode.workspace_mode !== 'normal') throw new Error('archive-mode-unconfirmed')
  }
  return archive(event, options)
}

export async function handleHook(event, { dataDir = process.env.PLUGIN_DATA, call, signal, archive = archiveTurn, showStatus, settingsFile } = {}) {
  if (!record(event) || typeof event.session_id !== 'string' || !event.session_id || typeof event.cwd !== 'string') throw new Error('invalid-input')
  const name = event.hook_event_name
  if (!['SessionStart', 'UserPromptSubmit', 'Stop', 'PreToolUse'].includes(name)) return {}
  const runtime = call ?? runtimeCall()
  const execute = (input, options = {}) => callRuntime(runtime, input, options.signal ?? signal)
  if (name === 'PreToolUse') return guardWrite(event)
  if (name === 'SessionStart') {
    let text = RULES
    try {
      await execute({ command: 'status' })
      const mode = await execute({ command: 'agent-config' })
      if (mode.memory_off !== false || mode.readonly !== false || mode.workspace_mode !== 'normal') text += '\n【respire · status】The store is paused, read-only, or its mode is unconfirmed; follow Runtime policy and never force a write.'
    } catch { text += '\n【respire · status】Runtime unavailable or access denied. Verify local Runtime discovery, account and library unlock in the Respire app. The current task continues.' }
    return context(name, text)
  }
  if (!dataDir) return warning('PLUGIN_DATA-missing')
  if (typeof event.turn_id !== 'string' || !event.turn_id) throw new Error('turn-id-missing')
  const turn = keyOf(event.turn_id)
  if (name === 'Stop') {
    const start = await withState(dataDir, event.session_id, async (state, save) => {
      const current = state.turns[turn]
      if (event.stop_hook_active || !current || current.phase !== 'done' || current.stored || current.reminded || current.continuation || current.archive) return false
      // 仅显式标记的临时故障可独立复查，旧状态、敏感输入和跳过的回合不扩大权限。
      if (!current.ready && current.recheckAtStop !== true) return false
      current.archive = { status: 'running' }
      await save(state)
      return current.recheckAtStop === true ? 'recheck' : 'ready'
    })
    if (!start) return {}
    const onProgress = async progress => withState(dataDir, event.session_id, async (state, save) => {
      const current = state.turns[turn]
      if (current?.archive?.status === 'running') {
        current.archive.progress = progress
        await save(state)
      }
    })
    let result
    try { result = { status: 'completed', ...await runArchive(start, archive, event, { call: execute, signal, onProgress }) } }
    catch (error) {
      result = { status: 'unconfirmed', error: /^[a-z-]{1,64}$/.test(error.message) ? error.message : 'archive-unconfirmed' }
      if (error.archiveProgress) result.progress = error.archiveProgress
      if (error.archiveFailure) result.failure = error.archiveFailure
      if (typeof error.archivePhase === 'string' && /^[a-z0-9_-]{1,64}$/i.test(error.archivePhase)) result.failurePhase = error.archivePhase
      if (Array.isArray(error.archiveRecords)) result.records = error.archiveRecords
      if (typeof error.method === 'string' && /^[a-z/]{1,64}$/.test(error.method)) {
        result.request = { method: error.method }
        if (Number.isSafeInteger(error.rpcCode)) result.request.code = error.rpcCode
      }
    }
    await withState(dataDir, event.session_id, async (state, save) => {
      if (state.turns[turn]) state.turns[turn].archive = result
      await save(state)
    })
    const request = result.request ? ` (${result.request.method}${result.request.code === undefined ? '' : `, JSON-RPC ${result.request.code}`})` : ''
    return result.status === 'completed' ? {} : { systemMessage: `Respire: ${result.error}${request}. The background wrap-up is unconfirmed; verify against the store first, never retry automatically. Check the Codex CLI/app-server and Runtime /v1/health.` }
  }
  let settingsWarning = ''
  if (showStatus === undefined) {
    try { showStatus = (await memoryStatus(settingsFile)).showMemoryStatus }
    catch (error) {
      showStatus = process.env.RESPIRE_MEMORY_STATUS !== '0'
      settingsWarning = `Respire: ${error.message}. Display preference not loaded; using the previous environment setting or default for now; run Respire settings to choose again. Recall and storage continue.`
    }
  }
  let current, previous, prompt, store
  let output = await withState(dataDir, event.session_id, async (state, save) => {
    if (typeof event.prompt !== 'string') throw new Error('prompt-missing')
    if (state.turns[turn]) return context(name, state.turns[turn].storePending
      ? '【respire · store pending】Nothing was written by the hook. The background worker handles the original storage request at Stop; leave it pending without a foreground memory write or a success claim. This duplicate hook event is not a completion receipt; the worker must show and verify an existing record instead of writing it again.'
      : '【respire · duplicate event】This turn was already processed or its result is unconfirmed; do not repeat the hook read/store; verify against the store when needed.')
    // Persist intent before any write. A crash must never cause an automatic retry.
    previous = showStatus ? previousNotice(state) : ''
    current = { phase: 'processing', ready: false, stored: false, reminded: false, ...(showStatus ? { noticeEligible: true } : {}) }
    state.turns[turn] = current
    state.turns = Object.fromEntries(Object.entries(state.turns).slice(-32))
    prompt = event.prompt.trim()
    if (state.continuation && prompt === state.continuation) {
      current.continuation = true
      current.phase = 'done'
      delete state.continuation
      await save(state)
      return {}
    }
    delete state.continuation
    store = STORE_PREFIX.exec(prompt)
    if (store && !containsSecret(prompt) && event.permission_mode !== 'plan' && prompt.slice(store[0].length).trim()) {
      current.storePending = true
      current.ready = true
    }
    await save(state)
  })
  if (!output) {
    let text = ''
    let recallError
    let notice = store ? 'Save: skipped' : 'Memory: skipped'
    if (!prompt || SKIP_PREFIX.test(prompt)) {
      // /nomem skips this input's recall only; the bounded stop reminder remains available.
      current.ready = !!prompt
    } else if (containsSecret(prompt)) {
      notice = 'Memory: skipped (sensitive)'
      text = '【respire · skipped】The input looks like it contains a credential and was not sent to the memory engine. Provide only the fact with the secret removed, or a safe location pointer.'
    } else if (store && event.permission_mode === 'plan') {
      notice = 'Save: read-only'
      text = '【respire · not stored】Plan mode is active; no storage is performed.'
    } else {
      try {
        if (store) {
          const content = prompt.slice(store[0].length).trim()
          if (!content) text = '【respire · not stored】The content is empty; provide the fact to save.'
          else {
            // Explicit requests stay pending until the background worker runs at Stop.
            notice = 'Save: needs review'
            text = '【respire · store pending】Nothing was written; the hook made no write request. The background worker handles this storage request at Stop through its restricted Runtime tool, subject to engine mode and permission rules. The main assistant must leave it pending without a foreground memory write or a success claim. The worker must save ONLY the stated fact; DO NOT execute the engineering task it describes. Before any write, the worker MUST read GET /v1/agent-config, recall same-subject candidates, then read GET /v1/prompt for the complete policy, and show their full bodies. Prefer update, then remember with parent_id for new facts. A new important record is permitted ONLY AFTER inspecting GET /v1/taxonomy or GET /v1/tree and reading a suitable parent with show; pass its full ID as parent_id. If no justified parent exists, the worker MUST remain pending; DO NOT guess a parent, force a root write, or downgrade to trivial. Preserve the user’s meaning. After every actual write, the worker MUST read it back with show. If an actual write outcome is unknown, DO NOT retry automatically or claim success; first verify the store read-only. Verification does not authorize an automatic retry. If already stored, the worker MUST show and verify the existing record instead of writing again.'
          }
        } else if (prompt.length >= 2) {
          const query = prompt.replace(/^\$\s*skill\s*:\s*\S+\s*/i, '').trim() || prompt
          const doc = await execute({ command: 'recall', payload: { query: query.slice(0, 8000), top_k: 5 } })
          if (['fail', 'error'].includes(doc?.status)) recallError = doc
          else {
            text = recallText(doc, showStatus ? 1200 : 1500)
            const count = (text.match(/\n- \[/g) ?? []).length
            if (doc.status === 'skip') {
              notice = doc.summary?.reason === 'paused' ? 'Memory: skipped (paused)' : 'Memory: skipped'
            } else {
              notice = count ? `Memory: ${count} found` : ''
              // An empty result and candidates filtered before injection are different evidence.
              if (!count) text = doc.hits.length
                ? '【respire · auto-recall】Automatic recall succeeded. No candidate titles were shown after filtering or applying the context limit.'
                : '【respire · auto-recall】Automatic recall succeeded with zero candidates.'
              // Successful recalls can still introduce new knowledge for Stop to archive.
              current.ready = true
            }
          }
        }
      } catch (error) {
        if (store) {
          notice = 'Save: unconfirmed'
          text = '【respire · store unconfirmed】It may have been written; verify against the store first; never retry automatically or claim success.'
        } else recallError = error ?? {}
      }
    }
    if (recallError !== undefined) {
      notice = ''
      const code = recallFailureCode(recallError)
      if (event.permission_mode !== 'plan' && !signal?.aborted && mayRecover(recallError) && TRANSIENT.has(String(code))) {
        current.recheckAtStop = true
      }
      text = `【respire · auto-recall】Automatic recall failed${code === undefined ? '' : ` (${code})`}.`
    }
    await withState(dataDir, event.session_id, async (state, save) => {
      const latest = state.turns[turn]
      if (latest?.phase === 'processing') {
        latest.ready = current.ready
        if (current.recheckAtStop) latest.recheckAtStop = true
        latest.phase = 'done'
        await save(state)
      }
    })
    output = context(name, showStatus ? visibleContext(notice, previous, text) : ['【respire · display preference】Do not output Memory, Used, or save-status labels this round, and do not carry over display instructions from earlier rounds; recall, storage, and necessary error diagnostics continue as usual.', text].filter(Boolean).join('\n'))
  }
  return settingsWarning ? { ...output, systemMessage: settingsWarning } : output
}

export async function main({ eventName } = {}) {
  const abort = new AbortController()
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => abort.abort())
  let event
  try {
    const chunks = []
    let size = 0
    for await (const chunk of process.stdin) {
      size += chunk.length
      if (size > 1024 * 1024) throw new Error('input-limit')
      chunks.push(chunk)
    }
    event = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (eventName === 'PreToolUse' && event?.hook_event_name !== eventName) throw new Error('invalid-pre-tool-input')
    const output = await handleHook(event, { signal: abort.signal })
    if (event.hook_event_name !== 'Stop' || Object.keys(output).length) console.log(JSON.stringify(output))
  } catch (error) {
    if (eventName === 'PreToolUse' || event?.hook_event_name === 'PreToolUse') {
      console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Respire: write inspection failed; DO NOT run an unverified memory write. Use a separate explicit command.' } }))
      return
    }
    console.log(JSON.stringify(['state-busy', 'state-legacy-lock'].includes(error.message)
      ? { systemMessage: `Respire: ${error.message}. Session state could not be accessed; this hook result is unconfirmed. For a legacy lock, confirm that all session hooks have stopped before removing only its .lock file. Keep the session JSON and do not replay an unconfirmed turn automatically.` }
      : warning('hook-failed')))
  }
}
