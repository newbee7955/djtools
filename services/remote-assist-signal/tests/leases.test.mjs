import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID, generateKeyPairSync, sign } from 'node:crypto'
import pg from 'pg'
import { SignalServer } from '../src/server.ts'
import { AccountService } from '../src/account/service.ts'
import { deriveDeviceCodeFromPublicKey } from '../src/identity.ts'
import { registrationMessage } from '../src/wire-auth.ts'

const database = process.env.ACCOUNT_TEST_DATABASE_URL
test('real signed peers must share a grant and keep both sides of the exact lease alive', {skip: !database && 'set ACCOUNT_TEST_DATABASE_URL'}, async t => {
  const schema = 'leases_' + randomBytes(8).toString('hex')
  const base = new pg.Pool({connectionString:database})
  await base.query('CREATE SCHEMA '+schema)
  const db = new pg.Pool({connectionString:database,options:'-c search_path='+schema})
  const accounts = new AccountService({db,secret:randomBytes(32),registration:'closed',sendCode:async()=>{}})
  const signal = new SignalServer({port:0,accounts}), port = await signal.start()
  t.after(async()=>{ await signal.stop(); await db.end(); await base.query('DROP SCHEMA '+schema+' CASCADE'); await base.end() })
  const post = async (route,token,data) => {
    const r = await fetch(`http://127.0.0.1:${port}/v1/account/${route}`,{method:data===undefined?'GET':'POST',
      headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(data)})
    return {status:r.status,...await r.json()}
  }
  const user = async () => {
    const id = randomUUID()
    await db.query('INSERT INTO ra_accounts(id,email,password_hash) VALUES($1,$2,$3)',[id,id+'@example.com','unused'])
    return id
  }
  const bearer = async (owner,key=null) => {
    const token=randomBytes(32).toString('base64url'),hash=createHash('sha256').update(token).digest('hex')
    await db.query("INSERT INTO ra_sessions(token_hash,account_id,expires_at,device_key) VALUES($1,$2,now()+interval '1 day',$3)",[hash,owner,key])
    return token
  }
  async function device(owner,kind) {
    const {publicKey,privateKey}=generateKeyPairSync('ed25519'),key=publicKey.export({type:'spki',format:'der'}).toString('base64')
    const code=deriveDeviceCodeFromPublicKey(key),token=await bearer(owner)
    const proof=x=>sign(null,Buffer.from(x),privateKey).toString('base64')
    const {challenge}=await post('devices/challenge',token,{})
    assert.equal((await post('devices/bind',token,{publicKey:key,deviceCode:code,kind,name:kind,challenge,signature:proof(JSON.stringify(['doujiao-account-bind-v1',challenge,code,kind]))})).status,200)
    const events=[]
    const connect=async()=>{
      const ws=new WebSocket('ws://127.0.0.1:'+port)
      await new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>reject(Error('WS registration timeout')),2000)
        ws.onmessage=({data})=>{
          const m=JSON.parse(data),timestamp=Date.now()
          if(m.type==='challenge') ws.send(JSON.stringify({v:1,type:'register',from:code,timestamp,
            sig:proof(registrationMessage(code,timestamp,m.payload.challenge)),payload:{publicKey:key}}))
          if(m.type==='registered'){clearTimeout(timer);resolve()}
          events.push(m)
        }
      })
      return ws
    }
    return {key,code,token,connect,events}
  }
  const owner=await user(), stranger=await user(), target=await device(owner,'windows'), controller=await device(owner,'android'), outsider=await device(stranger,'windows')
  const create=(who,key,permission)=>post('grants',who,{controllerKey:key,permission})
  assert.equal((await create(controller.token,target.key,'control')).status,403)
  assert.equal((await create(target.token,outsider.key,'view')).status,403)
  assert.equal((await create(target.token,target.key,'view')).status,403)
  const grant=await create(target.token,controller.key,'view')
  assert.equal(grant.status,200)
  assert.deepEqual((await post('grants',outsider.token)).grants,[])
  assert.deepEqual((await post('grants',controller.token)).grants,[{grantId:grant.grantId,targetKey:target.key,controllerKey:controller.key,permission:'view'}])
  const sid=()=> 's_'+randomUUID()
  const issue=(token,sessionId,permission='view')=>post('leases',token,{grantId:grant.grantId,sessionId,permission})
  const check=(token,lease,sessionId)=>post('leases/check',token,{leaseId:lease.leaseId,sessionId})
  assert.equal((await issue(controller.token,sid())).status,403)
  const wc=await controller.connect(), wt=await target.connect()
  assert.equal((await issue(controller.token,sid(),'control')).status,403)
  assert.equal((await issue(target.token,sid())).status,403)
  const s=sid(), lease=await issue(controller.token,s)
  assert.equal(lease.status,200)
  assert.ok(lease.expiresAt>Date.now() && lease.expiresAt<=Date.now()+30_000)
  assert.equal((await issue(controller.token,s)).status,409)
  assert.equal((await check(outsider.token,lease,s)).status,403)
  assert.equal((await check(await bearer(owner,controller.key),lease,s)).status,403)
  assert.equal((await check(await bearer(owner,target.key),lease,s)).status,403)
  assert.equal((await check(target.token,lease,sid())).status,403)
  const live=await check(target.token,lease,s)
  assert.deepEqual([live.status,live.controllerKey,live.targetKey,live.grantId,live.permission,live.sessionId],[200,controller.key,target.key,grant.grantId,'view',s])
  await db.query("UPDATE ra_leases SET target_until=now()-interval '1 second' WHERE id=$1",[lease.leaseId])
  assert.equal((await check(controller.token,lease,s)).status,403)
  assert.equal((await check(target.token,lease,s)).status,403)
  const s2=sid(),l2=await issue(controller.token,s2)
  assert.equal(l2.status,200)
  const replacement=await controller.connect()
  assert.equal((await check(controller.token,l2,s2)).status,403)
  const s3=sid(),l3=await issue(controller.token,s3)
  assert.equal(l3.status,200)
  assert.equal((await post('grants/revoke',outsider.token,{grantId:grant.grantId})).status,403)
  assert.equal((await post('grants/revoke',target.token,{grantId:grant.grantId})).status,200)
  assert.equal((await check(controller.token,l3,s3)).status,403)
  const until=Date.now()+2000
  while (![target,controller].every(x=>x.events.some(e=>e.type==='account-lease-revoked'&&e.payload.leaseId===l3.leaseId)) && Date.now()<until) await new Promise(r=>setTimeout(r,10))
  for (const side of [target,controller]) assert.ok(side.events.some(e=>e.from==='server'&&e.type==='account-lease-revoked'&&e.payload.sessionId===s3&&e.payload.leaseId===l3.leaseId))
  assert.deepEqual((await post('grants',controller.token)).grants,[])
  const grant2=await create(target.token,controller.key,'control')
  const s4=sid(), l4=await post('leases',controller.token,{grantId:grant2.grantId,sessionId:s4,permission:'view'})
  assert.equal(l4.status,200)
  assert.equal((await check(controller.token,l4,s4)).permission,'view')
  assert.equal((await post('leases/end',outsider.token,{leaseId:l4.leaseId})).status,403)
  assert.equal((await post('leases/end',controller.token,{leaseId:l4.leaseId})).status,200)
  assert.equal((await check(controller.token,l4,s4)).status,403)
  const s5=sid(), l5=await post('leases',controller.token,{grantId:grant2.grantId,sessionId:s5,permission:'control'})
  assert.equal(l5.status,200)
  await db.query('UPDATE ra_accounts SET disabled_at=now() WHERE id=$1',[owner])
  await db.query('UPDATE ra_accounts SET disabled_at=NULL WHERE id=$1',[owner])
  assert.equal((await check(controller.token,l5,s5)).status,401)
  assert.equal((await db.query('SELECT 1 FROM ra_grants WHERE id=$1',[grant2.grantId])).rowCount,0)
  assert.equal((await db.query('SELECT 1 FROM ra_leases WHERE id=$1',[l5.leaseId])).rowCount,0)
  const freshTarget=await bearer(owner,target.key),freshController=await bearer(owner,controller.key)
  const g3=await create(freshTarget,controller.key,'view')
  const s6=sid(),l6=await post('leases',freshController,{grantId:g3.grantId,sessionId:s6,permission:'view'})
  assert.equal(l6.status,200)
  assert.equal((await post('devices/unbind',outsider.token,{publicKey:controller.key})).status,403)
  assert.equal((await post('devices/unbind',freshTarget,{publicKey:controller.key})).status,200)
  assert.equal((await check(freshController,l6,s6)).status,401)
  assert.equal((await check(freshTarget,l6,s6)).status,403)
  assert.equal((await post('me',freshTarget)).status,200)
  assert.deepEqual((await post('grants',freshTarget)).grants,[])
  wc.close(); wt.close(); replacement.close()
})
