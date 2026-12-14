import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentSessionService } from '../src/main/kb/agents/session-service.ts'

function fixture(t, dbPath = ':memory:') {
  const source = (id, hint = 'one') => ({
    id, hint, kind: 'codex', instance: 'test', title: id, project: 'demo',
    locator: { projectPath: 'D:\\test\\demo' }
  })
  const first = '将条数上限设为 200。'
  const events = new Map([['one', [{ id: 'decision', role: 'user', text: first }]]])
  const written = []
  const suspended = []
  const deps = {
    read: async row => events.get(row.id),
    summarize: async prompt => {
      const inputs = prompt.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line))
      if (prompt.startsWith('独立复核')) {
        return JSON.stringify({
          reviews: inputs.filter(item => item.candidateId).map(item => ({candidateId: item.candidateId, verdict: 'supported'}))
        })
      }
      if (prompt.startsWith('综合归纳')) {
        return JSON.stringify({
          claims: inputs.map(({ draftId, kind, text }) => ({ kind, text, sourceIds: [draftId] }))
        })
      }
      return JSON.stringify({
        claims: inputs.filter(item => item.id && !item.historical && typeof item.text === 'string' && item.text.startsWith('将'))
          .map(item => ({ kind: 'decision', text: item.text, evidenceIds: [item.id] }))
      })
    },
    publish: async (task, claim, privacy, previous) => {
      const path = [task.key, claim.id + '.md'].join('/')
      written.push({ task, claim, privacy, previous, path })
      return path
    },
    suspend: async paths => suspended.push(...paths)
  }
  let service = new AgentSessionService(dbPath, deps)
  t.after(() => service.close())
  return {
    source, first, events, written, suspended,
    get service() { return service },
    restart() {
      service.close()
      service = new AgentSessionService(dbPath, deps)
    },
    task: (id = 'one') => service.list().find(task => task.title === id)
  }
}

test('automatic ingestion uses private publication and undo restores manual review', async t => {
  const f = fixture(t)
  f.service.discover([f.source('one')])
  await f.service.parse({ ...f.task(), ingestion: 'auto' }, 'ai')
  assert.equal(f.task().autoPublishedCount, 1)
  assert.equal(f.written[0].privacy, 'private')
  const review = f.service.review(f.task())
  assert.equal(review.claims[0].autoPublished, true)
  await f.service.undo(f.task())
  assert.deepEqual(f.suspended, [f.written[0].path])
  assert.equal(f.task().state, 'review')
  assert.equal(f.task().publishedCount, 0)
  assert.equal(Boolean(f.service.review(f.task()).claims[0].autoPublished), false)
  await f.service.publish(f.task(), [review.claims[0].id], 'normal')
  assert.equal(f.task().publishedCount, 1)
  await f.service.undo(f.task())
  assert.equal(f.suspended.length, 1)
})

test('a model-supported but numerically invented decision never auto-publishes', async t => {
  const f = fixture(t)
  f.service.discover([f.source('one')])
  f.service.deps.summarize = async p => p.startsWith('独立复核')
    ? '{"reviews":[{"candidateId":"c1","verdict":"supported","reason":"同意"}]}'
    : '{"claims":[{"kind":"decision","text":"将条数上限设为 999。","evidenceIds":["e0"]}]}'
  await f.service.parse({...f.task(),ingestion:'auto'},'ai')
  assert.equal(f.written.length,0)
})

test('a supported proposal is published privately with an unverified implementation status', async t => {
  const f = fixture(t)
  f.service.discover([f.source('one')])
  f.service.deps.summarize = async p => p.startsWith('独立复核')
    ? '{"reviews":[{"candidateId":"c1","verdict":"supported","reason":"设计"}]}'
    : '{"claims":[{"kind":"proposal","text":"可将条数上限设为 200。","evidenceIds":["e0"]}]}'
  await f.service.parse({...f.task(),ingestion:'auto'},'ai')
  assert.equal(f.written.length,1)
  assert.equal(f.written[0].privacy,'private')
  assert.equal(f.task().outcome,'published')
  assert.equal(f.task().state,'done')
  assert.equal(f.service.review(f.task()).claims[0].kind,'proposal')
  await f.service.undo(f.task())
  assert.equal(f.task().publishedCount,0)
  assert.equal(f.service.review(f.task()).claims[0].kind,'proposal')
})

test('an explicitly verified status upgrade survives same-text deduplication and replaces only after approval', async t => {
  const f = fixture(t)
  f.events.set('one', [{ id: 'design', role: 'user', text: '分页方案已实施，条数上限为 200。' }])
  f.service.discover([f.source('one')])
  f.service.deps.summarize = async prompt => {
    const implementation = f.written.length ? 'implemented' : 'unknown'
    const modelEvidence = prompt.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line))
    if (prompt.startsWith('独立复核')) {
      return JSON.stringify({ reviews: [{ candidateId: 'c1', verdict: 'supported', implementation }] })
    }
    return JSON.stringify({ claims: [{
      kind: 'proposal', text: '分页方案将条数上限设为 200。', implementation, evidenceIds: [modelEvidence[0].id]
    }] })
  }
  await f.service.parse({ ...f.task(), ingestion: 'auto' }, 'ai')
  assert.equal(f.written.length, 1)
  const original = f.written[0]
  await f.service.parse({ ...f.task(), ingestion: 'auto', reanalyze: true }, 'ai')
  assert.equal(f.task().state, 'review')
  assert.equal(f.written.length, 1)
  const upgrade = f.service.review(f.task()).claims.find(claim => claim.implementation === 'implemented')
  assert.ok(upgrade)
  assert.notEqual(upgrade.id, original.claim.id)
  await f.service.publish(f.task(), [upgrade.id], 'private')
  assert.deepEqual(f.written[1].previous, [original.path])
  assert.equal(f.task().publishedCount, 1)
})

test('summary can be reviewed and a manual cache does not silently replace auto mode', async t => {
  const f = fixture(t)
  f.service.discover([f.source('one')])
  await f.service.parse(f.task(), 'ai')
  assert.equal(f.task().state, 'review')
  await f.service.parse({ ...f.task(), ingestion: 'summary' }, 'ai')
  assert.equal(f.task().state, 'done')
  assert.equal(f.task().summaryOnly, true)
  assert.equal(f.task().outcome, 'summary')
  assert.equal(f.service.review(f.task()).claims[0].text, f.first)
  assert.equal(f.written.length, 0)
  await f.service.parse({ ...f.task(), ingestion: 'auto' }, 'ai')
  assert.equal(f.task().autoPublishedCount, 1)
  assert.equal(Boolean(f.task().summaryOnly), false)
})

test('same project duplicates are skipped and conflicts coexist with automatic results', async t => {
  const f = fixture(t)
  f.events.set('two', [
    { id: 'dupe', role: 'user', text: f.first },
    { id: 'conflict', role: 'user', text: '将条数上限设为 300。' },
    { id: 'new', role: 'user', text: '将缓存时长设为 10 秒。' }
  ])
  f.service.discover([f.source('one'), f.source('two')])
  await f.service.parse({ ...f.task(), ingestion: 'auto' }, 'ai')
  await f.service.parse({ ...f.task('two'), ingestion: 'auto' }, 'ai')
  assert.equal(f.task('two').state, 'review')
  assert.equal(f.task('two').autoPublishedCount, 1)
  assert.deepEqual(f.written.map(row => row.claim.text), [f.first, '将缓存时长设为 10 秒。'])
  assert.match(f.service.review(f.task('two')).warnings.join(' '), /不同的已发布决策/)
  await f.service.undo(f.task('two'))
  assert.deepEqual(f.suspended, [f.written[1].path])
  assert.equal(f.task().publishedCount, 1)
})

test('cancellation at the save stage does not publish or create a failed review', async t => {
  const f = fixture(t)
  f.service.discover([f.source('one')])
  let cancelled = false
  await f.service.parse({ ...f.task(), ingestion: 'auto' }, 'ai',
    ({ stage }) => { if (stage === 'save') cancelled = true }, () => cancelled).catch(() => {})
  assert.equal(cancelled, true)
  assert.equal(f.written.length, 0)
  assert.equal(f.task().state, 'new')
})

test('source changed before automatic save leaves no stale publication', async t => {
  const f = fixture(t)
  f.service.discover([f.source('one')])
  await assert.rejects(f.service.parse({ ...f.task(), ingestion: 'auto' }, 'ai', ({ stage }) => {
    if (stage === 'save') f.events.set('one', [{ id: 'changed', role: 'user', text: '将条数上限设为 500。' }])
  }), /过期/)
  assert.equal(f.written.length, 0)
})

test('simultaneous sessions cannot publish the same project knowledge twice', async t => {
  const f = fixture(t)
  f.events.set('two', [{ id: 'dupe', role: 'user', text: f.first }])
  f.service.discover([f.source('one'), f.source('two')])
  await Promise.all([
    f.service.parse({ ...f.task(), ingestion: 'auto' }, 'ai'),
    f.service.parse({ ...f.task('two'), ingestion: 'auto' }, 'ai')
  ])
  assert.deepEqual(f.written.map(row => row.claim.text), [f.first])
  assert.deepEqual(f.service.list().map(task => task.outcome).sort(), ['published', 'skipped'])
})

test('empty completed analysis can be rerun without losing the prior result on failure', async t => {
  const f = fixture(t)
  f.service.discover([f.source('one')])
  const summarize = f.service.deps.summarize
  f.service.deps.summarize = async () => '{"claims":[]}'
  await f.service.parse({...f.task(),ingestion:'auto'},'ai')
  assert.equal(f.task().state,'done')
  assert.equal(f.task().outcome,'empty')
  f.service.deps.summarize = async () => { throw Error('retryable failure') }
  await assert.rejects(f.service.parse({...f.task(),ingestion:'auto',reanalyze:true},'ai'), /模型调用失败/)
  assert.equal(f.task().outcome,'empty')
  f.service.deps.summarize = summarize
  const publish = f.service.deps.publish
  f.service.deps.publish = async () => { throw Error('retryable write failure') }
  await assert.rejects(f.service.parse({...f.task(),ingestion:'auto',reanalyze:true},'ai'), /写入审核结论失败/)
  assert.equal(f.task().outcome,'empty')
  assert.deepEqual(f.service.review(f.task()).claims, [])
  f.service.deps.publish = publish
  await f.service.parse({...f.task(),ingestion:'auto',reanalyze:true},'ai')
  assert.equal(f.task().outcome,'published')
})

test('a persisted legacy completed summary is identified and can be reanalyzed', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-agent-legacy-summary-'))
  try {
    const f = fixture(t, join(dir, 'sessions.sqlite'))
    f.service.discover([f.source('one')])
    await f.service.parse(f.task(), 'ai')
    f.service.db.exec("UPDATE versions SET done = 1, ingestion = NULL; ALTER TABLE versions DROP COLUMN outcome")
    f.restart()
    f.service.discover([f.source('one')])
    assert.equal(f.task().outcome, 'summary')
    const summarize = f.service.deps.summarize
    f.service.deps.summarize = async () => { throw Error('retryable failure') }
    await assert.rejects(f.service.parse({...f.task(), reanalyze: true}, 'ai'), /模型调用失败/)
    assert.equal(f.task().outcome, 'summary')
    assert.equal(f.service.review(f.task()).claims[0].text, f.first)
    f.service.deps.summarize = summarize
    await f.service.parse({...f.task(), ingestion: 'auto', reanalyze: true}, 'ai')
    assert.equal(f.task().outcome, 'published')
  } finally {
    t.after(() => rmSync(dir, { recursive: true, force: true }))
  }
})

test('approved items stay indexed after undo removes automatic items from a partial review', async t => {
  const f = fixture(t)
  f.events.set('two', [
    { id: 'conflict', role: 'user', text: '将条数上限设为 300。' },
    { id: 'new', role: 'user', text: '将缓存时长设为 10 秒。' },
    { id: 'filler', role: 'user', text: '谢谢，今天到这里。' }
  ])
  f.service.discover([f.source('one'), f.source('two')])
  await f.service.parse({ ...f.task(), ingestion: 'auto' }, 'ai')
  const ref = { ...f.task('two'), ingestion: 'auto' }
  await f.service.parse(ref, 'ai')
  const pending = f.service.review(ref).claims.find(claim => !claim.autoPublished)
  await f.service.publish(ref, [pending.id], 'normal')
  assert.equal(f.task('two').state, 'done')
  await f.service.undo(ref)
  assert.deepEqual(f.suspended, [f.written[1].path])
  assert.equal(f.task('two').publishedCount, 1)
  assert.equal(f.task('two').state, 'review')
  assert.deepEqual(f.service.review(ref).claims.map(claim => claim.text), [f.written[1].claim.text])
})
