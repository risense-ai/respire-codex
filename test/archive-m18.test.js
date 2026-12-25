import assert from 'node:assert/strict'
import { test } from 'node:test'
import { memoryTools } from '../lib/archive.js'
import { id, next, read, update, reply, prime } from './archive-fixtures.js'

test('prompt before recall unlocks writes, including concurrent reads completing prompt first', async () => {
  for (const concurrent of [false, true]) {
    let releaseRecall, recallStarted
    const started = new Promise(resolve => { recallStarted = resolve })
    const gate = new Promise(resolve => { releaseRecall = resolve })
    const memory = memoryTools(async input => {
      if (concurrent && input.command === 'recall') { recallStarted(); await gate }
      return reply(input)
    })
    await memory.run(read('agent-config'))
    if (concurrent) {
      const recall = memory.run(read('recall'))
      await started
      await memory.run(read('prompt'))
      await memory.run(read('show'))
      await assert.rejects(memory.run(update), /read-before-write/)
      assert.throws(() => memory.finish('{"result":"nothing-to-store","ids":[]}'), /archive-unconfirmed/)
      releaseRecall()
      await recall
    } else {
      await memory.run(read('prompt'))
      await memory.run(read('recall'))
      await memory.run(read('show'))
    }
    await memory.run(update)
    assert.throws(() => memory.finish(JSON.stringify({ result: 'stored', ids: [id] })), /archive-unverified/)
    await memory.run(read('show'))
    assert.equal(memory.finish(JSON.stringify({ result: 'stored', ids: [id] })).result, 'stored')
  }
})

test('a titleless daily process diary needs no shown candidate after an empty recall', async () => {
  const calls = []
  const diaryReply = input => {
    if (input.command === 'remember') return { id, importance: 'trivial', title: '活动轨迹 2026-12-25', content: '【2026-12-25】\n【21:00】' + input.payload.content }
    if (input.command === 'show') return { id, importance: 'trivial', title: '活动轨迹 2026-12-25', content: '【2026-12-25】\n【21:00】排查并修复钩子顺序问题' }
    return reply(input)
  }
  const memory = memoryTools(async input => { calls.push(input); return diaryReply(input) })
  const diary = { command: 'remember', payload: { content: '排查并修复钩子顺序问题', importance: 'trivial' } }
  await assert.rejects(memory.run(diary), /read-before-write/)
  await memory.run(read('agent-config'))
  assert.deepEqual(await memory.run(read('recall')), { hits: [] })
  await assert.rejects(memory.run(diary), /read-before-write/)
  await memory.run(read('prompt'))
  assert.equal(memory.shown.size, 0)
  await assert.rejects(memory.run({ command: 'remember', payload: { content: 'durable', title: 'Decision.', importance: 'important' } }), /read-before-write/)
  await assert.rejects(memory.run({ ...diary, payload: { ...diary.payload, title: 'Titled diary' } }), /read-before-write/)
  await assert.rejects(memory.run({ ...diary, payload: { ...diary.payload, parent_id: id } }), /read-before-write/)
  await memory.run(diary)
  assert.equal(calls.at(-1).command, diary.command)
  assert.equal(calls.at(-1).payload.content, diary.payload.content)
  assert.equal(calls.at(-1).payload.importance, diary.payload.importance)
  assert.match(calls.at(-1).payload.operation_id, /^[0-9a-f-]{36}$/)
  assert.throws(() => memory.finish(JSON.stringify({ result: 'stored', ids: [] })), /archive-unverified/)
  await memory.run(read('show'))
  assert.equal(memory.finish(JSON.stringify({ result: 'stored', ids: [id] })).result, 'stored')
  const unconfirmed = memoryTools(async input => reply(input))
  for (const command of ['recall', 'prompt']) await unconfirmed.run(read(command))
  await assert.rejects(unconfirmed.run(diary), /mode-unconfirmed/)
})

test('post-write show validates content and metadata before marking archive verified', async () => {
  for (const badShow of [
    { id, importance: 'trivial', content: 'unrelated body' },
    { id, importance: 'important', content: '【2026-12-25】\n【21:00】process diary' },
  ]) {
    const memory = memoryTools(async input => {
      if (input.command === 'remember') return { id, importance: 'trivial', content: '【2026-12-25】\n【21:00】process diary' }
      if (input.command === 'show') return badShow
      return reply(input)
    })
    for (const command of ['agent-config', 'recall', 'prompt']) await memory.run(read(command))
    await memory.run({ command: 'remember', payload: { content: 'process diary', importance: 'trivial' } })
    await assert.rejects(memory.run(read('show')), /invalid-readback/)
    assert.throws(() => memory.finish(JSON.stringify({ result: 'stored', ids: [] })), /archive-unverified/)
  }
  for (const badShow of [
    { id, importance: 'important', title: 'Wrong title', parent_id: id, content: 'durable fact' },
    { id, importance: 'important', title: 'Durable title', parent_id: next, content: 'durable fact' },
    { id, importance: 'trivial', title: 'Durable title', parent_id: id, content: 'durable fact' },
    { id, importance: 'important', title: 'Durable title', parent_id: id, content: 'tampered fact' },
  ]) {
    const memory = memoryTools(async input => {
      if (input.command === 'remember') return { id, importance: 'important', title: 'Durable title', parent_id: id, content: 'durable fact' }
      if (input.command === 'show') return memory.written.has(id) ? badShow : reply(input)
      return reply(input)
    })
    await prime(memory)
    await memory.run({ command: 'remember', payload: { content: 'durable fact', title: 'Durable title', parent_id: id, importance: 'important' } })
    await assert.rejects(memory.run(read('show')), /invalid-readback/)
    assert.throws(() => memory.finish(JSON.stringify({ result: 'stored', ids: [] })), /archive-unverified/)
  }
})

test('M18 candidates compact 20 oversized entries without losing review or revision metadata', async () => {
  const entries = Array.from({ length: 20 }, (_, index) => ({ score: index / 20, entry: {
    id, title: `Candidate ${index}`, parent_id: next, importance: 'important', category: 'project',
    project: 'fixture', tags: ['m18'], created_at: '2026-01-01', updated_at: '2026-12-25',
    superseded_by: null, evidence: { record_revision: `rev-${index}` }, content: 'x'.repeat(3300),
  } }))
  const doc = { merge: entries.slice(0, 10), parent: entries.slice(10), review_token: 'review-proof', review_session: 'session-one', truncated: true, total_candidates: 30, next_cursor: 'page-two' }
  const original = structuredClone(doc)
  assert.ok(Buffer.byteLength(JSON.stringify(doc)) > 72000)
  assert.ok(Buffer.byteLength(JSON.stringify(doc)) < 76000)
  const memory = memoryTools(async () => doc)
  const compact = await memory.run({ command: 'candidates', payload: { content: 'fact', limit: 20 } })
  assert.ok(Buffer.byteLength(JSON.stringify(compact)) < 12000)
  const { merge, parent, ...metadata } = compact
  assert.deepEqual(metadata, { review_token: doc.review_token, review_session: doc.review_session, truncated: true, total_candidates: 30, next_cursor: 'page-two' })
  for (const [index, candidate] of [...merge, ...parent].entries()) {
    const { content, evidence, ...fields } = entries[index].entry
    assert.deepEqual(candidate, { score: entries[index].score, entry: { ...fields, expected_revision: evidence.record_revision, preview: content.slice(0, 240) } })
  }
  assert.deepEqual(doc, original)
})

test('candidate previews count Unicode scalars, filter secrets and tolerate missing evidence', async () => {
  const doc = { merge: [
    { score: 1, entry: { id, title: 'Unicode', content: '😀'.repeat(241) } },
    { entry: { id, title: 'token=private-value', content: 'safe' } },
    { entry: { id, title: 'Safe title', content: 'token=private-value' } },
    { entry: { id, title: 'No content' } },
  ] }
  const memory = memoryTools(async () => doc)
  const compact = await memory.run({ command: 'candidates', payload: { content: 'fact' } })
  assert.equal(compact.merge.length, 2)
  assert.equal(compact.merge[0].entry.preview, '😀'.repeat(240))
  assert.equal(compact.merge[0].entry.expected_revision, null)
  assert.equal(compact.merge[1].entry.preview, '')
})

test('show exposes the evidence revision without overwriting an explicit expected_revision', async () => {
  for (const expected_revision of [undefined, 'explicit-revision']) {
    const doc = { id, content: 'body', evidence: { record_revision: 'evidence-revision' }, ...(expected_revision === undefined ? {} : { expected_revision }) }
    const memory = memoryTools(async () => doc)
    const shown = await memory.run({ command: 'show', payload: { id, review_session: 'session' } })
    assert.equal(shown.expected_revision, expected_revision ?? 'evidence-revision')
    assert.equal(doc.expected_revision, expected_revision)
  }
})
