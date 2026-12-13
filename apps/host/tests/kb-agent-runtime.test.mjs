import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, writeFile, readdir, rm, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const workerPath = process.env.DJ_TEST_AGENT_WORKER || fileURLToPath(new URL('../src/main/kb/agents/agent-worker.ts',import.meta.url))
const ref = ({key,revision}) => ({key, revision})
function chat(id,limit) {
  const node=(id,parent,role,text)=>({id,parent,message:{id,author:{role},create_time:1740000000,content:{content_type:'text',parts:[text]},status:'finished_successfully'}})
  return {id,title:'Conversation '+id,update_time:1740000000+limit,current_node:'a',mapping:{
    u:node('u',null,'user','将条数上限设为 '+limit+'。'),a:node('a','u','assistant','这是不应进入正式知识库的猜测。')
  }}
}
test('worker drives selected chat import, review, restart, update and publication with no unapproved calls', async t=>{
  const root=await mkdtemp(join(tmpdir(),'dj-real-worker-'))
  const kb=join(root,'knowledge')
  await mkdir(kb)
  const data=join(root,'db')
  const file=join(root,'conversations.json')
  const change=async n=>writeFile(file,JSON.stringify([chat('first',n),chat('second',100)]))
  await change(200)
  const indexed=[], progress=[]
  let client, sent=0
  t.after(async()=>{await client?.close();await rm(root,{recursive:true,force:true})})
  const m=await import('../src/main/kb/agents/client.ts').catch(e=>{if(e.code!=='ERR_MODULE_NOT_FOUND')throw e})
  assert.equal(typeof m?.AgentClient,'function')
  const start=()=>new m.AgentClient({rootDir:kb,storageDir:data,workerPath,progress:e=>progress.push(e),
    changed:path=>indexed.push(path),summarize:async()=>{sent++;return '{"claims":[]}'}})
  client=start()
  const first=await client.request('list')
  assert.equal(first.tasks.length,0)
  const scan=await client.request('root','chatgpt',file)
  assert.equal(scan.tasks.length,2,JSON.stringify(scan.warnings))
  const task=scan.tasks.find(t=>t.title==='Conversation first')
  assert.ok(task)
  assert.equal(JSON.stringify(scan).includes(root),false)
  const snapshot=await client.request('parse',[ref(task)],'local')
  assert.deepEqual(snapshot.tasks.map(t=>t.state).sort(),['new','review'])
  const review=await client.request('review',ref(task))
  const claims=review.claims.filter(c=>!c.blockedReason && c.kind==='decision')
  assert.equal(claims.length,1)
  assert.deepEqual(await readdir(kb),[])
  await client.close()
  client=start()
  const afterRestart=await client.request('list')
  assert.deepEqual(afterRestart.tasks.map(t=>t.state).sort(),['new','review'])
  const approved=await client.request('publish',[{...ref(task),claimIds:[claims[0].id]}],'private')
  assert.equal(approved.tasks.find(t=>t.key===task.key).state,'done',JSON.stringify(approved.warnings))
  assert.equal(indexed.length,1)
  const md=await readFile(join(kb,indexed[0]),'utf8')
  assert.match(md,/privacy: private/)
  assert.doesNotMatch(md,/不应进入/)
  await change(300)
  const newer=await client.request('scan')
  assert.equal(newer.tasks.find(t=>t.key===task.key).state,'updated')
  await assert.rejects(client.request('review',ref(task)))
  assert.equal(sent,0)
  assert.ok(progress.some(e=>e.action==='publish' && e.done===1))
})

test('AI approval is bound to the exact model configuration, even as the next item starts', async t=>{
  const { AgentClient } = await import('../src/main/kb/agents/client.ts')
  const root = await mkdtemp(join(tmpdir(),'dj-agent-approval-'))
  const file = join(root,'conversations.json')
  await writeFile(file,JSON.stringify([chat('a',200),chat('b',100)]))
  let calls = 0, identity='provider-1'
  const client = new AgentClient({rootDir:root,storageDir:join(root,'data'),workerPath,progress:()=>{},changed:()=>{},
    model:()=> 'same label', modelIdentity:()=>identity, authorizeModel:async()=>true,
    summarize:async()=>{
      calls++
      identity='provider-2'
      await client.request('list')
      return '{"claims":[]}'
    }})
  t.after(async()=>{await client.close(); await rm(root,{recursive:true,force:true})})
  const scan=await client.request('root','chatgpt',file)
  assert.match(scan.modelToken,/^[a-f0-9]{64}$/)
  const refs = scan.tasks.map(ref)
  await assert.rejects(client.request('parse',refs,'ai'))
  await assert.rejects(client.request('parse',refs,'ai','a'.repeat(64)))
  const result=await client.request('parse',refs,'ai',scan.modelToken)
  assert.equal(calls,1)
  assert.ok(result.tasks.some(t=>t.state==='failed'))
})

test('the host can refuse cloud access or change providers during the native confirmation', async t => {
  const { AgentClient } = await import('../src/main/kb/agents/client.ts')
  const root = await mkdtemp(join(tmpdir(),'dj-agent-cloud-'))
  const file = join(root,'conversations.json')
  await writeFile(file,JSON.stringify([chat('a',200)]))
  let sent = 0, confirmations = 0, identity = 'provider-a'
  const client = new AgentClient({rootDir:root,storageDir:join(root,'data'),workerPath,progress:()=>{},changed:()=>{},
    model:()=> 'label', modelIdentity:()=>identity,
    authorizeModel:async()=>{
      if (++confirmations === 1) return false
      identity = 'provider-b'
      return true
    },
    summarize:async()=>{sent++;return '{"claims":[]}'}})
  t.after(async()=>{await client.close(); await rm(root,{recursive:true,force:true})})
  const scan=await client.request('root','chatgpt',file)
  for(let i=0;i<2;i++) {
    const result=await client.request('parse',scan.tasks.map(ref),'ai',scan.modelToken)
    assert.equal(sent,0)
    assert.equal(result.tasks[0].state,'failed')
  }
  assert.equal(confirmations,2)
})

test('an enabled watched directory discovers new and edited sessions without automatic model calls', async t => {
  const { AgentClient } = await import('../src/main/kb/agents/client.ts')
  const root = await mkdtemp(join(tmpdir(),'dj-agent-watch-'))
  const dir = join(root,'exports')
  await mkdir(dir)
  const file = join(dir, 'conversations.json')
  await writeFile(file,JSON.stringify([chat('changed',20), chat('stable',30)]))
  let sent = 0, observed
  const client = new AgentClient({rootDir:root,storageDir:join(root,'data'),workerPath,
    progress:e=>{if(e.action==='scan' && e.done===e.total) observed?.()},changed:()=>{},
    summarize:async()=>{sent++;return '{"claims":[]}'}})
  t.after(async()=>{await client.close(); await rm(root,{recursive:true,force:true})})
  const scan=await client.request('root','chatgpt',dir)
  await client.request('parse',scan.tasks.map(ref),'local')
  let timer
  const scanned = new Promise((resolve, reject) => {
    observed = resolve
    timer = setTimeout(()=>reject(Error('directory watcher did not discover changes')),12000)
  })
  try {
    await writeFile(file,JSON.stringify([chat('changed',40), chat('stable',30),chat('new',50)]))
    await scanned
    const list = await client.request('list')
    assert.deepEqual(Object.fromEntries(list.tasks.map(task=>[task.title,task.state])),{
      'Conversation changed':'updated','Conversation stable':'review','Conversation new':'new'
    })
    assert.equal(sent,0)
  } finally { clearTimeout(timer) }
})
