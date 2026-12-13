import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { createWriteStream } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { ZipArchive } from 'archiver'

const adapter = async () => {
  try {
    return await import('../src/main/kb/agents/adapters.ts')
  } catch (error) {
    if (error.code === 'ERR_MODULE_NOT_FOUND' && error.url?.endsWith('/agents/adapters.ts')) {
      assert.fail('The AI session adapter is not implemented')
    }
    throw error
  }
}

async function fixture(t, kind) {
  const path = await mkdtemp(join(tmpdir(), `dj-${kind}-`))
  t.after(() => rm(path, { recursive: true, force: true }))
  return { kind, path }
}

async function save(root, relative, body) {
  const path = join(root.path, relative)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, body)
  return path
}

const jsonl = records => records.map(record => JSON.stringify(record)).join('\n') + '\n'

function sqlite(path, schema, seed) {
  const db = new DatabaseSync(path)
  try {
    db.exec(schema)
    seed(db)
  } finally {
    db.close()
  }
}

test('Codex uses history, excludes commentary and reasoning, and reads archived Zstd on demand', async t => {
  const root = await fixture(t, 'codex')
  const { scanAgentRoot, readAgentSession } = await adapter()
  sqlite(join(root.path, 'state_5.sqlite'), `CREATE TABLE threads (id TEXT, rollout_path TEXT, title TEXT,
    created_at INTEGER, updated_at INTEGER, cwd TEXT, archived INTEGER, source TEXT)`, db => {
    const add = db.prepare('INSERT INTO threads VALUES (?, ?, ?, 10, 20, ?, ?, ?)')
    add.run('history', '/ignored', 'Indexed history', 'project', 0, 'cli')
    add.run('fallback', '/ignored', 'Archived history', 'project', 1, 'cli')
    add.run('only-index', '/ignored', 'Index only', 'project', 0, 'cli')
  })
  sqlite(join(root.path, 'thread_history_1.sqlite'), `CREATE TABLE thread_turns
    (thread_id TEXT, turn_id TEXT, status TEXT, started_at INTEGER, completed_at INTEGER);
    CREATE TABLE thread_items (thread_id TEXT, turn_id TEXT, item_id TEXT, rollout_ordinal INTEGER,
    created_at_ms INTEGER, item_json TEXT, item_type TEXT, updated_at_ordinal INTEGER)`, db => {
    db.exec("INSERT INTO thread_turns VALUES ('history','turn','completed',10,20)")
    const insert = db.prepare("INSERT INTO thread_items VALUES ('history','turn',?,?,12000,?,?,?)")
    const items = [
      {type:'userMessage', content:[{type:'text',text:'Choose B'}]},
      {type:'reasoning', summary:['PRIVATE']},
      {type:'agentMessage', phase:'commentary', text:'PROGRESS'},
      {type:'commandExecution', status:'failed', exitCode:1, command:'PRIVATE COMMAND', aggregatedOutput:'Tests: 1 failed, 2 passed\nsecret line'},
      {type:'agentMessage', phase:'final_answer', text:'B chosen'},
    ]
    items.forEach((item, index) => insert.run(String(index), index, JSON.stringify(item), item.type, index))
  })
  await save(root, 'archived_sessions/rollout-fallback.jsonl.zst', zstdCompressSync(jsonl([
    { type:'session_meta', payload:{ id:'fallback' } },
    { type:'event_msg', payload:{type:'task_started', turn_id:'a'} },
    { type:'response_item', payload:{type:'message',role:'user',content:[{type:'input_text',text:'<INSTRUCTIONS>PRIVATE CONTEXT</INSTRUCTIONS>'}]} },
    { type:'event_msg', payload:{type:'user_message',message:'Archived input'} },
    { type:'response_item', payload:{type:'message',role:'user',content:[{type:'input_text',text:'Archived input'}]} },
    { type:'response_item', payload:{type:'message',role:'assistant',phase:'final_answer',content:[{type:'output_text',text:'Archived reply'}]} },
    { type:'event_msg', payload:{type:'task_complete',turn_id:'a'} },
  ])))
  const rows = await scanAgentRoot(root)
  assert.equal(rows.length, 3)
  const history = rows.find(row => row.id === 'history')
  assert.equal(history.startedAt, '1970-01-01T00:00:10.000Z')
  assert.equal(history.instance.includes(root.path), false)
  const events = await readAgentSession(history)
  assert.deepEqual(events.map(event => event.role), ['user','tool','assistant'])
  assert.match(events[1].text, /1 failed/)
  assert.doesNotMatch(events[1].text, /secret|COMMAND/)
  assert.equal(events[1].status, 'failed')
  const fallback = rows.find(row => row.id === 'fallback')
  assert.equal(fallback.archived, true)
  assert.deepEqual((await readAgentSession(fallback)).map(event => event.text), ['Archived input','Archived reply'])
  await assert.rejects(readAgentSession(rows.find(row => row.id === 'only-index')), /仅索引/)
})

test('ZCode joins exact IDs, omits deleted sessions, and keeps visible message parts in order', async t => {
  const root = await fixture(t, 'zcode')
  const { scanAgentRoot, readAgentSession } = await adapter()
  await mkdir(join(root.path, 'v2'), { recursive:true })
  await mkdir(join(root.path, 'cli/db'), { recursive:true })
  sqlite(join(root.path, 'v2/tasks-index.sqlite'), `CREATE TABLE tasks(task_id TEXT,title TEXT,path TEXT,created_at INTEGER,updated_at INTEGER,deleted INTEGER,archived INTEGER)`, db => {
    db.exec("INSERT INTO tasks VALUES ('native','Desktop title','project',10,20,0,0), ('missing','Desktop title','project',10,20,0,0), ('deleted','Deleted','project',10,20,1,0)")
  })
  sqlite(join(root.path, 'cli/db/db.sqlite'), `CREATE TABLE session(id TEXT,parent_id TEXT,title TEXT,directory TEXT,time_created INTEGER,time_updated INTEGER);
    CREATE TABLE message(id TEXT,session_id TEXT,time_created INTEGER,time_updated INTEGER,data TEXT);
    CREATE TABLE part(id TEXT,message_id TEXT,session_id TEXT,time_created INTEGER,time_updated INTEGER,data TEXT)`, db => {
    db.exec("INSERT INTO session VALUES ('native','parent','CLI title','project',10000,20000), ('deleted',NULL,'CLI title','project',10000,20000)")
    const message = db.prepare("INSERT INTO message VALUES (?,'native',?,?,?)")
    message.run('user',11000,11000,JSON.stringify({role:'user'}))
    message.run('abandoned',11100,11100,JSON.stringify({role:'assistant'}))
    message.run('hidden',11500,11500,JSON.stringify({role:'assistant',finish:'stop',
      semantics:{origin:'agent_runtime',kind:'assistant_response',transcriptVisibility:'hidden'}}))
    message.run('answer',12000,12000,JSON.stringify({role:'assistant',finish:'stop',time:{completed:13000},
      semantics:{origin:'agent_runtime',kind:'assistant_response',transcriptVisibility:'visible'}}))
    const part = db.prepare("INSERT INTO part VALUES (?,?,'native',?,?,?)")
    part.run('2','answer',13000,13000,JSON.stringify({type:'text',text:'Reply'}))
    part.run('3','hidden',11500,11500,JSON.stringify({type:'text',text:'PRIVATE'}))
    part.run('4','abandoned',11100,11100,JSON.stringify({type:'step-start'}))
    part.run('1','answer',12000,12000,JSON.stringify({type:'reasoning',text:'PRIVATE'}))
    part.run('0','user',11000,11000,JSON.stringify({type:'text',text:'Question'}))
  })
  const rows = await scanAgentRoot(root)
  assert.equal(rows.length, 2)
  const row = rows.find(item => item.id === 'native')
  assert.equal(row.title, 'Desktop title')
  assert.equal(row.parentId, 'parent')
  assert.equal(row.startedAt, '1970-01-01T00:00:10.000Z')
  assert.equal((await readAgentSession(row))[0].at, '1970-01-01T00:00:11.000Z')
  assert.deepEqual((await readAgentSession(row)).map(event => event.text), ['Question','Reply'])
  await assert.rejects(readAgentSession(rows.find(item => item.id === 'missing')), /仅索引/)
})

test('Antigravity titles use real titles, previews, safe user prompts and dated fallbacks in order', async t => {
  const root = await fixture(t, 'antigravity')
  const { scanAgentRoot } = await adapter()
  const id = 'f56b3acc-c25e-4994-ad8e-a192f36ea2d3'
  sqlite(join(root.path, 'conversation_summaries.db'),
    'CREATE TABLE conversation_summaries(conversation_id TEXT,title TEXT,preview TEXT,updated_at TEXT)', db => {
      const add = db.prepare('INSERT INTO conversation_summaries VALUES (?,?,?,?)')
      add.run(id, ' ', '数据库表结构优化重构', null)
      add.run('named', '正式标题', '摘要', null)
      add.run('prompt', id, id, null)
      add.run('empty', null, '', '2026-08-07T09:18:57Z')
      add.run('missing', null, null, null)
    })
  const dir = 'brain/prompt/.system_generated/logs/'
  await save(root, dir + 'transcript.jsonl', jsonl([
    {type:'USER_INPUT',source:'SYSTEM',content:'SYSTEM TEXT'},
    {type:'USER_INPUT',synthetic:true,content:'SYNTHETIC'},
    {type:'USER_INPUT',hidden:true,content:'HIDDEN'},
    {type:'USER_INPUT',content:'<thinking>PRIVATE</thinking>'},
    {type:'USER_INPUT',source:'USER_EXPLICIT',content:'  优化样品\n  查询 13800138000'},
    {type:'USER_INPUT',content:'后续问题'}
  ]))
  const scan = async () => new Map((await scanAgentRoot(root)).map(r => [r.id, r]))
  const first = await scan()
  assert.equal(first.get(id).title, '数据库表结构优化重构')
  assert.equal(first.get('named').title, '正式标题')
  assert.equal(first.get('prompt').title, '优化样品 查询 [已脱敏]')
  assert.match(first.get('empty').title, /^未命名会话 · 2026-08-\d\d \d\d:\d\d$/)
  assert.equal(first.get('missing').title, '未命名会话')
  await save(root, dir + 'transcript.jsonl', 'broken')
  await save(root, dir + 'transcript_full.jsonl', jsonl([{type:'user',text:'新版正文问题'}]))
  assert.equal((await scan()).get('prompt').title, '新版正文问题')
})

test('Antigravity decodes encoded drive letters, resolves unambiguous project IDs and keeps unknowns separate', async t => {
  const root = await fixture(t, 'antigravity')
  const { scanAgentRoot } = await adapter()
  sqlite(join(root.path, 'conversation_summaries.db'), 'CREATE TABLE conversation_summaries(conversation_id TEXT, workspace_uris TEXT, project_id TEXT)', db => {
    const add = db.prepare('INSERT INTO conversation_summaries VALUES(?,?,?)')
    add.run('first',JSON.stringify(['file:///d%3A/work%20area/%E8%B1%86%E8%A7%92']), 'p')
    add.run('second','', 'p')
    add.run('missing','bad', 'q')
    add.run('other','["https://example.com/work"]',null)
    add.run('multi','["file:///d:/a","file:///d:/b"]','r')
    add.run('ambiguous','', 'r')
  })
  const map = new Map((await scanAgentRoot(root)).map(r=>[r.id,r]))
  for(const id of ['first','second']) {
    assert.equal(map.get(id).project,'豆角')
    assert.equal(map.get(id).locator.projectPath,'D:\\work area\\豆角')
  }
  for(const id of ['missing','other','ambiguous']) assert.equal(map.get(id).project,undefined)
  assert.deepEqual(map.get('multi').projectPaths,['D:\\a','D:\\b'])
})

test('Antigravity checks the native transcript for truncation before yielding ordered public steps', async t => {
  const root = await fixture(t, 'antigravity')
  const { scanAgentRoot, readAgentSession } = await adapter()
  sqlite(join(root.path, 'conversation_summaries.db'), `CREATE TABLE conversation_summaries(conversation_id TEXT,title TEXT,updated_at TEXT,parent_id TEXT)`, db => {
    db.exec("INSERT INTO conversation_summaries VALUES ('first','First','2026-10-01T08:00:00+08:00',NULL), ('second','Second',NULL,'first')")
  })
  await save(root, 'brain/first/.system_generated/logs/transcript.jsonl', jsonl([
    {type:'assistant',step_index:2,created_at:'2026-10-01T08:00:00+08:00',text:'Public reply'},
    {type:'user',step_index:1,text:'Public input'},
    {type:'thinking',step_index:3,text:'PRIVATE'},
    {type:'assistant',step_index:4,thought:true,text:'PRIVATE'},
    {type:'assistant',step_index:5,hidden:true,text:'PRIVATE'},
    {type:'assistant',step_index:6,channel:'analysis',text:'PRIVATE'},
    {type:'assistant',step_index:7,tool_call:{name:'fixture'},text:'PRIVATE'},
  ]))
  await save(root, 'brain/second/.system_generated/logs/transcript.jsonl', jsonl([{type:'user',step_index:1,text:'Input',truncated:true}]))
  const rows = await scanAgentRoot(root)
  const first = rows.find(row => row.id === 'first')
  const second = rows.find(row => row.id === 'second')
  assert.equal(first.updatedAt, '2026-10-01T00:00:00.000Z')
  assert.equal(second.parentId, 'first')
  assert.deepEqual((await readAgentSession(first)).map(event => event.text), ['Public input','Public reply'])
  await assert.rejects(readAgentSession(second), /截断/)
})

test('Antigravity tries the full transcript when the compact log ends in tool output', async t => {
  const root = await fixture(t, 'antigravity')
  const { scanAgentRoot, readAgentSession } = await adapter()
  const dir = 'brain/task/.system_generated/logs/'
  const steps = [
    { type: 'USER_INPUT', content: 'Question', status: 'DONE' },
    { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command' }], status: 'DONE' },
    { type: 'GENERIC', status: 'DONE', content: 'Command exited' }
  ]
  await save(root, dir + 'transcript.jsonl', jsonl(steps))
  await save(root, dir + 'transcript_full.jsonl', jsonl(steps))
  await assert.rejects(readAgentSession((await scanAgentRoot(root))[0]), /最终答复/)
  await save(root, dir + 'transcript_full.jsonl', jsonl([...steps,
    { type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content: 'Final' }]))
  const events = await readAgentSession((await scanAgentRoot(root))[0])
  assert.equal(events.at(-1).text, 'Final')
})

test('Antigravity checks truncated fields on visible messages and ignores incomplete tool evidence', async t => {
  const root = await fixture(t, 'antigravity')
  const { scanAgentRoot, readAgentSession } = await adapter()
  const path = 'brain/example/.system_generated/logs/'
  const reply = { step_type: 'PLANNER_RESPONSE', content: 'Final answer' }
  await save(root, path + 'transcript.jsonl', jsonl([
    { step_type: 'USER_INPUT', content: 'Partial', truncated_fields: ['content'] }, reply
  ]))
  await assert.rejects(readAgentSession((await scanAgentRoot(root))[0]), /截断/)
  await save(root, path + 'transcript_full.jsonl', jsonl([
    { step_type: 'USER_INPUT', content: 'Complete' },
    { step_type: 'RUN_COMMAND', output: '3 passed', status: 'ok', exit_code: 0, truncated_fields: ['output'] },
    { ...reply, truncated_fields: ['thinking'] }
  ]))
  const events = await readAgentSession((await scanAgentRoot(root))[0])
  assert.deepEqual(events.map(event => event.text), ['Complete', 'Final answer'])
})

test('Claude Code uses the latest parent chain and skips private or wrapping blocks', async t => {
  const root = await fixture(t, 'claude-code')
  const { scanAgentRoot, readAgentSession } = await adapter()
  const timestamp = '2026-11-30T09:00:00Z'
  const records = [
    {sessionId:'session',type:'user',uuid:'user',parentUuid:null,timestamp,message:{role:'user',content:'Choose B'}},
    {sessionId:'session',type:'assistant',uuid:'old',parentUuid:'user',timestamp,message:{role:'assistant',content:[{type:'text',text:'Old answer'}]}},
    {sessionId:'session',type:'assistant',uuid:'new',parentUuid:'user',timestamp,message:{role:'assistant',content:[{type:'thinking',thinking:'PRIVATE'},{type:'tool_use',id:'tool',name:'Bash',input:{command:'PRIVATE COMMAND'}},{type:'text',text:'B selected'}]}},
    {sessionId:'session',type:'user',uuid:'result',parentUuid:'new',timestamp,message:{role:'user',content:[{type:'text',text:'<system-reminder>PRIVATE</system-reminder>'},{type:'tool_result',tool_use_id:'tool',is_error:true,content:'FAILED TestFoo\nPRIVATE OUTPUT'}]}},
    {sessionId:'session',type:'assistant',uuid:'final',parentUuid:'result',timestamp,message:{role:'assistant',stop_reason:'end_turn',content:[{type:'text',text:'B confirmed'}]}},
  ]
  await save(root, 'projects/example/session.jsonl', jsonl(records))
  const rows = await scanAgentRoot(root)
  assert.equal(rows.length, 1)
  const events = await readAgentSession(rows[0])
  assert.deepEqual(events.map(event => event.role), ['user','tool','assistant'])
  assert.match(events[1].text, /FAILED TestFoo/)
  assert.doesNotMatch(events.map(event => event.text).join(' '), /PRIVATE|Old answer|B selected/)
  await save(root, 'projects/example/session.jsonl', jsonl(records) + '{"incomplete":')
  await assert.rejects(readAgentSession(rows[0]), /变化|写入|不完整/)
})

test('ChatGPT uses the official current-node chain and stable export instance', async t => {
  const root = await fixture(t, 'chatgpt')
  const { scanAgentRoot, readAgentSession } = await adapter()
  const node = (id, parent, role, parts, rest = {}) => ({ id, parent, message:{ id, author:{role}, create_time:11, content:{content_type:'text',parts}, status:'finished_successfully', ...rest } })
  const body = JSON.stringify([{id:'chat',title:'Exported chat',create_time:10,update_time:12,current_node:'new',mapping:{
    system:node('system',null,'system',['PRIVATE']),
    user:node('user','system','user',['User choice']),
    old:node('old','user','assistant',['Old answer']),
    analysis:node('analysis','user','assistant',['PRIVATE'],{channel:'analysis'}),
    new:node('new','analysis','assistant',['Current answer'],{channel:'final',recipient:'all'}),
  }}])
  await save(root, 'conversations-001.json', body)
  const first = (await scanAgentRoot(root))[0]
  const repacked = await save(root, 'renamed.json', body)
  const second = (await scanAgentRoot({...root,path:repacked}))[0]
  assert.equal(first.instance, second.instance)
  assert.equal(first.id, 'chat')
  assert.deepEqual((await readAgentSession(first)).map(event => [event.role,event.text]), [['user','User choice'],['assistant','Current answer']])
})

test('Codex notices a stale history projection and reads the selected complete rollout', async t => {
  const root = await fixture(t, 'codex')
  const { scanAgentRoot, readAgentSession } = await adapter()
  const log = await save(root, 'sessions/rollout-fresh.jsonl', jsonl([
    {type:'session_meta',payload:{id:'fresh'}},
    {type:'event_msg',payload:{type:'task_started',turn_id:'a'}},
    {type:'event_msg',payload:{type:'user_message',message:'Old request'}},
    {type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'Old request'}]}},
    {type:'response_item',payload:{type:'message',role:'assistant',phase:'final_answer',content:[{type:'output_text',text:'Old answer'}]}},
    {type:'event_msg',payload:{type:'agent_message',message:'Old answer',phase:'final_answer'}},
    {type:'event_msg',payload:{type:'task_complete',turn_id:'a'}},
    {type:'event_msg',payload:{type:'task_started',turn_id:'b'}},
    {type:'event_msg',payload:{type:'user_message',message:'New request'}},
    {type:'event_msg',payload:{type:'agent_message',message:'New answer',phase:'final_answer'}},
    {type:'event_msg',payload:{type:'task_complete',turn_id:'b'}},
  ]))
  sqlite(join(root.path, 'state_5.sqlite'), 'CREATE TABLE threads (id TEXT, rollout_path TEXT); CREATE TABLE thread_spawn_edges(child_thread_id TEXT,parent_thread_id TEXT)', db => {
    db.prepare('INSERT INTO threads VALUES (?,?)').run('fresh',log)
    db.exec("INSERT INTO thread_spawn_edges VALUES ('fresh','parent')")
  })
  sqlite(join(root.path, 'thread_history_1.sqlite'), 'CREATE TABLE thread_turns (thread_id TEXT, status TEXT);'
    + 'CREATE TABLE thread_items(thread_id TEXT,item_id TEXT,item_json TEXT);'
    + 'CREATE TABLE thread_history_projection_state(thread_id TEXT,next_rollout_byte_offset INTEGER,next_rollout_ordinal INTEGER)', db => {
    db.exec("INSERT INTO thread_turns VALUES ('fresh','completed'); INSERT INTO thread_history_projection_state VALUES ('fresh',12,1)")
    db.prepare("INSERT INTO thread_items VALUES ('fresh','stale',?)").run(JSON.stringify({type:'agentMessage',text:'Old answer'}))
  })
  const [row] = await scanAgentRoot(root)
  assert.equal(row.parentId,'parent')
  assert.deepEqual((await readAgentSession(row)).map(event => event.text), ['Old request','Old answer','New request','New answer'])
})

test('Codex reads live uncheckpointed WAL and leaves no new sidecar on a closed WAL database', async t => {
  const root = await fixture(t, 'codex')
  const { scanAgentRoot } = await adapter()
  const dbPath = join(root.path, 'state_5.sqlite')
  const writer = new DatabaseSync(dbPath)
  try {
    writer.exec("PRAGMA journal_mode=WAL; CREATE TABLE threads(id TEXT,title TEXT); INSERT INTO threads VALUES ('live','Uncheckpointed')")
    assert.deepEqual((await scanAgentRoot(root)).map(row => row.title), ['Uncheckpointed'])
  } finally { writer.close() }
  assert.deepEqual(await readdir(root.path), ['state_5.sqlite'])
  assert.deepEqual((await scanAgentRoot(root)).map(row => row.title), ['Uncheckpointed'])
  assert.deepEqual(await readdir(root.path), ['state_5.sqlite'])
})

test('ChatGPT scans JSON shards inside ZIP and refuses replaced archives at selection', async t => {
  const root = await fixture(t, 'chatgpt')
  const { scanAgentRoot, readAgentSession } = await adapter()
  const path = join(root.path, 'export.zip')
  const zip = new ZipArchive()
  const target = createWriteStream(path)
  const finished = new Promise((resolve, reject) => {
    target.on('close', resolve)
    target.on('error', reject)
    zip.on('error', reject)
  })
  zip.pipe(target)
  const conversation = id => ({id,title:id,current_node:'a',mapping:{a:{id:'a',parent:null,message:{
    id:'a',author:{role:'assistant'},content:{content_type:'text',parts:['Public '+id]},status:'finished_successfully',
  }}}})
  for (const part of [1,2]) zip.append(JSON.stringify([conversation('zip-'+part)]),{name:'export/conversations-'+part+'.json'})
  zip.append('not used',{name:'user.json'})
  await zip.finalize()
  await finished
  const rows = await scanAgentRoot({...root,path})
  assert.deepEqual(rows.map(row => row.id), ['zip-1','zip-2'])
  assert.equal((await readAgentSession(rows[1]))[0].text, 'Public zip-2')
  await writeFile(path, 'modified')
  await assert.rejects(readAgentSession(rows[1]), /变化/)
})

test('Claude does not discover through a directory link', async t => {
  const root = await fixture(t, 'claude-code')
  const external = await fixture(t, 'claude-code')
  const { scanAgentRoot } = await adapter()
  await save(external, 'private.jsonl', jsonl([{sessionId:'private',type:'user',message:{role:'user',content:'PRIVATE'}}]))
  await mkdir(join(root.path, 'projects'), {recursive:true})
  try {
    await symlink(external.path, join(root.path, 'projects', 'link'), process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES') { t.skip('Directory links unavailable'); return }
    throw error
  }
  assert.deepEqual(await scanAgentRoot(root), [])
})
