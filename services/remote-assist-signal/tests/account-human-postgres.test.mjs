import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {randomBytes} from 'node:crypto'
import pg from 'pg'
import {AccountService} from '../src/account/service.ts'
import {HumanCheck} from '../src/account/human.ts'
test('public risk checks require a site-verified voucher that is action, network and time bound and one-use',{skip:!process.env.ACCOUNT_TEST_DATABASE_URL},async t=>{
 const schema='human_'+randomBytes(8).toString('hex'),base=new pg.Pool({connectionString:process.env.ACCOUNT_TEST_DATABASE_URL})
 await base.query('CREATE SCHEMA '+schema)
 const db=new pg.Pool({connectionString:process.env.ACCOUNT_TEST_DATABASE_URL,options:'-c search_path='+schema})
 const svc=new AccountService({db,secret:randomBytes(32),registration:'public',sendCode:async()=>{}})
 await svc.start()
 const human=new HumanCheck(svc.options,{site:'test',secret:'test',host:'test.invalid'},async()=>new Response(JSON.stringify({success:true,hostname:'test.invalid',action:'doujiao_register'})))
 const server=createServer((req,res)=>human.page(req,res,'127.0.0.1'))
 await new Promise(r=>server.listen(0,'127.0.0.1',r))
 t.after(async()=>{server.close();svc.stop();await db.end();await base.query('DROP SCHEMA '+schema+' CASCADE');await base.end()})
 const url='http://127.0.0.1:'+server.address().port+'/v1/account/human'
 assert.equal((await fetch(url+'?purpose=invalid')).status,400)
 const headers={Origin:'https://test.invalid','Content-Type':'application/x-www-form-urlencoded'}
 async function mint(){const r=await fetch(url+'/verify?purpose=register',{method:'POST',headers,body:'cf-turnstile-response=fake'});assert.equal(r.status,200);return /<code>([a-f0-9]{24})<\/code>/.exec(await r.text())[1]}
 const proof=await mint(), email='test@example.invalid', test=(ip,purpose,value)=>human.required('POST '+purpose+'/code',ip,email,value)
 for(const [ip,p] of [['127.0.0.1','register'],['127.0.0.1','reset'],['127.0.0.2','register']]){
  for(let i=0;i<4;i++)assert.equal(await test(ip,p,''),false)
  assert.equal(await test(ip,p,''),true)
 }
 assert.equal(await test('127.0.0.2','register',proof),true)
 assert.equal(await test('127.0.0.1','reset',proof),true)
 const group=await Promise.all([1,2].map(()=>test('127.0.0.1','register',proof)))
 assert.deepEqual(group.sort(),[false,true])
 const expired=await mint();await db.query("UPDATE ra_human_proofs SET expires_at=now()-interval '1 second'")
 assert.equal(await test('127.0.0.1','register',expired),true)
})
