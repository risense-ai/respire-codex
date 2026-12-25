import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHmac } from 'node:crypto'
import { RuntimeClient, RuntimeError } from '../vendor/respire-runtime-client.mjs'
import { runtimeCall } from '../lib/runtime.js'

const id = '12345678-1234-1234-1234-123456789012'
const scope = { account_id: 'account', instance_id: 'fixture', generation: 1, data_dir: 'isolated-fixture' }
const health = { ...scope, status: 'ready', capabilities: ['auth.handshake.v1'] }

test('M18 candidates normalize query and forward pagination, rejecting empty content before HTTP', async t => {
  const { call, requests } = await fixture(t, (req, res) => res.end('{"merge":[]}'))
  await call({ command: 'candidates', payload: { query: 'fact', limit: 0, cursor: '', space_id: 'space' } })
  await call({ command: 'candidates', payload: { content: 'preferred', query: 'ignored' } })
  await call({ command: 'candidates', payload: { content: null, query: 'fallback' } })
  assert.deepEqual(requests.filter(req => req.method === 'POST').map(req => [req.url, req.body]), [
    ['/v1/memories/candidates', { content: 'fact', limit: 0, cursor: '', space_id: 'space' }],
    ['/v1/memories/candidates', { content: 'preferred' }],
    ['/v1/memories/candidates', { content: 'fallback' }],
  ])
  const before = requests.length
  for (const payload of [{}, { content: '' }, { content: '  ', query: 'ignored' }, { content: 1 }]) {
    await assert.rejects(call({ command: 'candidates', payload }), /invalid-candidates-content/)
  }
  assert.equal(requests.length, before)
})

test('M18 show sends trimmed encoded review_session and archive exposes expected_revision', async t => {
  const { memoryTools } = await import('../lib/archive.js')
  const { call, requests } = await fixture(t, (req, res) => res.end(JSON.stringify({ id, content: 'body', evidence: { record_revision: 'rev-1' } })))
  const session = 'review / 中文?&'
  const shown = await memoryTools(call).run({ command: 'show', payload: { id: '12345678', review_session: `  ${session}  ` } })
  assert.equal(shown.expected_revision, 'rev-1')
  assert.deepEqual(requests.filter(req => req.url !== '/v1/health').map(req => [req.method, req.url]), [
    ['GET', '/v1/memories/resolve?prefix=12345678'],
    ['GET', `/v1/memories/${id}?review_session=${encodeURIComponent(session)}`],
  ])
  const before = requests.length
  for (const review_session of ['', '  ', null, 123]) await assert.rejects(call({ command: 'show', payload: { id, review_session } }), /invalid-review-session/)
  assert.equal(requests.length, before)
})

test('M18 remember passes review_token to client.write without mutating input or overriding tokens', async () => {
  const writes = []
  const call = runtimeCall({ async write(body) { writes.push(body); return { id, content: body.content } } })
  const payloads = [
    { content: 'fact', exact_revision: 'legacy-review', allow_root: true },
    { content: 'fact', review_token: 'native-review' },
    { content: 'fact', exact_revision: 'legacy-review', review_token: 'preferred-review' },
  ]
  const original = structuredClone(payloads)
  for (const payload of payloads) await call({ command: 'remember', payload })
  assert.deepEqual(payloads, original)
  assert.deepEqual(writes, [
    { content: 'fact', review_token: 'legacy-review', allow_root: true },
    { content: 'fact', review_token: 'native-review' },
    { content: 'fact', review_token: 'preferred-review' },
  ])
})

test('health retries once on transient 503 and tags persistent failures before submission', async t => {
  for (const stage of ['connect_health', 'prewrite_health']) {
    for (const recover of [false, true]) {
      let calls = 0
      const { client, requests } = await fixture(t, (req, res) => res.end(JSON.stringify({ id, content: 'body' })), {
        healthHandler(req, res) {
          calls++
          const attempt = calls - (stage === 'prewrite_health' ? 1 : 0)
          if ((stage === 'prewrite_health' && calls === 1) || (recover && attempt === 2)) return res.end(JSON.stringify(health))
          res.writeHead(503, { 'Content-Type': 'application/problem+json' })
          res.end(JSON.stringify({ code: 'busy', phase: 'store_not_ready', detail: 'Starting' }))
        },
      })
      if (stage === 'prewrite_health') await client.connect()
      const work = recover && stage === 'connect_health' ? client.connect() : client.write({ content: 'fact' })
      if (recover) await work
      else await assert.rejects(work, error => error.phase === stage && error.serverPhase === 'store_not_ready' && error.status === 503)
      assert.equal(calls, stage === 'prewrite_health' ? 3 : 2)
      assert.equal(requests.filter(req => req.method === 'POST').length, recover && stage === 'prewrite_health' ? 1 : 0)
    }
  }
})

test('nonretryable health and generic health requests are never retried', async t => {
  let refuse = true
  const { client, requests } = await fixture(t, () => assert.fail('no writes'), { healthHandler(req, res) {
    if (!refuse) return res.end(JSON.stringify(health))
    res.statusCode = 503
    res.end(JSON.stringify({ code: 'busy', retryable: false }))
  } })
  await assert.rejects(client.connect(), error => error.phase === 'connect_health')
  assert.equal(requests.length, 1)
  refuse = false
  await client.connect()
  refuse = true
  await assert.rejects(client.request('GET', '/v1/health'), error => error.phase === 'request')
  assert.equal(requests.length, 3)
})

test('constructor signal cancels health backoff promptly', async t => {
  const controller = new AbortController()
  const { url, requests } = await fixture(t, () => assert.fail('no target call'), { healthHandler(req, res) {
    res.statusCode = 503
    res.end('{}')
  } })
  const client = new RuntimeClient({ url, signal: controller.signal })
  const send = client._send.bind(client)
  client._send = async (...args) => {
    try { return await send(...args) }
    catch (error) { setTimeout(() => controller.abort(), 10); throw error }
  }
  await assert.rejects(client.connect(), error => error.code === 'cancelled' && error.phase === 'connect_health')
  assert.equal(requests.length, 1)
})

test('all JSON HTTP problems retain code, detail, server phase and request stage without retries', async t => {
  for (const status of [404, 409, 422, 503]) {
    for (const field of ['detail', 'title']) {
      const problem = { code: 'memory_write_outcome_unknown', phase: 'commit_unknown', [field]: 'Problem text' }
      const { client, requests } = await fixture(t, (req, res) => {
        res.writeHead(status, { 'Content-Type': 'application/problem+json' })
        res.end(JSON.stringify(problem))
      })
      await assert.rejects(client.write({ content: 'fact' }), error => {
        assert.ok(error instanceof RuntimeError)
        assert.equal(error.message, 'Problem text')
        assert.equal(error.code, problem.code)
        assert.equal(error.status, status)
        assert.equal(error.phase, 'request')
        assert.equal(error.serverPhase, problem.phase)
        assert.deepEqual(error.problem, problem)
        return true
      })
      assert.equal(requests.filter(req => req.method === 'POST').length, 1)
    }
  }
  assert.equal(new RuntimeError('test', 'test').phase, null)
  assert.equal(new RuntimeError('test', 'test', 503, { phase: 42 }).serverPhase, null)
})

test('bodyless DELETE verifies health without adding expected_scope', async t => {
  const { client, requests } = await fixture(t, (req, res) => { res.statusCode = 204; res.end() })
  await client.request('DELETE', `/v1/memories/${id}`)
  assert.equal(requests.at(-1).body, undefined)
  await client.request('DELETE', `/v1/memories/${id}`, {})
  assert.deepEqual(requests.at(-1).body, { expected_scope: scope })
})
async function fixture(t, handler, options = {}) {
  const requests = []
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const text = Buffer.concat(chunks).toString('utf8')
    const body = text ? JSON.parse(text) : undefined
    requests.push({ method: request.method, url: request.url, body, auth: request.headers.authorization })
    response.setHeader('Content-Type', 'application/json')
    if (request.url === '/v1/health') {
      if (options.healthHandler) return options.healthHandler(request, response)
      return response.end(JSON.stringify(options.health?.() ?? health))
    }
    await handler(request, response, body)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) })
  const url = `http://127.0.0.1:${server.address().port}`
  const client = new RuntimeClient({ url, token: 'fixture-bearer', timeouts: options.timeouts })
  return { client, call: runtimeCall(client), requests, url }
}

test('Runtime HTTP transports large Unicode JSON and all memory routes without subprocesses', async t => {
  const content = '中文 "quoted" & | $(echo data);\nnext'.repeat(4000)
  const { call, requests } = await fixture(t, (req, res, body) => {
    assert.equal(req.headers.authorization, 'Bearer fixture-bearer')
    if (req.method === 'GET') return res.end(JSON.stringify({ id, content }))
    if (req.url === '/v1/memories/recall') return res.end(JSON.stringify({ hits: [{ memory: { id, title: 'project' }, score: 0.9 }] }))
    assert.deepEqual(body.expected_scope, scope)
    assert.equal(body.content, content)
    res.end(JSON.stringify({ id, content }))
  })
  const recalled = await call({ command: 'recall', payload: { query: content, top_k: 5 } })
  assert.equal(recalled.hits[0].memory.id, id)
  assert.equal((await call({ command: 'show', payload: { id: '12345678' } })).id, id)
  assert.equal((await call({ command: 'remember', payload: { content, parent_id: id } })).content, content)
  await call({ command: 'update', payload: { id, content, title: 'project' } })
  assert.deepEqual(requests.filter(req => req.url !== '/v1/health').map(req => [req.method, req.url]), [
    ['POST', '/v1/memories/recall'], ['GET', '/v1/memories/resolve?prefix=12345678'], ['GET', `/v1/memories/${id}`], ['POST', '/v1/memories'], ['PATCH', `/v1/memories/${id}`],
  ])
  assert.equal(requests.find(req => req.url === '/v1/memories/recall').body.expected_scope, undefined)
})

test('policy, status, diary and query-log marking use exact v1 schemas', async t => {
  const { call, requests } = await fixture(t, (req, res) => res.end('{}'))
  for (const command of ['status', 'prompt', 'agent-config', 'tree', 'taxonomy']) await call({ command })
  await call({ command: 'diary-search', payload: { query: '认证 & 中文', limit: 5, max_chars: 4000, mode: 'hybrid' } })
  await call({ command: 'diary-fragment', payload: { source_id: id, fragment_id: 'full/version?locator', neighbors: 1, max_chars: 4000 } })
  const mark = { request_id: id, ids: [id], good: true, source: 'model' }
  const { memoryTools } = await import('../lib/archive.js')
  await memoryTools(call).run({ command: 'query-log-mark', payload: mark })
  assert.deepEqual(requests.filter(req => req.url !== '/v1/health').map(req => req.url.split('?')[0]), ['/v1/status/light', '/v1/prompt', '/v1/agent-config', '/v1/tree', '/v1/taxonomy', '/v1/diary/search', '/v1/diary/fragment', '/v1/query-log/mark'])
  assert.equal(new URL(requests.find(req => req.url.startsWith('/v1/diary/search')).url, 'http://fixture').searchParams.get('query'), '认证 & 中文')
  assert.deepEqual(requests.at(-1).body, mark)
  const before = requests.length
  const plan = memoryTools(call, { readOnly: true })
  for (const input of [
    { command: 'query-log-mark', payload: mark },
    { command: 'remember', payload: { content: 'fact', title: 'fact', parent_id: id } },
    { command: 'update', payload: { id, content: 'fact', title: 'fact' } },
  ]) await assert.rejects(plan.run(input), /^Error: read-only$/)
  assert.deepEqual(plan.commands, [])
  for (const input of [{ command: 'agent-config', payload: { set: 'normal' } }, { command: 'update', payload: { id: 'short', content: 'fact' } }, { command: 'update', payload: { id, content: 'fact', importance: 'important' } }, { command: 'update', payload: { id, content: 'fact', importance: 'trivial' } }, { command: 'remember', payload: { content: 'password=hidden' } }]) await assert.rejects(call(input))
  assert.equal(requests.length, before)
})

test('auth, scope, redirects and malformed responses fail closed without legacy calls', async t => {
  for (const status of [401, 403, 409, 500, 307]) {
    const { call, requests } = await fixture(t, (req, res) => { res.writeHead(status, { Location: '/leak' }); res.end('password=hidden') })
    await assert.rejects(call({ command: 'remember', payload: { content: 'fact' } }), error => error.status === status && !error.message.includes('hidden'))
    assert.equal(requests.filter(req => req.method === 'POST').length, 1)
    assert.ok(requests.every(req => req.url.startsWith('/v1/')))
  }
  let generation = 1
  const changed = await fixture(t, () => assert.fail('scope mismatch must not submit a mutation'), { health: () => ({ ...health, generation: generation++ }) })
  await assert.rejects(changed.call({ command: 'remember', payload: { content: 'fact' } }), error => error.code === 'scope_mismatch')
  assert.ok(changed.requests.every(req => req.method === 'GET'))
  const broken = await fixture(t, (req, res) => res.end('password=hidden'))
  await assert.rejects(broken.call({ command: 'status' }), error => error.code === 'invalid_json' && !error.message.includes('hidden'))
})

test('unknown write outcomes are not retried and receipts are read once', async t => {
  const operation_id = 'operation/中文?one'
  let writes = 0
  const { call, requests } = await fixture(t, (req, res, body) => {
    if (req.method === 'POST') { writes++; assert.equal(body.operation_id, operation_id); res.destroy(); return }
    assert.equal(req.url, `/v1/memories/receipts/${encodeURIComponent(operation_id)}`)
    res.end(JSON.stringify({ operation_id, outcome: 'committed', memory_id: id }))
  })
  await assert.rejects(call({ command: 'remember', payload: { content: 'fact', operation_id } }), error => error.code === 'transport_error')
  const receipt = await call({ command: 'receipt', payload: { operation_id } })
  assert.equal(receipt.memory_id, id)
  assert.equal(writes, 1)
  assert.equal(requests.filter(req => req.url.includes('/receipts/')).length, 1)
})

test('HTTP timeout and hook cancellation abort real in-flight requests', async t => {
  let started
  let waiting = new Promise(resolve => { started = resolve })
  const { call } = await fixture(t, () => { started() }, { timeouts: { recall: 50 } })
  await assert.rejects(call({ command: 'status' }), error => error.code === 'timeout')
  waiting = new Promise(resolve => { started = resolve })
  const controller = new AbortController()
  const work = call({ command: 'status' }, { signal: controller.signal })
  await waiting
  controller.abort()
  await assert.rejects(work, error => error.code === 'cancelled')
  await assert.rejects(call({ command: 'remember', payload: { content: 'fact' } }, { signal: controller.signal }))

  let releaseHealth, enteredHealth
  const healthEntered = new Promise(resolve => { enteredHealth = resolve })
  const healthGate = new Promise(resolve => { releaseHealth = resolve })
  const signals = []
  const shared = Object.assign(Object.create(RuntimeClient.prototype), {
    async request() {
      signals.push(this.signal)
      enteredHealth()
      await healthGate
      this.signal?.throwIfAborted()
      return { status: 'ready' }
    },
  })
  const concurrent = runtimeCall(shared)
  const first = new AbortController(), second = new AbortController()
  const pending = concurrent({ command: 'status' }, { signal: first.signal })
  const rejected = assert.rejects(pending, error => error.name === 'AbortError')
  await healthEntered
  const unaffected = concurrent({ command: 'status' }, { signal: second.signal })
  first.abort()
  releaseHealth()
  await rejected
  assert.deepEqual(await unaffected, { status: 'ready' })
  assert.deepEqual(signals, [first.signal, second.signal])
  assert.equal(Object.hasOwn(shared, 'signal'), false)
})

test('query-log exchanges a private one-use owner proof and uses only its lease', async t => {
  const secret = Buffer.alloc(48, 7)
  const root = await mkdtemp(join(tmpdir(), 'respire runtime '))
  t.after(() => rm(root, { recursive: true, force: true }))
  let handshakes = 0
  const { url, requests } = await fixture(t, (req, res, body) => {
    if (req.url === '/v1/auth/handshake') {
      handshakes++
      assert.equal(req.headers.authorization, undefined)
      assert.deepEqual(body, { scopes: ['query-log:read'] })
      const proof = req.headers['x-respire-handshake-proof']
      assert.ok(proof.startsWith('rhp1_'))
      const bytes = Buffer.from(proof.slice(5), 'hex')
      assert.deepEqual(bytes.subarray(41), createHmac('sha256', secret.subarray(0, 32)).update('respire-local-owner-proof-v1\0').update(bytes.subarray(0, 41)).digest())
      return res.end(JSON.stringify({ access_token: 'owner-lease', token_type: 'Bearer', expires_in: 30, scopes: ['query-log:read'] }))
    }
    assert.equal(req.url, '/v1/query-log')
    assert.equal(req.headers.authorization, 'Bearer owner-lease')
    res.end(JSON.stringify({ items: [] }))
  })
  const dir = join(root, 'runtime', '.owner-credentials-fixture')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await writeFile(join(dir, 'secret'), secret, { mode: 0o600 })
  await writeFile(join(root, 'runtime', 'endpoint.json'), JSON.stringify({ url, instance_id: health.instance_id }))
  const call = runtimeCall(new RuntimeClient({ mainDataDir: root, token: 'fixture-bearer', env: {} }))
  await call({ command: 'query-log' })
  assert.equal(handshakes, 1)
  assert.equal(requests.filter(req => req.url === '/v1/query-log').length, 1)
  const remote = runtimeCall(new RuntimeClient({ url, token: 'fixture-bearer' }))
  await assert.rejects(remote({ command: 'query-log' }), error => error.code === 'owner_required')
  assert.equal(handshakes, 1)
})

test('M18 runtimeCall routes candidates, chain, expected_revision, and 422/503 ProblemDetails', async t => {
  const { url, requests } = await fixture(t, (req, res) => {
    if (req.url === '/v1/health') return res.end(JSON.stringify(health))
    if (req.url === '/v1/memories/candidates') return res.end(JSON.stringify({ merge: [] }))
    if (req.url === `/v1/memories/${id}/chain?depth=3`) return res.end(JSON.stringify({ root: id, nodes: [] }))
    if (req.url === `/v1/memories/${id}` && req.method === 'PATCH') return res.end(JSON.stringify({ id, content: 'updated' }))
    if (req.url === '/v1/memories' && req.method === 'POST') {
      res.statusCode = 422
      res.setHeader('Content-Type', 'application/problem+json')
      return res.end(JSON.stringify({ code: 'candidate_review_required', detail: 'review candidates' }))
    }
    res.statusCode = 404
    res.end('{}')
  })
  const call = runtimeCall(new RuntimeClient({ url, token: 'fixture-bearer' }))
  await call({ command: 'candidates', payload: { content: 'fact' } })
  await call({ command: 'chain', payload: { id, depth: 3 } })
  await call({ command: 'update', payload: { id, content: 'updated', expected_revision: 'rev-1' } })
  const patchReq = requests.find(r => r.method === 'PATCH' && r.url === `/v1/memories/${id}`)
  assert.equal(patchReq.body.expected_revision, 'rev-1')
  await assert.rejects(
    call({ command: 'remember', payload: { content: 'fact', importance: 'trivial' } }),
    err => err.code === 'candidate_review_required' && err.status === 422,
  )
})

test('RuntimeClient permits protocol review_token while blocking credential keys and secret values', async t => {
  const { client, call, requests } = await fixture(t, (req, res, body) => {
    assert.equal(req.url, '/v1/memories')
    assert.equal(body.review_token, 'opaque-review-proof-123')
    res.end(JSON.stringify({ id, content: body.content }))
  })
  const saved = await call({ command: 'remember', payload: { content: 'fact', review_token: 'opaque-review-proof-123' } })
  assert.equal(saved.id, id)
  const before = requests.length
  await assert.rejects(
    client.write({ content: 'fact', api_token: 'secret-value' }),
    err => err.code === 'contains_secret',
  )
  await assert.rejects(
    client.write({ content: 'fact', review_token: 'sk-1234567890123456' }),
    err => err.code === 'contains_secret',
  )
  assert.equal(requests.length, before)
})
