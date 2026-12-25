import assert from 'node:assert/strict'
import { test } from 'node:test'
import { memoryTools } from '../lib/archive.js'
import { createServer } from 'node:http'
import { RuntimeClient } from '../vendor/respire-runtime-client.mjs'
import { runtimeCall } from '../lib/runtime.js'
import { id, next, read, update, reply, prime } from './archive-fixtures.js'

test('definitive non-execution clears uncertainty and permits pending or a corrected submission', async () => {
  for (const fields of [
    { code: 'candidate_review_required' }, { status: 422 },
    { status: 503, phase: 'connect_health' }, { status: 503, phase: 'prewrite_health' },
    ...['queue_full', 'queue_timeout', 'store_not_ready'].map(phase => ({ status: 503, problem: { phase } })),
    { status: 503, serverPhase: 'queue_timeout', phase: 'request' },
  ]) {
    const error = Object.assign(new Error('busy'), fields)
    let fail = true
    const calls = []
    const memory = memoryTools(async input => {
      calls.push(input)
      if (input.command === 'update' && fail) throw error
      return reply(input)
    })
    await prime(memory)
    await assert.rejects(memory.run(update), caught => caught === error && caught.preWriteUnsubmitted === true && /^[a-z0-9_-]{1,64}$/i.test(caught.failurePhase))
    assert.equal(memory.uncertain, false)
    assert.equal(memory.finish('{"result":"pending","ids":[]}').result, 'pending')
    assert.equal(calls.filter(input => input.command === 'receipt').length, 0)
    fail = false
    await memory.run(update)
    await memory.run(read('show'))
    assert.equal(memory.finish('{"result":"stored","ids":[]}').result, 'stored')
    assert.equal(Object.hasOwn(update.payload, 'operation_id'), false)
  }
})

test('ambiguous writes reconcile over HTTP exactly once, preserving readback and no duplicate mutations', async t => {
  for (const command of ['remember', 'update']) {
    for (const failure of ['conflict', 'timeout']) {
      for (const outcome of ['committed', 'missing', 'failed']) {
        const calls = []
        const health = { status: 'ready', capabilities: [], account_id: 'account', instance_id: 'fixture', generation: 1 }
        const server = createServer(async (req, res) => {
          const chunks = []
          for await (const chunk of req) chunks.push(chunk)
          const text = Buffer.concat(chunks).toString()
          const body = text ? JSON.parse(text) : undefined
          calls.push({ method: req.method, path: req.url, body })
          res.setHeader('Content-Type', 'application/json')
          if (req.url === '/v1/health') return res.end(JSON.stringify(health))
          if (req.url === '/v1/agent-config') return res.end(JSON.stringify(reply({ command: 'agent-config' })))
          if (req.url === '/v1/prompt') return res.end(JSON.stringify(reply({ command: 'prompt' })))
          if (req.url === '/v1/memories/recall') return res.end('{"hits":[]}')
          if (req.method === 'POST' || req.method === 'PATCH') {
            if (failure === 'timeout') return
            res.statusCode = 409
            return res.end(JSON.stringify({ code: 'memory_write_outcome_unknown', phase: 'commit_unknown' }))
          }
          if (req.url.startsWith('/v1/memories/receipts/')) {
            if (outcome === 'failed') return
            res.statusCode = outcome === 'missing' ? 404 : 200
            return res.end(JSON.stringify(outcome === 'missing' ? { code: 'receipt_not_found' } : { outcome: 'committed', memory_id: id }))
          }
          res.end(JSON.stringify({ id, content: 'readback' }))
        })
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
        try {
          const memory = memoryTools(runtimeCall(new RuntimeClient({ url: `http://127.0.0.1:${server.address().port}`, timeouts: { write: 60, recall: 100 } })))
          await prime(memory)
          const input = command === 'update' ? update : { command, payload: { title: 'Fact', content: 'fact', parent_id: id } }
          if (outcome === 'committed') {
            assert.deepEqual(await memory.run(input), { id, content: 'readback' })
            assert.equal(memory.uncertain, false)
            assert.throws(() => memory.finish('{"result":"stored","ids":[]}'), /archive-unverified/)
            await assert.rejects(memory.run(input), /duplicate-write/)
            await memory.run(read('show'))
            assert.equal(memory.finish('{"result":"stored","ids":[]}').result, 'stored')
          } else {
            await assert.rejects(memory.run(input), error => {
              assert.equal(error.code, failure === 'conflict' ? 'memory_write_outcome_unknown' : 'timeout')
              assert.equal(error.preWriteUnsubmitted, outcome === 'missing' ? true : undefined)
              return true
            })
            assert.equal(memory.uncertain, outcome === 'failed')
            if (outcome === 'missing') {
              assert.equal(memory.failurePhase, 'receipt_not_found')
              assert.equal(memory.finish('{"result":"pending","ids":[]}').result, 'pending')
            } else {
              assert.throws(() => memory.finish('{"result":"pending","ids":[]}'), error => error.message === 'archive-unconfirmed' && error.archivePhase === (failure === 'conflict' ? 'commit_unknown' : 'timeout'))
              await assert.rejects(memory.run(input), /read-before-write/)
            }
          }
          const mutations = calls.filter(call => call.path !== '/v1/memories/recall' && ['POST', 'PATCH'].includes(call.method))
          assert.equal(mutations.length, 1)
          const operation = mutations[0].body.operation_id
          assert.match(operation, /^[0-9a-f-]{36}$/)
          assert.deepEqual(calls.filter(call => call.path.includes('/receipts/')).map(call => [call.method, call.path]), [['GET', `/v1/memories/receipts/${operation}`]])
        } finally {
          server.closeAllConnections()
          await new Promise(resolve => server.close(resolve))
        }
      }
    }
  }
})

test('unexpected receipts and invalid recovery readbacks retain uncertainty and sanitize phases', async () => {
  for (const receipt of [null, {}, { outcome: 'pending' }, { outcome: 'committed', memory_id: 'invalid' }, { outcome: 'committed', memory_id: next }]) {
    const memory = memoryTools(async input => {
      if (input.command === 'update') throw Object.assign(new Error('private details'), { status: 503, serverPhase: 'unsafe phase with secrets' })
      if (input.command === 'receipt') return receipt
      if (input.command === 'show' && input.payload.id === next) return { id: next, content: 'different update target' }
      return reply(input)
    })
    await prime(memory)
    await assert.rejects(memory.run(update), /private details/)
    assert.equal(memory.uncertain, true)
    assert.throws(() => memory.finish('{"result":"pending","ids":[]}'), error => error.archivePhase === 'commit_unknown')
  }
})
