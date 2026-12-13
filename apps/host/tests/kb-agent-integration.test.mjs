import test from 'node:test'
import assert from 'node:assert/strict'
import { requiredCapabilities, validatePluginArguments } from '../src/main/ipc/plugin-policy.ts'
import { KB_SOURCE_TYPES } from '../src/shared/kb.ts'
import { normalizeParsedFrontMatter, parseEntryMarkdown, serializeEntryMarkdown } from '../src/main/kb/entry-writer.ts'
import { hybridSearch } from '../src/main/kb/worker/search.ts'
import { buildGlobalTimeline } from '../src/main/kb/timeline.ts'

const ref = {key: 'a'.repeat(64), revision: 3}
test('only approved identifiers and bounded batches can enter agent IPC', () => {
  for(const op of ['list','scan','parse','publish','ignore','review','undo','choose-root','settings','cancel']) {
    assert.deepEqual(requiredCapabilities('plugin:kb:agent-'+op),['knowledge.base'])
  }
  const args = (op,...input) => validatePluginArguments('plugin:kb:agent-'+op, input)
  args('parse',[ref],'local')
  args('parse',[ref],'ai','f'.repeat(64))
  for (const ingestion of ['auto','manual','summary']) args('parse',[{...ref,ingestion}],'ai','f'.repeat(64))
  assert.throws(()=>args('parse',[{...ref,ingestion:'publish'}],'ai','f'.repeat(64)))
  assert.throws(()=>args('parse',[{...ref,ingestion:'auto'}],'local'))
  args('undo',ref)
  assert.throws(()=>args('undo',{...ref,path:'arbitrary'}))
  args('parse',[{...ref,reanalyze:true}],'ai','f'.repeat(64))
  args('parse',[{...ref,includeDesignDocs:true}],'ai','f'.repeat(64))
  assert.throws(()=>args('parse',[{...ref,includeDesignDocs:'/tmp/test.md'}],'ai','f'.repeat(64)))
  assert.throws(()=>args('parse',[{...ref,includeDesignDocs:true}],'local'))
  assert.throws(()=>args('parse',[{...ref,reanalyze:true}],'local'))
  assert.throws(()=>args('parse',[{...ref,reanalyze:'yes'}],'ai','f'.repeat(64)))
  assert.throws(()=>args('parse',[ref],'ai'))
  args('review',ref)
  args('settings',{enabled:['zcode','chatgpt'],autoScan:true})
  args('publish',[{...ref,claimIds:['b'.repeat(64)]}],'private')
  args('choose-root','chatgpt','file')
  for(const attack of [
    ['parse', [{...ref,body:'injected'}], 'ai'], ['parse', new Array(201).fill(ref), 'local'],
    ['parse',[{...ref,revision:-1}],'local'],['parse',[],'ai'],['parse',[ref],'remote'],
    ['review',{...ref,path:'D:/other'}],['ignore',[ref],'nope'],['settings',{enabled:['other'],autoScan:true}],
    ['choose-root','codex','file'], ['choose-root','chatgpt','directory','secret'],['list','extra'],
    ['publish',[{...ref,claimIds:['foo'],text:'forged'}],'private'],['publish',[{...ref,claimIds:[]}],'normal']
  ]) assert.throws(()=>args(...attack),String(attack[0]))
})
test('agent source round trips time and evidence through markdown without arbitrary fields', () => {
  assert.ok(KB_SOURCE_TYPES.includes('agent'))
  const meta = {kind:'codex',key:ref.key,revision:3,claimId:'c1',claimKind:'decision',evidenceIds:['u1'],occurredAt:'2026-03-04T05:06:00.000Z',reviewedAt:'2026-04-06T00:00:00.000Z'}
  const fm = normalizeParsedFrontMatter({title:'test',source:{type:'agent',sha256:'xxx',agent:{...meta, privatePath:'forbidden'}}})
  assert.deepEqual(fm.source.agent,meta)
  const reloaded = normalizeParsedFrontMatter(parseEntryMarkdown(serializeEntryMarkdown(fm,'test')).frontMatter)
  assert.deepEqual(reloaded.source.agent,meta)
  assert.equal(reloaded.source.type,'agent')
  assert.equal(normalizeParsedFrontMatter({source:{type:'agent', agent:{...meta,kind:'bad'}}}).source.agent,undefined)
})
test('source selector and current agent results use event date, not import date', () => {
  const filters={sourceType:'agent',agentKind:'codex',dateTo:'2026-03-10'}
  validatePluginArguments('plugin:kb:search',[{query:'',filters}])
  assert.throws(()=>validatePluginArguments('plugin:kb:search',[{query:'',filters:{agentKind:'bad'}}]))
  const base={id:1,path:'a.md',title:'A',privacy:'normal',status:'active',sourceType:'agent',tags:[],agentKind:'codex',agentOccurredAt:'2026-03-04T00:00:00Z',updatedAt:'2026-12-12T00:00:00Z'}
  const docs=[base,{...base,id:2,agentKind:'zcode'},{...base,id:3,status:'superseded'},{...base,id:4,agentKind:undefined}]
  const store={listAllDocuments:()=>docs,getChunksByDocAndOrds:()=>[]}
  const res=hybridSearch(store,null,{query:'',filters,queryVector:null})
  assert.deepEqual(res.hits.map(h=>h.docId),[1])
  const lateImport={...base,id:6,updatedAt:'2026-12-13T00:00:00Z',agentOccurredAt:'2024-01-01T00:00:00Z'}
  const reverse={...store,listAllDocuments:()=>[lateImport,base]}
  assert.equal(hybridSearch(reverse,null,{query:'',queryVector:null,limit:1}).hits[0].docId,1)
  const timeline = buildGlobalTimeline([{...lateImport,capturedAt:lateImport.updatedAt}])
  const events = timeline.groups.flatMap(group => group.events)
  assert.equal(events.find(e=>e.kind === 'agent-evidence')?.timestamp, lateImport.agentOccurredAt)
  assert.equal(events.find(e=>e.kind === 'captured')?.timestamp, lateImport.updatedAt)
})
