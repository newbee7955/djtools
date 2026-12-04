import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import pg from 'pg'
import { AccountService } from '../src/account/service.ts'
import { deriveDeviceCodeFromPublicKey } from '../src/identity.ts'

test('account quotas serialize new identities, reproof is free, and old access cannot survive removal or recovery',
  {skip:!process.env.ACCOUNT_TEST_DATABASE_URL && 'set ACCOUNT_TEST_DATABASE_URL'}, async t=>{
  const schema='policy_'+randomBytes(8).toString('hex'),base=new pg.Pool({connectionString:process.env.ACCOUNT_TEST_DATABASE_URL})
  await base.query('CREATE SCHEMA '+schema)
  const db=new pg.Pool({connectionString:process.env.ACCOUNT_TEST_DATABASE_URL,options:'-c search_path='+schema})
  const mailbox=[], options={db,registration:'public',secret:randomBytes(32),sendCode:async(...v)=>{mailbox.push(v)},maxDevices:1,maxSessions:2,auditRetentionDays:30}
  let svc=new AccountService(options);await svc.start()
  t.after(async()=>{svc.stop();await db.end();await base.query('DROP SCHEMA '+schema+' CASCADE');await base.end()})
  const call=(route,body={},token='')=>svc.dispatch(route,body,token,'192.0.2.1',()=>undefined)
  const email='owner@example.org',password='testing a long and safe password',newpass=password+' changed'
  await call('POST register/code',{email})
  await call('POST register/complete',{email,code:mailbox.at(-1)[2],password})
  const logins=await Promise.allSettled(Array.from({length:3},()=>call('POST login',{email,password})))
  const good=logins.filter(v=>v.status==='fulfilled').map(v=>v.value.token)
  assert.equal(good.length,2)
  assert.equal(logins.find(v=>v.status==='rejected').reason.message,'SESSION_LIMIT_REACHED')
  function identity() {
    const {publicKey,privateKey}=generateKeyPairSync('ed25519'),key=publicKey.export({type:'spki',format:'der'}).toString('base64'),deviceCode=deriveDeviceCodeFromPublicKey(key)
    return {key,bind:async (token,existingOnly=false,prefix=existingOnly?'doujiao-account-reprove-v1':'doujiao-account-bind-v1')=>{
      const {challenge}=await call('POST devices/challenge',{},token)
      return call('POST devices/bind',{existingOnly,challenge,deviceCode,publicKey:key,kind:'windows',name:'Windows',signature:sign(null,Buffer.from(JSON.stringify([prefix,challenge,deviceCode,'windows'])),privateKey).toString('base64')},token)
    }}
  }
  const devices=[identity(),identity()]
  const binds=await Promise.allSettled(devices.map((d,i)=>d.bind(good[i])))
  assert.equal(binds.filter(x=>x.status==='fulfilled').length,1)
  const index=binds.findIndex(x=>x.status==='fulfilled'),host=devices[index],bound=good[index],other=good[1-index]
  assert.equal(binds[1-index].reason.message,'DEVICE_LIMIT_REACHED')
  await host.bind(bound,true)
  await assert.rejects(host.bind(bound,false,'doujiao-account-reprove-v1'),e=>e.status===403)
  await assert.rejects(call('POST devices/unbind',{publicKey:devices[1-index].key},other),e=>e.status===403)
  await call('POST devices/unbind',{publicKey:host.key},other)
  await assert.rejects(host.bind(other,true),e=>e.status===409)
  assert.equal((await db.query('SELECT 1 FROM ra_devices')).rowCount,0)
  await assert.rejects(call('GET me',{},bound),e=>e.status===401)
  assert.equal((await call('GET me',{},other)).email,email)
  const accepted=await svc.adminReset(email)
  assert.deepEqual(accepted,{ok:true})
  await assert.rejects(svc.adminReset(email),e=>e.status===429)
  const code=mailbox.at(-1)[2]
  // Any old-password login which commits first is removed by the password-reset transaction.
  const race=await Promise.allSettled([call('POST reset/complete',{email,code,password:newpass}),call('POST login',{email,password}),call('POST logout',{},other)])
  assert.equal(race[0].status,'fulfilled')
  assert.ok(race.filter(x=>x.status==='rejected').every(x=>x.reason.status===401))
  assert.equal((await db.query('SELECT * FROM ra_sessions')).rowCount,0)
  assert.equal((await call('POST login',{email,password:newpass})).email,email)
  await db.query("INSERT INTO ra_audit(action,outcome,created_at) VALUES('expired','ok',now()-interval '31 days'),('kept','ok',now()-interval '29 days')")
  svc.stop();svc=new AccountService(options);await svc.start()
  assert.deepEqual((await db.query("SELECT action FROM ra_audit WHERE action IN ('expired','kept')")).rows,[{action:'kept'}])
})
