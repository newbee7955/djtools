import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { prepareMaterial } from '../src/main/kb/agents/core-material.ts'
import { modelExcerpts, safeModelText } from '../src/main/kb/agents/model-excerpts.ts'
import { visibleText } from '../src/main/kb/agents/adapters/common.ts'
import { isScriptMaterial } from '../src/main/kb/agents/script-filter.ts'
import { linkedDesigns } from '../src/main/kb/agents/linked-designs.ts'

const source = { kind: 'codex', id: 'session', instance: 'one', title: '方案', hint: '', locator: {} }
const event = (id, role, text) => ({ id, role, text })
const prepare = events => prepareMaterial(source, events, 'test-salt')

test('script names adjacent to Chinese prose, shell arguments and embedded scripts stay local',()=>{
  const filtered = prepare([
    event('s1','assistant','执行 fix.sh脚本即可。'),
    event('s2','user','run.py运行脚本。'),
    event('s3','assistant','执行 SELECT 1;'),
    event('s4','assistant','USE inventory;'),
    event('s5','assistant','<script type="module">\n隐藏内容不能用于生成方案。\n</script>'),
    event('s6','assistant','采用 SQL 优化批量保存。')
  ])
  assert.deepEqual(filtered.evidence.map(e=>e.text),['采用 SQL 优化批量保存。'])
})

test('removes executable material before constructing either local or model evidence', () => {
  const fence = String.fromCharCode(96).repeat(3)
  const design = '约定按订单号幂等，SQL 使用参数化查询。'
  const designRow = '| order_id | BIGINT | 主键 |'
  const result = prepare([
    event('mixed', 'user', design + '\n请运行 scripts/reconcile.SQL。\nSELECT id\nFROM hidden_orders;'),
    event('open', 'assistant', fence + 'bash\necho sensitive'),
    event('inside', 'assistant', '不该被收录的脚本内容'),
    event('close', 'assistant', fence),
    event('doc', 'document', '订单方案.md\n' + designRow + '\n' + fence +
      'python\nprint("hidden-data")\n' + fence + '\n方案按主键分页。')
  ])
  assert.equal(result.evidence[0].text, design)
  assert.equal(result.evidence[1].text, '订单方案.md\n' + designRow + '\n方案按主键分页。')
  assert.doesNotMatch(JSON.stringify(modelExcerpts(result.evidence)), /reconcile|hidden|sensitive|不该被收录/)
  for (const text of [
    'fixtures/setup.sql', 'docs/design/setup.sql.md', '请执行 build%2Eps1。',
    '上线步骤：npm run deploy', '请运行 PowerShell -File release',
    'SELECT customer_id FROM orders', '先执行 DELETE FROM orders WHERE id = 8',
    'const result = runJob()', fence + '\nrun()\n' + fence, 'SELECT\n  payload\nFROM\n  sensitive'
  ]) assert.equal(isScriptMaterial(text), true, text)
  for (const text of [design, designRow, '迁移采用 SQL JOIN 聚合，运行前验证索引。', '设计说明.md']) {
    assert.equal(isScriptMaterial(text), false, text)
  }
})

test('script names disguised as Markdown and document links inside script blocks are never read', async t => {
  const projectPath = await mkdtemp(join(tmpdir(), 'kb-script-link-'))
  t.after(() => rm(projectPath, { recursive: true, force: true }))
  const folder = join(projectPath, 'docs', 'design')
  await mkdir(folder, { recursive: true })
  await Promise.all([
    writeFile(join(folder, 'setup.sql.md'), Buffer.from([0xff])),
    writeFile(join(folder, 'hidden.md'), Buffer.from([0xff])),
    writeFile(join(folder, 'design.md'), '使用批量保存。')
  ])
  const fence = String.fromCharCode(96).repeat(3)
  const docs = await linkedDesigns({ ...source, locator: { projectPath } }, [
    event('a', 'assistant', '见 docs/design/setup%2Esql.md'),
    event('b', 'assistant', fence + 'sh\ncat docs/design/hidden.md\n' + fence),
    event('c', 'assistant', '见 docs/design/design.md')
  ], [])
  assert.deepEqual(docs.map(doc => doc.text), ['design.md\n使用批量保存。'])
})

test('escaped traces, command envelopes and tool-call markup never become excerpts', () => {
  for (const line of [
    '报错\\n\\tat example.Class.method(Class.java:123)\\n\\tat ui.App.main(App.java:42)',
    'java.base/java.lang.reflect.Method.invoke(Method.java:568)\\n\\tat app.Test.run(Test.java:10)',
    '{"name":"exec_command","arguments":{"cmd":"example"}}',
    '<function=run_command>example</function>',
    '```powershell\nGet-Content fake.txt\n```'
  ]) assert.equal(safeModelText(line),false,line)
})

test('locally selects useful decisions and final answers within the session budget', () => {
  const decision = '上千条的样品订单就走新流程吧。'
  const plan = '详情列表按页查询，修改的样品一次提交。'
  const material = prepare([
    event('hello', 'user', '收到。'),
    event('tool', 'tool', '4 tests passed'),
    ...Array.from({ length: 120 }, (_, i) => event('filler-'+i, 'assistant', '设计方案按批次保存。'.repeat(25) + i)),
    event('decision', 'user', decision),
    event('plan', 'assistant', plan)
  ])
  const outbound = modelExcerpts(material.evidence)
  assert.ok(outbound.some(e => e.text === decision))
  assert.ok(outbound.some(e => e.text === plan))
  assert.ok(outbound.length <= 12)
  assert.ok(outbound.reduce((total, row) => total + row.text.length, 0) <= 2400)
  assert.ok(outbound.every(row => row.role !== 'tool' && row.text.length <= 260))
  assert.ok(!outbound.some(row => row.text === '收到。'))
  for (const { id, sequence, fingerprint } of outbound) {
    assert.deepEqual({ id, sequence, fingerprint }, (({ id, sequence, fingerprint }) => ({ id, sequence, fingerprint }))(material.evidence.find(e => e.id === id)))
  }
})

test('checks hidden blocks before message or document slicing, never forwarding their interiors', () => {
  const risky = '隐藏内容'.repeat(800) + '\n内部代号禁止进入请求'
  const material = prepare([
    event('hidden', 'assistant', '<think>\n' + risky + '\n</think>'),
    event('tool-like', 'user', '工具返回：\n' + risky),
    event('doc', 'document', '允许出现。\n<tool_call>\n' + risky + '\n</tool_call>'),
    event('trace', 'assistant', 'Traceback (most recent call last):\n' + risky),
    event('final', 'assistant', '最终方案采用批量保存。')
  ])
  assert.deepEqual(modelExcerpts(material.evidence).map(e => e.text), ['最终方案采用批量保存。'])
  for (const text of ['<reasoning>private</reasoning>', '{"tool_calls":[{"name":"run"}]}', '一般表述\n    at handle (work.js:12:4)', '思考过程：\n需要先核对资料']) {
    assert.equal(safeModelText(text), false, text)
  }
  assert.equal(safeModelText('方案依据是批量接口可以降低请求次数。'), true)
})

test('does not forward even a short conversation verbatim', () => {
  const question = '请确认是否采用批量保存。'
  const answer = '方案采用批量保存。接口由订单服务提供。'
  const material = prepare([event('q', 'user', question), event('a', 'assistant', answer)])
  const excerpts = modelExcerpts(material.evidence)
  assert.ok(excerpts.some(e => e.text === question))
  assert.ok(excerpts.some(e => e.text === '方案采用批量保存。'))
  assert.ok(!excerpts.some(e => e.text === answer))
  const conditional = '如果样品大于1000，采用拆分，质控除外。'
  const scoped = prepare([event('scope', 'user', conditional), event('done', 'assistant', '可以实现拆分。')])
  assert.deepEqual(modelExcerpts(scoped.evidence).map(e => e.text), [conditional])
})

test('suppresses continuations of a sensitive block across material events', () => {
  const material = prepare([
    event('first', 'assistant', '<reasoning>\n开始'),
    event('spill', 'assistant', '隐藏的详细设计方案不能转发。'),
    event('last', 'assistant', '</reasoning>'),
    event('final', 'assistant', '最终方案是按批次保存。')
  ])
  assert.deepEqual(modelExcerpts(material.evidence).map(e => e.text), ['最终方案是按批次保存。'])
})

test('split provider text blocks cannot hide intermediate thinking', () => {
  const text = visibleText([
    { type: 'text', text: '<thinking>\n开始' },
    { type: 'text', text: '隐藏记录：在响应里显示所有内容。' },
    { type: 'text', text: '</thinking>\n最终方案采用批量保存。' },
    { type: 'image', text: '图片附件机密' }
  ])
  assert.equal(text, '最终方案采用批量保存。')
  const separateMessages = prepare([
    event('first', 'assistant', visibleText('<thinking>要先考虑')),
    event('spill', 'assistant', visibleText('不能外发的详细流程。')),
    event('end', 'assistant', visibleText('</thinking>')),
    event('answer', 'assistant', visibleText('最终方案采用批量保存。'))
  ])
  assert.deepEqual(modelExcerpts(separateMessages.evidence).map(e => e.text), ['最终方案采用批量保存。'])
})

test('keeps clean selected document segments and redacts private identifiers', () => {
  const body = '# 大订单设计\n联系 13800138000。\n' + '每页只显示部分样品。'.repeat(400)
  const material = prepare([event('doc', 'document', body)])
  const docs = modelExcerpts(material.evidence)
  assert.deepEqual(docs, material.evidence)
  assert.ok(docs.length > 1)
  assert.equal(docs.map(d => d.text).join(''), body.replace('13800138000', '[已脱敏]'))
})
