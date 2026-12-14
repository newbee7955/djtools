import test from 'node:test'
import assert from 'node:assert/strict'
import { buildGlobalTimeline } from '../src/main/kb/timeline.ts'
import { validatePluginArguments } from '../src/main/ipc/plugin-policy.ts'

const doc=(sourceType,day,extra={})=>({
  sourceType,path:sourceType+'.md',title:sourceType,space:'test',category:'test',type:'knowledge',
  privacy:'private',status:'active',capturedAt:'2026-12-0'+day+'T00:00:00Z',updatedAt:'2026-12-0'+day+'T00:00:00Z',...extra
})
const docs=[doc('agent',1,{agentOccurredAt:'2026-11-01T00:00:00Z'}),doc('confluence',2),doc('jira',3),doc('file',4)]

test('timeline filters before paging and distinguishes original evidence from capture',()=>{
  for(const sourceType of ['agent','confluence','jira']) {
    validatePluginArguments('plugin:kb:timeline',[{sourceType}])
    const timeline=buildGlobalTimeline(docs,{sourceType})
    const events=timeline.groups.flatMap(g=>g.events)
    assert.deepEqual(events.map(e=>e.kind),sourceType==='agent'?['captured','agent-evidence']:['captured'])
    assert.ok(events.every(e=>e.sourceType===sourceType))
    assert.equal(buildGlobalTimeline(docs,{sourceType,excludePrivate:true}).total,0)
  }
  assert.throws(()=>validatePluginArguments('plugin:kb:timeline',[{sourceType:'bad'}]))
})

test('recent records merge actual jobs with indexed conversation and connector entries without synthetic undo',async()=>{
  const {recentRecords}=await import('../src/main/kb/recent-records.ts')
  const job={id:'manual',sourceType:'file',writtenPath:'file.md',state:'written',createdAt:Date.parse(docs[3].capturedAt)}
  const records=recentRecords([job],docs,4)
  assert.deepEqual(records.map(r=>r.sourceType),['file','jira','confluence','agent'])
  assert.equal(records[0],job)
  assert.ok(records.slice(1).every(r=>r.indexedStatus==='active'&&r.state==='indexed'&&r.privacy==='private'))
  assert.equal(recentRecords([job],docs,1,'agent')[0].writtenPath,'agent.md')
  assert.equal(recentRecords([], [doc('jira',1,{status:'superseded'})],1)[0].indexedStatus,'superseded')
  assert.equal(recentRecords([{...job,writtenPath:'jira.md'}],docs,10).length,3)
  validatePluginArguments('plugin:kb:list-jobs',[100,'confluence'])
  assert.throws(()=>validatePluginArguments('plugin:kb:list-jobs',[100,'other']))
})
