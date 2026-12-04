import test from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import pg from 'pg'
import { AccountService } from '../src/account/service.ts'
test('only eligible deliveries consume the global quota; concurrent sends cannot exceed it or reveal suppression',{skip:!process.env.ACCOUNT_TEST_DATABASE_URL},async t=>{
 const uri=process.env.ACCOUNT_TEST_DATABASE_URL,schema='mail_'+randomBytes(8).toString('hex')
 const base=new pg.Pool({connectionString:uri});await base.query('CREATE SCHEMA '+schema)
 const db=new pg.Pool({connectionString:uri,options:'-c search_path='+schema}),mail=[]
 const service=new AccountService({db,secret:randomBytes(32),registration:'public',globalMailHourly:1,sendCode:async(e)=>{mail.push(e)}})
 await service.start()
 t.after(async()=>{service.stop();await db.end();await base.query('DROP SCHEMA '+schema+' CASCADE');await base.end()})
 const send=(purpose,email)=>service.dispatch('POST '+purpose+'/code',{email},'','127.0.0.1',()=>undefined)
 assert.deepEqual(await send('reset','unknown@example.invalid'),{ok:true});assert.equal(mail.length,0)
 const responses=await Promise.all(['first','second'].map(x=>send('register',x+'@example.invalid')))
 assert.deepEqual(responses,[{ok:true},{ok:true}]);assert.equal(mail.length,1)
 assert.deepEqual(await send('reset','also-unknown@example.invalid'),{ok:true})
 assert.equal((await db.query("SELECT id FROM ra_audit WHERE action='mail.budget' AND outcome='exhausted'")).rowCount,1)
 assert.equal((await db.query('SELECT email FROM ra_email_codes')).rowCount,1)
})
