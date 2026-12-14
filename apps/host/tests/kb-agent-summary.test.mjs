import assert from 'node:assert/strict'
import test from 'node:test'
import { prepareMaterial } from '../src/main/kb/agents/core-material.ts'
import { summarizeClaims } from '../src/main/kb/agents/core-claims.ts'

const material = (...events) => prepareMaterial({id:'x', title:'fixture', instance:'test',kind:'codex'},
  events.map(([role,text,status],i)=>({role,text,id:String(i),status})), 'salt').evidence
const lines = p => p.split('\n').filter(s=>s.startsWith('{')).map(s=>JSON.parse(s))

test('only two-pass user-confirmed proposals receive implemented status, later denial wins',async()=>{
  for(const [user,request,review,expected,later] of [
    ['我已确认批量保存方案已实施。','implemented','implemented','implemented'],
    ['我已确认批量保存方案已实施。','implemented','unknown','unknown'],
    ['我已确认批量保存方案已实施。','implemented','implemented','unknown','更正，批量保存方案尚未实施。'],
    ['批量保存方案已经实施了吗？','implemented','implemented','unknown'],
    ['我确认另一个查询方案已实施，批量保存尚未开始。','implemented','implemented','unknown'],
    ['如果批量保存方案已实施，请帮我检查一下。','implemented','implemented','unknown'],
    ['据说批量保存方案已实施。','implemented','implemented','unknown'],
    ['请设计批量保存方案。','implemented','implemented','unknown'],
    ['计划采用批量保存。','planned','planned','planned'],
    ['请设计批量保存方案。',undefined,undefined,'unknown']
  ]) {
    const all=material(['assistant','方案采用批量保存。'],['user',user],['user',later||'谢谢'])
    const res=await summarizeClaims(all,all,[],async p=>{
      if(p.startsWith('独立复核')) return JSON.stringify({reviews:[
        {candidateId:'c1',verdict:'supported',implementation:review,reason:'与证据一致'}]})
      return JSON.stringify({claims:[{kind:'proposal',text:'样品采用批量保存。',implementation:request,
        evidenceIds:lines(p).filter(e=>e.sequence<2).map(e=>e.id)}]})
    })
    assert.equal(res.claims[0]?.implementation,expected,user)
  }
})

test('script invented by the model never reaches another model pass or the ledger',async()=>{
  const all=material(['assistant','设计采用批量保存。'])
  let calls=0
  const {claims}=await summarizeClaims(all,all,[],async p=>{
    calls++
    return JSON.stringify({claims:[{kind:'proposal',text:'SELECT * FROM samples;',evidenceIds:[lines(p)[0].id]}]})
  })
  assert.deepEqual(claims,[])
  assert.equal(calls,1)
})

test('reusable experience must have corroboration and cannot claim a successful fix', async () => {
  const all = material(['user','确认状态标志不一致会导致退回异常。'],['assistant','排查退回异常应核对状态标志。'],['user','谢谢'])
  const res = await summarizeClaims(all,all,[],async p=>{
    if (p.startsWith('独立复核')) return '{"reviews":[{"candidateId":"c1","verdict":"supported","reason":"双方描述一致"}]}'
    assert.ok(p.startsWith('提炼知识'))
    return JSON.stringify({claims:[
      {kind:'experience',text:'排查退回异常时应核对状态标志。',evidenceIds:['e0','e1']},
      {kind:'experience',text:'已修复退回异常。',evidenceIds:['e0','e1']},
      {kind:'experience',text:'错误推论。',evidenceIds:['e1']}
    ]})
  })
  assert.deepEqual(res.claims.map(c=>c.kind),['experience'])
  assert.equal(res.claims[0].evidence.length,2)
  assert.ok(res.discarded)
})

test('local veto discards an old decision even when both model passes miss the correction',async()=>{
  const all=material(['user','将条数上限设为 200。'],['assistant','我先看一下。'],['user','更正：将条数上限设为 300。'])
  const res=await summarizeClaims(all,all,[],async p=>p.startsWith('独立复核')
    ? '{"reviews":[{"candidateId":"c1","verdict":"supported","reason":"旧决定"}]}'
    : '{"claims":[{"kind":"decision","text":"将条数上限设为 200。","evidenceIds":["e0"]}]}')
  assert.deepEqual(res.claims,[])
})

test('merge by topic uses candidate IDs only, verifies linked excerpts and reports real stages', async () => {
  const all = material(['user','将每批上限设为 200 条。'],['assistant','每批最多 200 条，按批处理。'],
    ['tool','321 tests passed\nexit code 0','ok'],['user','确认将每批上限设为 200 条。'])
  const progress = []
  const result = await summarizeClaims(all,all,[],async prompt=>{
    assert.doesNotMatch(prompt,/321 tests|exit code|"role":"tool"/)
    const rows = lines(prompt)
    if (prompt.startsWith('综合归纳')) {
      assert.equal(rows.length,2)
      assert.deepEqual(rows.map(row=>row.draftId),['d1','d2'])
      assert.doesNotMatch(prompt,/每批最多 200 条，按批处理|确认将每批上限设为/)
      return JSON.stringify({claims:[{kind:'decision',text:'单批处理上限为 200 条。',sourceIds:['d1','d2']}]})
    }
    if (prompt.startsWith('独立复核')) {
      const c = rows.find(r=>r.candidateId)
      assert.equal(c.evidenceIds.length,2)
      assert.deepEqual(new Set(rows.filter(r=>r.id).map(r=>r.id)),new Set(c.evidenceIds))
      return JSON.stringify({reviews:[{candidateId:c.candidateId,verdict:'supported',reason:'用户确认。'}]})
    }
    const users = rows.filter(r=>r.role==='user')
    return JSON.stringify({claims:users.map((e,i)=>({kind:'decision',text:i?'单批限制 200 条。':'单次处理 200 条。',evidenceIds:[e.id]}))})
  },p=>progress.push(p))
  assert.equal(result.claims.length,1)
  assert.equal(result.claims[0].text,'单批处理上限为 200 条。')
  assert.equal(result.claims[0].evidence.length,2)
  assert.deepEqual(progress.map(p=>p.stage),['extract','synthesize','verify'])
  assert.deepEqual(progress.map(p=>p.request),[1,2,3])
  assert.ok(progress.every(p=>p.part===1 && p.parts===1))
})

test('tool history and failed outcomes stay local, including validation of candidate responses',async()=>{
  const all=material(['tool','987 tests passed','ok'],['user','将每批上限设为 200 条。'],['tool','1 failed','failed'])
  const res=await summarizeClaims(all.slice(1),all,[{evidence:[all[0]]}],async p=>{
    assert.doesNotMatch(p,/987 tests|1 failed|"role":"tool"|INJECTED/)
    const id=lines(p)[0].id
    return JSON.stringify({claims:[
      {kind:'decision',text:'<reasoning>INJECTED</reasoning>上限为 200。',evidenceIds:[id]},
      {kind:'fact',text:'已通过测试。',evidenceIds:[id]}]})
  })
  assert.deepEqual(res.claims,[])
  assert.ok(res.discarded)
})

test('invalid synthesis never promotes a suggestion into a decision',async()=>{
  const all=material(['assistant','设计方案采用分页查询，保存时批量提交。'])
  const res=await summarizeClaims(all,all,[],async p=>{
    if(p.startsWith('综合归纳'))return JSON.stringify({claims:[
      {kind:'decision',text:'已确认分页。',sourceIds:['d1']},
      {kind:'proposal',text:'新增虚构内容。',sourceIds:['d99']}]})
    assert.ok(!p.startsWith('独立复核'))
    return JSON.stringify({claims:['建议分页查询。','建议批量保存。'].map(text=>({kind:'proposal',text,evidenceIds:[lines(p)[0].id]}))})
  })
  assert.deepEqual(res.claims,[])
  assert.ok(res.discarded)
})
