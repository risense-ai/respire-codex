import { RuntimeClient } from '../vendor/respire-runtime-client.mjs'
import { record, validId } from './memory.js'

const READS = { status: '/v1/status/light', prompt: '/v1/prompt', 'agent-config': '/v1/agent-config', tree: '/v1/tree', taxonomy: '/v1/taxonomy' }
const FIELDS = {
  recall: ['query', 'top_k', 'type', 'project', 'related'],
  candidates: ['content', 'query', 'limit', 'cursor', 'space_id'],
  show: ['id', 'review_session'],
  chain: ['id', 'depth', 'space_id'],
  remember: ['title', 'content', 'parent_id', 'category', 'tags', 'importance', 'project', 'memory_contract', 'summary', 'source_refs', 'valid_until', 'supersedes', 'see_also', 'operation_id', 'idempotency_key', 'review_token', 'allow_root', 'exact_revision'],
  update: ['id', 'title', 'content', 'parent_id', 'category', 'tags', 'project', 'memory_contract', 'summary', 'source_refs', 'valid_until', 'supersedes', 'see_also', 'operation_id', 'idempotency_key', 'expected_revision'],
  'diary-search': ['query', 'limit', 'max_chars', 'mode'],
  'diary-fragment': ['source_id', 'fragment_id', 'neighbors', 'max_chars'],
  'query-log': [],
  'query-log-mark': ['request_id', 'ids', 'good', 'source'],
  receipt: ['operation_id'],
}

export function validateRuntimeCall(command, payload) {
  const allowed = Object.hasOwn(READS, command) ? [] : Object.hasOwn(FIELDS, command) ? FIELDS[command] : undefined
  if (!allowed || !record(payload) || Object.keys(payload).some(key => !allowed.includes(key))) throw new Error('invalid-runtime-call')
}

export function runtimeCall(baseClient = new RuntimeClient()) {
  return async ({ command, payload = {} }, { signal } = {}) => {
    signal?.throwIfAborted()
    validateRuntimeCall(command, payload)
    const client = Object.assign(Object.create(Object.getPrototypeOf(baseClient)), baseClient, { signal })
    if (READS[command]) return client.request('GET', READS[command])
    if (command === 'recall') return client.recall(payload)
    if (command === 'candidates') {
      const body = { content: payload.content ?? payload.query, ...(payload.limit !== undefined ? { limit: payload.limit } : {}), ...(payload.cursor !== undefined ? { cursor: payload.cursor } : {}), ...(payload.space_id !== undefined ? { space_id: payload.space_id } : {}) }
      if (typeof body.content !== 'string' || !body.content.trim()) throw new Error('invalid-candidates-content')
      return client.candidates(body)
    }
    if (command === 'remember') {
      const body = { ...payload }
      if (body.exact_revision !== undefined && body.review_token === undefined) body.review_token = body.exact_revision
      delete body.exact_revision
      return client.write(body)
    }
    if (command === 'chain') {
      const { id, depth, space_id } = payload
      if (typeof id !== 'string' || !id) throw new Error('invalid-memory-id')
      const target = !validId(id) ? (await client.resolve(id)).id : id
      if (!validId(target) || !target.startsWith(id)) throw new Error('invalid-memory-id')
      const qs = new URLSearchParams()
      if (depth !== undefined) qs.set('depth', String(depth))
      if (space_id) qs.set('space_id', String(space_id))
      const suffix = qs.toString() ? `?${qs.toString()}` : ''
      return client.request('GET', `/v1/memories/${encodeURIComponent(target)}/chain${suffix}`)
    }
    if (command === 'show' || command === 'update') {
      const { id, ...body } = payload
      if (typeof id !== 'string' || !id) throw new Error('invalid-memory-id')
      // Only reads resolve a prefix. Mutations always require the reviewed full ID.
      const target = command === 'show' && !validId(id) ? (await client.resolve(id)).id : id
      if (!validId(target) || !target.startsWith(id)) throw new Error('invalid-memory-id')
      const { review_session } = payload
      if (command === 'show' && review_session !== undefined && (typeof review_session !== 'string' || !review_session.trim())) throw new Error('invalid-review-session')
      const suffix = command === 'show' && review_session ? `?review_session=${encodeURIComponent(review_session.trim())}` : ''
      const doc = await client.request(command === 'show' ? 'GET' : 'PATCH', `/v1/memories/${encodeURIComponent(target)}${suffix}`, command === 'show' ? undefined : body)
      if (command === 'show' && doc?.id !== target) throw new Error('invalid-readback')
      return doc
    }
    if (command.startsWith('diary-')) {
      const route = command === 'diary-search' ? 'search' : 'fragment'
      return client.request('GET', `/v1/diary/${route}?${new URLSearchParams(payload)}`)
    }
    if (command === 'query-log') return client.queryLog()
    if (command === 'query-log-mark') return client.request('POST', '/v1/query-log/mark', payload)
    return client.receipt(payload.operation_id)
  }
}
