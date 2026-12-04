import test from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes,randomUUID} from 'node:crypto'
import {accountAdministration} from '../src/account/administration.ts'
import {AccountService} from '../src/account/service.ts'
import {loginBucket} from '../src/account/security.ts'
test('operator actions isolate ownership, invalidate access and record the actor atomically',{skip:!process.env.ACCOUNT_TEST_DATABASE_URL}, async t=>{
 const {default:pg}=await import('pg')
 const base=new pg.Pool({connectionString:process.env.ACCOUNT_TEST_DATABASE_URL}),schema='ops_'+randomBytes(8).toString('hex')
 await base.query('CREATE SCHEMA '+schema)
 const db=new pg.Pool({connectionString:process.env.ACCOUNT_TEST_DATABASE_URL,options:'-c search_path='+schema})
 const mail=[],svc=new AccountService({db,secret:randomBytes(32),registration:'closed',sendCode:async(...v)=>{mail.push(v)}})
 await svc.start()
 t.after(async()=>{svc.stop();await db.end();await base.query('DROP SCHEMA '+schema+' CASCADE');await base.end()})
 const api=accountAdministration(svc,()=>undefined),actor='lab-manager',a=randomUUID(),b=randomUUID()
 const run=(op,id=a,target='')=>api(op,{id,target,q:'',offset:'0'},actor)
 await db.query("INSERT INTO ra_accounts(id,email,password_hash) VALUES($1,'alice@example.test','private-hash'),($2,'bob@example.test','private-hash')",[a,b])
 const device=async(key,owner)=>db.query("INSERT INTO ra_devices(public_key,device_code,account_id,name,kind) VALUES($1,'123456789',$2,'PC','windows')",[key,owner])
 await device('key-a',a);await device('key-b',b)
 await db.query("INSERT INTO ra_sessions(token_hash,account_id,device_key,expires_at) VALUES('token-private',$1,'key-a',now()+interval '1 hour')",[a])
 let out=await api('accounts',{id:'',q:'alice',offset:'0'},'lab-reader')
 assert.equal(out.rows.length,1);assert.equal(out.rows[0].devices,1);assert.doesNotMatch(JSON.stringify(out),/private-hash|token-private/)
 assert.equal((await run('devices')).devices.length,1)
 await assert.rejects(run('unbind',a,'key-b'))
 assert.equal((await run('devices',b)).devices.length,1)
 await run('reset');assert.equal(mail.at(-1)?.[0],'alice@example.test')
 await db.query("INSERT INTO ra_login_failures(account_key,failures,window_start,last_failure,retry_at) VALUES($1,6,now(),now(),now())",[loginBucket(svc.options.secret,'alice@example.test')])
 await run('unlock');assert.equal((await db.query('SELECT * FROM ra_login_failures')).rowCount,0)
 await run('disable');assert.equal((await db.query('SELECT * FROM ra_sessions')).rowCount,0)
 await run('enable');assert.equal((await db.query('SELECT * FROM ra_sessions')).rowCount,0)
 const audit=(await run('audit')).rows.filter(r=>r.actor===actor)
 assert.ok(audit.some(r=>r.action==='admin.disable'&&r.outcome==='ok'))
 assert.ok(audit.some(r=>r.action==='admin.unbind'&&r.outcome==='denied'&&r.subject.includes('key-b')&&r.subject.includes(a)))
 assert.doesNotMatch(JSON.stringify(audit),/private-hash|token-private/)
 await run('unbind',a,'key-a')
 assert.equal((await run('devices')).devices.length,0)
})
