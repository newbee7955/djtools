import test from 'node:test'
import assert from 'node:assert/strict'

async function ui() {
  const helpers = await import('../../../plugins/knowledge-base/src/utils/agent-sessions.ts')
    .catch((error) => {
      if (error.code === 'ERR_MODULE_NOT_FOUND') return {}
      throw error
    })
  return helpers
}

const task = (key, state = 'new', revision = 1, extra = {}) => ({
  key, state, revision, kind: 'codex', title: key, ...extra
})

test('Antigravity can still be searched by UUID after resolving the title', async () => {
  const { filterAgentTasks } = await ui()
  const a = task('a','new',1,{title:'查询优化',conversationId:'f56b3acc-c25e-4994-ad8e-a192f36ea2d3'})
  assert.deepEqual(filterAgentTasks([a,task('b')],{query:'F56B3ACC'}),[a])
})

test('the default selection view contains new, updated, and failed tasks only', async () => {
  const { filterAgentTasks } = await ui()
  assert.equal(typeof filterAgentTasks, 'function')
  const tasks = ['new', 'updated', 'failed', 'review', 'done', 'ignored', 'unavailable']
    .map((state) => task(state, state))
  assert.deepEqual(filterAgentTasks(tasks).map((item) => item.state), ['new', 'updated', 'failed'])
})

test('status, client, project, keyword, archive and local date filters compose', async () => {
  const { filterAgentTasks } = await ui()
  assert.equal(typeof filterAgentTasks, 'function')
  const selected = task('picked', 'done', 1, {
    kind: 'chatgpt', title: 'FIX 登录', project: '豆角工具', archived: true,
    updatedAt: new Date(2026, 11, 12, 23, 55).toISOString()
  })
  const tasks = [
    { ...selected, key: 'active', archived: false },
    { ...selected, key: 'unknown date', updatedAt: undefined },
    { ...selected, key: 'out of range', updatedAt: new Date(2026, 11, 13, 0, 1).toISOString() },
    { ...selected, key: 'wrong title', title: '另一个任务' },
    { ...selected, key: 'wrong project', project: 'ERP' },
    { ...selected, key: 'wrong kind', kind: 'codex' },
    { ...selected, key: 'wrong state', state: 'review' },
    selected
  ]
  assert.deepEqual(filterAgentTasks(tasks, {
    state: 'done', kind: 'chatgpt', project: '豆角', query: 'fix 登录', archived: 'archived',
    dateFrom: '2026-12-12', dateTo: '2026-12-12'
  }), [selected])
})

test('path dropdown groups clients, separates same names, scopes counts and selects all matching pages',async()=>{
  const {agentProjects, filterAgentTasks, toggleAgentPage, agentBatches}=await ui()
  const tasks=Array.from({length:202},(_,i)=>task('a'+i,'new',1,{project:'demo',projectPath:'D:\\A\\demo'}))
  tasks.push(task('cli','updated',2,{kind:'antigravity',project:'demo',projectPath:'d:/a/Demo/'}),
    task('b','failed',1,{project:'demo',projectPath:'E:\\A\\demo'}),task('none'),task('old','done'))
  const projects=agentProjects(tasks,{})
  assert.equal(projects.length,3)
  assert.equal(agentProjects(tasks,{kind:'antigravity'})[0].count,1)
  const key=projects.find(p=>p.count===203).key
  const select=filterAgentTasks(tasks,{projectKey:key})
  assert.equal(select.length,203)
  assert.deepEqual(filterAgentTasks(tasks,{projectKey:'unknown'}).map(t=>t.key),['none'])
  const checked=toggleAgentPage(new Map(),select,true)
  assert.deepEqual(agentBatches([...checked.values()]).map(b=>b.length),[200,3])
  assert.equal(checked.has('b'),false)
})

test('page selection preserves other pages and drops changed or unprocessable versions', async () => {
  const { toggleAgentPage, reconcileAgentSelection } = await ui()
  assert.equal(typeof toggleAgentPage, 'function')
  assert.equal(typeof reconcileAgentSelection, 'function')
  let selected = toggleAgentPage(new Map(), [task('a'), task('b'), task('ineligible', 'review')], true)
  selected = toggleAgentPage(selected, [task('c'), task('d', 'failed'), task('e', 'updated')], true)
  selected = toggleAgentPage(selected, [task('b')], false)
  selected = reconcileAgentSelection(selected, [task('a', 'updated', 2), task('c'), task('d', 'unavailable'), task('e', 'updated')])
  assert.deepEqual([...selected.values()], [{ key: 'c', revision: 1 }, { key: 'e', revision: 1 }])
})

test('completed without publication supports selection and excludes published and inaccessible sessions', async () => {
  const { filterAgentTasks, toggleAgentPage, reconcileAgentSelection, agentTaskOutcome } = await ui()
  const eligible = ['empty', 'summary', 'skipped'].map(outcome => task(outcome, 'done', 1, { outcome }))
  const historical = task('legacy', 'done', 1, { summaryOnly: true })
  const published = task('published', 'done', 1, { outcome: 'published', publishedCount: 1 })
  const staleOutcome = task('stale-outcome', 'done', 1, { outcome: 'empty', publishedCount: 2 })
  const unavailable = task('unavailable', 'unavailable')
  const ignored = task('ignored', 'ignored')
  const tasks = [...eligible, historical, published, staleOutcome, unavailable, ignored]
  assert.deepEqual(filterAgentTasks(tasks, { state: 'done-unpublished' }), [...eligible, historical])
  assert.equal(agentTaskOutcome(historical), 'summary')
  assert.equal(agentTaskOutcome(staleOutcome), 'published')
  const selected = toggleAgentPage(new Map(), tasks, true)
  assert.deepEqual([...selected.keys()], ['empty', 'summary', 'skipped', 'legacy'])
  assert.deepEqual([...reconcileAgentSelection(selected, [
    { ...eligible[0], publishedCount: 1 }, { ...eligible[1], revision: 2 }, { ...eligible[2], state: 'ignored' }, historical
  ]).keys()], ['legacy'])
})

test('publication sends only explicitly approved eligible claims from unchanged versions', async () => {
  const { getAgentPublishItems } = await ui()
  assert.equal(typeof getAgentPublishItems, 'function')
  const evidence = [{ id: 'e', role: 'user', text: '同意本版使用 200 条' }]
  const claims = [
    { id: 'valid', kind: 'decision', text: '使用 200 条', evidence },
    { id: 'unchecked', kind: 'decision', text: '使用 201 条', evidence },
    { id: 'automatic', kind: 'experience', text: '已自动入库', evidence, autoPublished: true },
    { id: 'blocked', kind: 'decision', text: '使用 2 条', evidence, blockedReason: '已被更正' },
    { id: 'unverified', kind: 'unverified', text: '已上线', evidence },
    { id: 'no-evidence', kind: 'fact', text: '测试通过', evidence: [] }
  ]
  const makeDraft = (key) => [key, {
    review: { key, revision: 1, claims, warnings: [] },
    approved: new Set(['valid', 'automatic', 'blocked', 'unverified', 'no-evidence'])
  }]
  const drafts = new Map(['ready', 'changed', 'published'].map(makeDraft))
  const tasks = [task('ready', 'review'), task('changed', 'review', 2), task('published', 'done')]
  assert.deepEqual(getAgentPublishItems(tasks, drafts), [{ key: 'ready', revision: 1, claimIds: ['valid'] }])
  assert.deepEqual(getAgentPublishItems(tasks, new Map()), [])
})
