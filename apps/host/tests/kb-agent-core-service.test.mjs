import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { AgentSessionService } from '../src/main/kb/agents/session-service.ts'
import { sessionKey } from '../src/main/kb/agents/core-material.ts'
import { missingReply, SourceError } from '../src/main/kb/agents/adapters/common.ts'

const row = (id, hint = 'a', overrides = {}) => ({
  id, hint, kind: 'codex', instance: 'synthetic', title: id, locator: { id }, ...overrides
})
const event = (id, text, role = 'user', status) => ({ id, text, role, status })

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kb-agent-core-'))
  const dbPath = join(dir, 'agent-sessions.sqlite')
  const material = new Map()
  const prompts = []
  const publications = []
  let response = { claims: [] }
  const deps = {
    async read(source) {
      const value = material.get(source.id)
      if (value instanceof Error) throw value
      return value ?? []
    },
    async summarize(prompt) {
      prompts.push(prompt)
      return JSON.stringify(typeof response === 'function' ? response(prompt) : response)
    },
    async publish(task, claim, privacy, previousPaths) {
      const path = `${task.key}/${claim.id}.md`
      publications.push({ task, claim, privacy, previousPaths, path })
      return path
    },
    async suspend(paths) { suspended.push(...paths) }
  }
  const suspended = []
  let service = new AgentSessionService(dbPath, deps)
  t.after(() => {
    service.close()
    rmSync(dir, { force: true, recursive: true })
  })
  return {
    get service() { return service }, dbPath, material, prompts, publications, suspended, deps,
    setResponse(value) { response = value },
    restart() {
      service.close()
      service = new AgentSessionService(dbPath, deps)
    },
    task(title) {
      const task = service.list().find((entry) => entry.title === title)
      assert.ok(task, title)
      return task
    }
  }
}

test('unchanged scans do not rewrite the SQLite ledger and a missing source is restored without reprocessing', async t => {
  const f = fixture(t)
  const rows = [row('a'), row('b')]
  f.service.discover(rows)
  f.material.set('a', [event('decision', '将上限设为 100。')])
  await f.service.parse(f.task('a'), 'local')
  const observer = new DatabaseSync(f.dbPath, {readOnly: true})
  try {
    const version = () => observer.prepare('PRAGMA data_version').get().data_version
    const before = version()
    f.service.discover(rows)
    assert.equal(version(), before)
    f.service.discover([rows[1]])
    assert.equal(f.task('a').state, 'unavailable')
    f.service.discover(rows)
    assert.equal(f.task('a').state, 'review')
    assert.equal(f.task('a').revision, 1)
  } finally { observer.close() }
})

test('missing session clock fields are derived from dated messages and survive unchanged scans and restart', async t => {
  const f = fixture(t)
  const rows = [row('history')]
  const start = '2024-05-01T10:00:00.000Z', end = '2024-05-03T17:00:00.000Z'
  f.material.set('history', [
    {...event('a', '将条数上限设为 80。'), at: start},
    {...event('b', '已收到。', 'assistant'), at: end}
  ])
  f.service.discover(rows)
  await f.service.parse(f.task('history'), 'local')
  f.restart()
  f.service.discover(rows)
  const task = f.task('history')
  assert.equal(task.startedAt, start)
  assert.equal(task.updatedAt, end)
  await f.service.publish(task, [f.service.review(task).claims[0].id], 'private')
  assert.equal(f.publications[0].task.updatedAt, end)
  f.service.discover([row('history', 'revision-2')])
  assert.equal(f.task('history').updatedAt, undefined)
})

test('a withdrawal invalidates an old decision without becoming a new decision itself', async t => {
  const f = fixture(t)
  f.material.set('a', [event('decision', '将条数上限设为 200。'), event('correction', '撤回将条数上限设为 200。')])
  f.service.discover([row('a')])
  await f.service.parse(f.task('a'), 'local')
  const claims = f.service.review(f.task('a')).claims
  assert.ok(claims.some(claim => claim.blockedReason))
  assert.equal(claims.filter(claim => !claim.blockedReason).length, 0)
})

test('Antigravity deduplicates clients, keeps a reviewed key across restarts and uses the readable body', async t => {
  const f=fixture(t)
  const app=row('a','full',{kind:'antigravity',instance:'desktop',project:'demo',locator:{projectPath:'D:\\work\\demo'}})
  const cli={...app,instance:'cli',hint:'summary',unavailable:'仅索引',parentId:'parent',locator:{}}
  f.material.set('a',[event('decision','将条数上限设为 150。')])
  f.service.discover([app])
  const original=f.task('a')
  await f.service.parse(original,'local')
  // Simulate an older ledger with separate desktop and CLI sessions.
  const ledger = new DatabaseSync(f.dbPath)
  ledger.exec('DELETE FROM antigravity_identity')
  ledger.prepare('INSERT INTO sessions(key, revision, hint, active, metadata) SELECT ?, 1, hint, 1, metadata FROM sessions WHERE key = ?')
    .run(sessionKey(cli), original.key)
  ledger.close()
  f.restart()
  f.service.discover([cli,app])
  assert.equal(f.service.list().length,1)
  assert.equal(f.task('a').key,original.key)
  assert.equal(f.task('a').state,'review')
  assert.ok(f.task('a').parentId)
  assert.equal(f.task('a').projectPath,app.locator.projectPath)
  assert.equal(JSON.stringify(f.service.review(original)).includes('work'),false)
  f.service.discover([{...app,instance:'cli'}])
  assert.equal(f.service.list().length,1)
  assert.equal(f.task('a').state,'review')
  assert.equal(f.task('a').key,original.key)
  f.service.discover([cli,app,row('a','other',{kind:'codex',title:'different'})])
  assert.equal(f.service.list().length,2)
})

test('missing final answer stays out of pending batches until the transcript changes', async t => {
  const f = fixture(t)
  const session = row('unfinished', 'partial', { kind: 'antigravity' })
  f.service.discover([session])
  f.material.set(session.id, new SourceError(missingReply))
  await assert.rejects(f.service.parse(f.task(session.id), 'ai'), /最终答复/)
  assert.equal(f.prompts.length, 0)
  assert.equal(f.publications.length, 0)
  f.restart()
  f.service.discover([session])
  assert.equal(f.task(session.id).state, 'unavailable')
  assert.equal(f.task(session.id).reason, missingReply)
  f.service.discover([{ ...session, hint: 'complete' }])
  assert.equal(f.task(session.id).state, 'new')
  f.material.set(session.id, [event('decision', '将条数上限设为 120。'), event('answer', '已确认。', 'assistant')])
  await f.service.parse(f.task(session.id), 'local')
  assert.equal(f.task(session.id).state, 'review')
})

test('processing a selected task leaves unselected work and durable review intact', async (t) => {
  const f = fixture(t)
  const rows = [row('reviewed'), row('unselected'), row('failed')]
  f.material.set('reviewed', [event('decision', '将条数上限设为 200。')])
  f.material.set('failed', new Error('raw content should not surface'))
  f.service.discover(rows)
  await f.service.parse(f.task('reviewed'), 'local')
  await assert.rejects(f.service.parse(f.task('failed'), 'local'), /读取/)
  assert.equal(f.task('failed').state, 'failed')
  assert.equal(f.task('unselected').state, 'new')
  f.restart()
  f.service.discover(rows)
  assert.equal(f.task('reviewed').state, 'review')
  assert.equal(f.service.review(f.task('reviewed')).claims[0].text, '将条数上限设为 200。')
  assert.equal(f.task('unselected').state, 'new')
})

test('same content and revised scan metadata reuse the existing review', async (t) => {
  const f = fixture(t)
  f.material.set('a', [event('decision', '将条数上限设为 200。')])
  f.service.discover([row('a')])
  await f.service.parse(f.task('a'), 'ai')
  f.service.discover([row('a', 'new-hint', { title: 'renamed' })])
  assert.equal(f.task('renamed').state, 'updated')
  await f.service.parse(f.task('renamed'), 'ai')
  assert.equal(f.prompts.length, 1)
  assert.equal(f.task('renamed').state, 'review')
})

test('an explicit choice of AI after a local review runs one model request', async (t) => {
  const f = fixture(t)
  f.material.set('a', [event('decision', '将条数上限设为 200。')])
  f.service.discover([row('a')])
  await f.service.parse(f.task('a'), 'local')
  await f.service.parse(f.task('a'), 'ai')
  await f.service.parse(f.task('a'), 'ai')
  assert.equal(f.prompts.length, 1)
})

test('a same-hint rewrite detected during parsing cannot reuse the previous preview reference', async (t) => {
  const f = fixture(t)
  f.material.set('a', [event('decision', '将条数上限设为 200。')])
  f.service.discover([row('a')])
  const task = f.task('a')
  await f.service.parse(task, 'local')
  f.material.set('a', [event('decision', '将条数上限设为 300。')])
  await assert.rejects(f.service.parse(task, 'local'), /变化|过期/)
  assert.throws(() => f.service.review(task), /过期/)
  await f.service.parse(f.task('a'), 'local')
  assert.equal(f.service.review(f.task('a')).claims[0].text, '将条数上限设为 300。')
})

test('a source rewrite after preview invalidates the reference before any publication', async (t) => {
  const f = fixture(t)
  f.material.set('a', [event('decision', '将条数上限设为 200。')])
  f.service.discover([row('a')])
  const task = f.task('a')
  await f.service.parse(task, 'local')
  const [claim] = f.service.review(task).claims
  f.material.set('a', [event('decision', '将条数上限设为 300。')])
  await assert.rejects(f.service.publish(task, [claim.id], 'normal'), /变化|过期/)
  assert.equal(f.publications.length, 0)
  assert.equal(f.task('a').state, 'updated')
  assert.throws(() => f.service.review(task), /过期/)
})

test('ignore current revision, always, and restore persist across discovery', async (t) => {
  const f = fixture(t)
  f.service.discover([row('a')])
  f.service.ignore(f.task('a'), 'revision')
  assert.equal(f.task('a').state, 'ignored')
  f.service.discover([row('a', 'next')])
  assert.equal(f.task('a').state, 'new')
  f.service.ignore(f.task('a'), 'always')
  f.service.discover([row('a', 'again')])
  assert.equal(f.task('a').state, 'ignored')
  f.service.ignore(f.task('a'), 'restore')
  assert.equal(f.task('a').state, 'new')
})

test('removed discoveries keep their review but refuse operations until available', async (t) => {
  const f = fixture(t)
  f.material.set('a', [event('decision', '将条数上限设为 200。')])
  f.service.discover([row('a')])
  await f.service.parse(f.task('a'), 'local')
  f.service.discover([])
  assert.equal(f.task('a').state, 'unavailable')
  await assert.rejects(f.service.parse(f.task('a'), 'local'), /来源/)
  f.service.discover([row('a')])
  assert.equal(f.task('a').state, 'review')
})

test('credential and confidential material never reach summarization or durable previews', async (t) => {
  const f = fixture(t)
  const password = 'SecretSyntheticPassword'
  const phone = '13700000000'
  f.material.set('a', [event('decision', `password=${password}，${phone}。将条数上限设为 200。`)])
  f.service.discover([row('a', 'a', { title: `password=${password}` })])
  const [task] = f.service.list()
  await assert.rejects(f.service.parse(task, 'ai'), /敏感|私密/)
  assert.equal(f.prompts.length, 0)
  await f.service.parse(task, 'local')
  const review = f.service.review(task)
  assert.equal(review.privateOnly, true)
  const preview = JSON.stringify(review)
  assert.equal(preview.includes(password), false)
  assert.equal(preview.includes(phone), false)
  assert.equal(readFileSync(f.dbPath).includes(Buffer.from(password)), false)
})

test('the model cannot publish unsupported claims or use fabricated evidence IDs', async (t) => {
  const f = fixture(t)
  f.material.set('a', [
    event('decision', '将条数上限设为 200。'),
    event('assistant', '生产发布已经完成。', 'assistant')
  ])
  f.setResponse((prompt) => ({
    claims: [
      { kind: 'fact', text: '生产发布已经完成。', evidenceIds: [evidenceId(prompt, '生产发布已经完成。')] },
      { kind: 'decision', text: '条数上限为 300。', evidenceIds: ['fabricated'] },
      { kind: 'decision', text: '将条数上限设为 200。', evidenceIds: [evidenceId(prompt, '将条数上限设为 200。')] }
    ]
  }))
  f.service.discover([row('a')])
  const task = f.task('a')
  await f.service.parse(task, 'ai')
  const review = f.service.review(task)
  const eligible = review.claims.filter((claim) => !claim.blockedReason)
  assert.deepEqual(eligible.map((claim) => claim.text), ['将条数上限设为 200。'])
  const blocked = review.claims.find((claim) => claim.blockedReason)
  if (blocked) await assert.rejects(f.service.publish(task, [eligible[0].id, blocked.id], 'private'), /审核|证据/)
  assert.equal(f.publications.length, 0)
  await f.service.publish(task, [eligible[0].id], 'private')
  await f.service.publish(task, [eligible[0].id], 'private')
  assert.equal(f.publications.length, 1)
})

test('append sends new events plus relevant history and preserves unrelated publications', async (t) => {
  const f = fixture(t)
  const events = [
    event('dec1', '将条数上限设为 200。'),
    event('assistant', '这是无需重复发送的中间响应。', 'assistant'),
    event('dec2', '将缓存时长设为 10 秒。')
  ]
  f.material.set('a', events)
  f.service.discover([row('a')])
  await f.service.parse(f.task('a'), 'local')
  const actual = f.service.review(f.task('a')).claims.filter((claim) => !claim.blockedReason)
  assert.equal(actual.length, 2)
  await f.service.publish(f.task('a'), actual.map((claim) => claim.id), 'normal')
  f.material.set('a', [...events, event('corrected', '更正：将条数上限设为 300。')])
  f.service.discover([row('a', 'next')])
  f.setResponse((prompt) => ({
    claims: [
      { kind: 'decision', text: '更正：将条数上限设为 300。', evidenceIds: [evidenceId(prompt, '更正：将条数上限设为 300。')] }
    ]
  }))
  await f.service.parse(f.task('a'), 'ai')
  assert.equal(f.prompts.length, 1)
  assert.match(f.prompts[0], /将条数上限设为 200/)
  assert.doesNotMatch(f.prompts[0], /无需重复发送的中间响应/)
  const correction = f.service.review(f.task('a')).claims.find((claim) => !claim.blockedReason)
  assert.ok(correction)
  await f.service.publish(f.task('a'), [correction.id], 'normal')
  assert.deepEqual(f.publications.at(-1).previousPaths, [
    f.publications.find((item) => item.claim.text === '将条数上限设为 200。').path
  ])
  assert.deepEqual(f.suspended, f.publications.at(-1).previousPaths)
})

test('rewind suspends withdrawn evidence and signals that restored content needs review', async (t) => {
  const f = fixture(t)
  const original = [event('decision', '将条数上限设为 200。')]
  f.material.set('a', original)
  f.service.discover([row('a')])
  await f.service.parse(f.task('a'), 'local')
  await f.service.publish(f.task('a'), [f.service.review(f.task('a')).claims[0].id], 'normal')
  f.material.set('a', [])
  f.service.discover([row('a', 'truncated')])
  await f.service.parse(f.task('a'), 'local')
  assert.deepEqual(f.suspended, [f.publications[0].path])
  f.material.set('a', original)
  f.service.discover([row('a', 'back')])
  await f.service.parse(f.task('a'), 'local')
  assert.match(f.service.review(f.task('a')).warnings.join(' '), /暂停.*复核/)
  assert.equal(f.task('a').publishedCount, 0)
})

test('publishing many selected claims verifies source with two reads', async (t) => {
  const f = fixture(t)
  let reads = 0
  const read = f.deps.read
  f.deps.read = async (source) => {
    reads++
    return read(source)
  }
  f.material.set('a', ['缓存时长', '请求上限', '重试次数', '窗口长度'].map((part, i) =>
    event(String(i), '将' + part + '设为 10。')
  ))
  f.service.discover([row('a')])
  await f.service.parse(f.task('a'), 'local')
  reads = 0
  const claims = f.service.review(f.task('a')).claims
  await f.service.publish(f.task('a'), claims.map((claim) => claim.id), 'normal')
  assert.equal(f.publications.length, 4)
  assert.equal(reads, 2)
})

test('tool failure without an excerpt blocks observed success that lacks a stable scope', async (t) => {
  const f = fixture(t)
  f.material.set('a', [
    event('run', 'Passed: 12', 'tool', 'ok'),
    event('error', 'Tool returned an unfamiliar failure', 'tool', 'failed'),
    event('assistant', '全部测试成功。', 'assistant')
  ])
  f.service.discover([row('a')])
  await f.service.parse(f.task('a'), 'local')
  const claims = f.service.review(f.task('a')).claims
  assert.equal(claims.some((claim) => !claim.blockedReason), false)
  assert.equal(claims.find((claim) => claim.kind === 'fact').evidence.length, 2)
})

test('a zero cancellation count does not invalidate an observed test count', async (t) => {
  const f = fixture(t)
  f.material.set('a', [event('run', 'pass 12\nfail 0\ncancelled 0', 'tool', 'ok')])
  f.service.discover([row('a')])
  await f.service.parse(f.task('a'), 'local')
  assert.equal(f.service.review(f.task('a')).claims.filter((claim) => !claim.blockedReason).length, 1)
})

test('a same-subject correction overrides the old decision without promoting unsupported status', async (t) => {
  const f = fixture(t)
  f.material.set('a', [
    event('old', '将条数上限设为 200。'),
    event('new', '更正：将条数上限从 200 调整为 300。'),
    event('unproven', '确认生产已经发布。'),
    event('wrong', '条数上限仍为 200。', 'assistant')
  ])
  f.service.discover([row('a')])
  await f.service.parse(f.task('a'), 'local')
  const claims = f.service.review(f.task('a')).claims
  assert.deepEqual(claims.filter((claim) => !claim.blockedReason).map((claim) => claim.text), ['更正：将条数上限从 200 调整为 300。'])
  assert.equal(claims.find((claim) => claim.text === '将条数上限设为 200。').evidence.length, 2)
})

test('local review recognizes explicit requests and decisions without promoting questions or claims of completion', async (t) => {
  const f = fixture(t)
  f.material.set('a', [
    event('batch', '请支持批量导入。'),
    event('project', '需要支持按项目筛选。'),
    event('limit', '我确认上限改为 200 条。'),
    event('question', '需要支持按月份筛选吗？'),
    event('suggestion', '建议支持旧版导出。'),
    event('uncertain', '我确认是否需要支持快捷键。'),
    event('complete', '确认已经支持自动发布。'),
    event('unrelated', '今天先到这里。')
  ])
  f.service.discover([row('a')])
  await f.service.parse(f.task('a'), 'local')
  const review = f.service.review(f.task('a'))
  assert.equal(review.privateOnly, false)
  assert.deepEqual(review.claims.filter((claim) => !claim.blockedReason).map((claim) => claim.text), [
    '请支持批量导入。', '需要支持按项目筛选。', '我确认上限改为 200 条。'
  ])
})

test('a late import exposes event time comparison without exposing another private conversation', async (t) => {
  const f = fixture(t)
  const currentAt = '2026-12-04T16:12:45.000Z'
  const historicalAt = '2026-12-02T06:32:45.000Z'
  const projectPath = 'D:\\projects\\main-app'
  const current = row('current', 'a', {
    project: 'main-app', title: 'PRIVATE_CURRENT_TITLE', locator: { projectPath }
  })
  const historical = row('historical', 'b', {
    project: 'main-app', updatedAt: '2026-12-12T19:00:00Z', locator: { projectPath }
  })
  const privateBody = '将条数上限改为 400 条。\nPRIVATE_CURRENT_EVIDENCE'
  const oldDecision = '将条数上限改为 200 条。'
  f.material.set('current', [{ ...event('recent', privateBody), at: '2026-12-05T00:12:45+08:00' }])
  f.material.set('historical', [{ ...event('old', oldDecision), at: '2026-12-02T14:32:45+08:00' }])
  f.service.discover([current, historical])
  await f.service.parse(f.task('PRIVATE_CURRENT_TITLE'), 'local')
  await f.service.publish(f.task('PRIVATE_CURRENT_TITLE'), [
    f.service.review(f.task('PRIVATE_CURRENT_TITLE')).claims[0].id
  ], 'private')
  const publishedId = f.publications[0].claim.evidence[0].id
  f.setResponse((prompt) => ({
    claims: [{ kind: 'decision', text: oldDecision, evidenceIds: [evidenceId(prompt, oldDecision)] }]
  }))
  await f.service.parse(f.task('historical'), 'ai')
  const review = f.service.review(f.task('historical'))
  const [claim] = review.claims
  assert.match(review.warnings.join(' '), /较早|早于/)
  assert.match(claim.reviewNotes.join(' '), new RegExp(currentAt))
  assert.match(claim.reviewNotes.join(' '), new RegExp(historicalAt))
  assert.deepEqual(claim.evidence.map((evidence) => evidence.text), [oldDecision])
  for (const value of [privateBody, '400 条', current.title, 'PRIVATE_CURRENT_EVIDENCE', publishedId]) {
    assert.equal(JSON.stringify(review).includes(value), false)
    assert.equal(f.prompts[0].includes(value), false)
  }
  await f.service.publish(f.task('historical'), [claim.id], 'normal')
  assert.deepEqual(f.publications.at(-1).previousPaths, [])
  assert.equal(f.task('PRIVATE_CURRENT_TITLE').publishedCount, 1)
})

test('same project display name or a different explicit subject cannot trigger a cross-session warning alone', async (t) => {
  const f = fixture(t)
  const project = 'main'
  f.service.discover([
    row('base', 'a', { project, locator: { projectPath: 'D:\\company\\main' } }),
    row('same-label', 'a', { project, locator: { projectPath: 'D:\\personal\\main' } }),
    row('same-project', 'a', { project, locator: { projectPath: 'd:\\company\\main' } })
  ])
  f.material.set('base', [event('base', '将条数上限改为 200 条。')])
  f.material.set('same-label', [event('same-label', '将条数上限改为 400 条。')])
  f.material.set('same-project', [event('same-project', '将缓存时长改为 5 分钟。')])
  await f.service.parse(f.task('base'), 'local')
  await f.service.publish(f.task('base'), [f.service.review(f.task('base')).claims[0].id], 'normal')
  for (const label of ['same-label', 'same-project']) {
    await f.service.parse(f.task(label), 'local')
    assert.deepEqual(f.service.review(f.task(label)).warnings, [])
  }
})

test('an older claim is suspended even if the model is unavailable when its evidence changes', async (t) => {
  const f = fixture(t)
  f.material.set('a', [event('decision', '将条数上限设为 200。')])
  f.service.discover([row('a')])
  await f.service.parse(f.task('a'), 'local')
  await f.service.publish(f.task('a'), [f.service.review(f.task('a')).claims[0].id], 'normal')
  f.deps.summarize = async () => { throw new Error('provider unavailable') }
  f.material.set('a', [event('decision', '将条数上限设为 300。')])
  f.service.discover([row('a', 'changed')])
  await assert.rejects(f.service.parse(f.task('a'), 'ai'), /摘要模型/)
  assert.deepEqual(f.suspended, [f.publications[0].path])
})

test('stale model output is discarded when the source changes during the request', async (t) => {
  const f = fixture(t)
  f.material.set('a', [event('decision', '将条数上限设为 200。')])
  f.service.discover([row('a')])
  f.setResponse((prompt) => {
    f.material.set('a', [event('decision', '将条数上限设为 300。')])
    return { claims: [
      { kind: 'decision', text: '将条数上限设为 200。', evidenceIds: [evidenceId(prompt, '将条数上限设为 200。')] }
    ] }
  })
  const task = f.task('a')
  await assert.rejects(f.service.parse(task, 'ai'), /过期/)
  assert.throws(() => f.service.review(task), /过期/)
  assert.equal(f.task('a').state, 'new')
})

test('an interrupted publication resumes only unpublished claims after restart', async (t) => {
  const f = fixture(t)
  const rows = [row('a')]
  const publish = f.deps.publish
  let calls = 0
  f.deps.publish = async (...args) => {
    if (++calls === 2) throw new Error('synthetic write failure')
    return publish(...args)
  }
  f.material.set('a', [event('a', '将条数上限设为 200。'), event('b', '将缓存时长设为 5 分钟。')])
  f.service.discover(rows)
  await f.service.parse(f.task('a'), 'local')
  const ids = f.service.review(f.task('a')).claims.map((claim) => claim.id)
  await assert.rejects(f.service.publish(f.task('a'), ids, 'normal'), /写入审核结论失败/)
  assert.equal(f.task('a').state, 'review')
  f.restart()
  f.service.discover(rows)
  await f.service.publish(f.task('a'), ids, 'normal')
  assert.deepEqual(f.publications.map((item) => item.claim.id), ids)
  assert.equal(f.task('a').state, 'done')
})

test('known PII, paths and IP addresses are redacted before either persistence or the model', async (t) => {
  const f = fixture(t)
  const values = ['someone@example.com', '13700000000', '172.16.3.5', 'D:\\Users\\SensitiveName\\data']
  f.material.set('a', [event('decision', ['将条数上限设为 200。', ...values].join('\n'))])
  f.service.discover([row('a')])
  await f.service.parse(f.task('a'), 'ai')
  assert.equal(f.prompts.length, 1)
  for (const value of values) assert.equal(f.prompts[0].includes(value), false)
  assert.match(f.prompts[0], /\[已脱敏\]/)
})

function evidenceId(prompt, text) {
  for (const line of prompt.split('\n')) {
    if (!line.startsWith('{')) continue
    const value = JSON.parse(line)
    if (value.text === text && value.id) return value.id
  }
  return undefined
}
