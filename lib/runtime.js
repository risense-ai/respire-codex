import { RuntimeClient } from '../vendor/respire-runtime-client.mjs'
import { record, validId } from './memory.js'

const READS = { status: '/v1/status/light', prompt: '/v1/prompt', 'agent-config': '/v1/agent-config', tree: '/v1/tree', taxonomy: '/v1/taxonomy' }
const FIELDS = {
  recall: ['query', 'top_k', 'type', 'project', 'related'],
  show: ['id'],
  remember: ['title', 'content', 'parent_id', 'category', 'tags', 'importance', 'project', 'memory_contract', 'summary', 'source_refs', 'valid_until', 'supersedes', 'see_also', 'operation_id', 'idempotency_key'],
  update: ['id', 'title', 'content', 'parent_id', 'category', 'tags', 'project', 'memory_contract', 'summary', 'source_refs', 'valid_until', 'supersedes', 'see_also', 'operation_id', 'idempotency_key'],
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
    if (command === 'remember') return client.write(payload)
    if (command === 'show' || command === 'update') {
      const { id, ...body } = payload
      if (typeof id !== 'string' || !id) throw new Error('invalid-memory-id')
      // Only reads resolve a prefix. Mutations always require the reviewed full ID.
      const target = command === 'show' && !validId(id) ? (await client.resolve(id)).id : id
      if (!validId(target) || !target.startsWith(id)) throw new Error('invalid-memory-id')
      const doc = await client.request(command === 'show' ? 'GET' : 'PATCH', `/v1/memories/${encodeURIComponent(target)}`, command === 'show' ? undefined : body)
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
