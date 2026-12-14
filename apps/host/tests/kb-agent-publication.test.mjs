import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as writer from '../src/main/kb/entry-writer.ts'
import { KbIndexCoordinator } from '../src/main/kb/worker/watcher.ts'
import { executeKbMcpRead } from '../src/main/kb/mcp-tools.ts'
import { buildRagCitationsAndContext, detectConflictHints } from '../src/main/kb/rag.ts'

const at = '2025-01-02T10:00:00.000Z'
test('proposal persists as a design, without claiming implementation', async t => {
  const root = await mkdtemp(join(tmpdir(),'dj-agent-design-'))
  t.after(() => rm(root,{recursive:true,force:true}))
  const {publishAgentClaim} = await import('../src/main/kb/agents/publication.ts')
  const path = await publishAgentClaim(root,task,{...claim,kind:'proposal',
    evidence:[{...claim.evidence[0],role:'assistant'}]},'private',[])
  const md = await readFile(join(root,path),'utf8')
  assert.match(md,/设计方案/)
  assert.match(md,/实施状态未核实/)
  assert.equal(writer.normalizeParsedFrontMatter(writer.parseEntryMarkdown(md).frontMatter).source.agent.claimKind,'proposal')
  assert.equal(writer.normalizeParsedFrontMatter(writer.parseEntryMarkdown(md).frontMatter).source.agent.implementation,'unknown')
})

test('proposal publication preserves implementation status and rejects scripts', async t => {
  const root = await mkdtemp(join(tmpdir(),'dj-agent-implementation-'))
  t.after(() => rm(root,{recursive:true,force:true}))
  const {publishAgentClaim} = await import('../src/main/kb/agents/publication.ts')
  const proposal = {...claim,kind:'proposal',implementation:'planned',modelReviewed:true,autoPublished:true}
  const path = await publishAgentClaim(root,task,proposal,'private',[])
  const md = await readFile(join(root,path),'utf8')
  assert.match(md,/计划实施/)
  assert.equal(writer.normalizeParsedFrontMatter(writer.parseEntryMarkdown(md).frontMatter).source.agent.implementation,'planned')
  await assert.rejects(publishAgentClaim(root,task,{...proposal,id:'q'.repeat(64),text:'SELECT id FROM customers WHERE enabled = 1;'},'private',[]),/脚本|SQL/)
})
const task = {key:'a'.repeat(64),revision:1,kind:'zcode',title:'分页',state:'review',startedAt:at,updatedAt:at}
const claim = {id:'b'.repeat(64),kind:'decision',text:'分页上限为 200',at,evidence:[{id:'e-123',role:'user',at,text:'private raw history'}]}
test('published agent knowledge survives indexing, retries and suspension without stale RAG or MCP access', async t => {
  const root = await mkdtemp(join(tmpdir(),'dj-agent-proof-'))
  const index = new KbIndexCoordinator({rootDir:root,embedder:null,watchEnabled:false})
  t.after(async()=>{ await index.stop(); await rm(root,{recursive:true,force:true}) })
  const mod = await import('../src/main/kb/agents/publication.ts').catch(e=>{if(e.code!=='ERR_MODULE_NOT_FOUND')throw e})
  assert.equal(typeof mod?.publishAgentClaim,'function')
  const publish = (c,prev=[])=>mod.publishAgentClaim(root,task,c,'normal',prev)
  await assert.rejects(publish({...claim,kind:'unverified'}))
  await assert.rejects(publish({...claim,blockedReason:'conflict'}))
  await assert.rejects(publish({...claim,evidence:[]}))
  const path = await publish(claim)
  assert.equal(await publish(claim),path)
  const read = async p=>writer.normalizeParsedFrontMatter(writer.parseEntryMarkdown(await readFile(join(root,p),'utf8')).frontMatter)
  const meta=await read(path)
  assert.equal(meta.source.agent.kind,'zcode')
  assert.equal(meta.source.agent.occurredAt,at)
  assert.doesNotMatch(await readFile(join(root,path),'utf8'),/private raw history/)
  await index.start()
  const found = await index.search({query:'',filters:{agentKind:'zcode',dateTo:'2025-01-03'}})
  assert.equal(found.hits.length,1)
  assert.equal((await index.search({query:'',filters:{agentKind:'codex'}})).hits.length,0)
  const mcp={getRootDir:()=>root}
  assert.ok((await executeKbMcpRead(mcp,{path})).content.includes('200'))
  const context = await buildRagCitationsAndContext(root,found.hits)
  assert.equal(context.citations.length,1)
  assert.equal(context.citations[0].agentOccurredAt, at)
  assert.match(context.contextText,/证据时间.*2025-01-02T10:00/)
  const later = {...context.citations[0], index:2, path:'later.md', updatedAt:at, agentOccurredAt:'2025-02-02T04:00:00Z'}
  const hint = detectConflictHints('<!--CONFLICT:2->1|条数相互矛盾-->', [context.citations[0],later])[0]
  assert.equal(hint.olderPath,path)
  assert.equal(hint.olderDate,at)
  assert.equal(hint.newerPath,later.path)
  assert.deepEqual(detectConflictHints('<!--CONFLICT:2->1|证据时间未知-->', [context.citations[0],{...later,agentOccurredAt:null}]),[])
  await mod.suspendAgentEntries(root,[path])
  await assert.rejects(executeKbMcpRead(mcp,{path}))
  assert.equal((await buildRagCitationsAndContext(root,found.hits)).citations.length,0)
  const updated=await publish({...claim,text:'分页上限为 100',id:'c'.repeat(64)},[path])
  assert.equal((await read(path)).supersededBy,updated)
  assert.deepEqual((await read(updated)).supersedes,[path])
})

test('model-reviewed experiences keep provenance and can be restored as manually reviewed', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dj-agent-auto-'))
  t.after(() => rm(root, {recursive:true, force:true}))
  const {publishAgentClaim, suspendAgentEntries} = await import('../src/main/kb/agents/publication.ts')
  const experience = {...claim, kind:'experience', modelReviewed:true, autoPublished:true,
    evidence:[...claim.evidence,{...claim.evidence[0], id:'e-124', role:'assistant'}]}
  await assert.rejects(publishAgentClaim(root,task,experience,'normal',[]))
  const path = await publishAgentClaim(root,task,experience,'private',[])
  const read = async () => writer.normalizeParsedFrontMatter(writer.parseEntryMarkdown(await readFile(join(root,path),'utf8')).frontMatter)
  assert.equal((await read()).source.agent.claimKind, 'experience')
  assert.equal((await read()).source.agent.reviewMode, 'model')
  assert.doesNotMatch(await readFile(join(root,path),'utf8'), /已人工审核/)
  await suspendAgentEntries(root,[path])
  assert.equal(await publishAgentClaim(root,task,{...experience,autoPublished:false,restorePublication:true},'private',[]),path)
  assert.equal((await read()).status, 'active')
  assert.equal((await read()).source.agent.reviewMode, 'manual')
})
