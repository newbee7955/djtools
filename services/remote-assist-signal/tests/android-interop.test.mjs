import test from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes,generateKeyPairSync,sign} from 'node:crypto'
import {spawn} from 'node:child_process'
import {resolve} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import pg from 'pg'
import {SignalServer} from '../src/server.ts'
import {AccountService} from '../src/account/service.ts'
import {deriveDeviceCodeFromPublicKey} from '../src/identity.ts'
import {registrationMessage,verifyPeerMessage} from '../src/wire-auth.ts'

// Opt-in. The sibling checkout is only needed for this cross-product test.
test('real Windows and Android account clients bind and revoke one test lease',{skip:process.env.ACCOUNT_ANDROID_INTEROP!=='1',timeout:180000},async t=>{
 const {AccountClient}=await import('../../../apps/host/src/main/services/remote-assist/account-client.ts')
 const uri=new URL(process.env.ACCOUNT_TEST_DATABASE_URL)
 assert.ok(['localhost','127.0.0.1','[::1]'].includes(uri.hostname),'use an isolated loopback test database')
 const base=new pg.Pool({connectionString:uri.href}),schema='interop_'+randomBytes(8).toString('hex')
 await base.query('CREATE SCHEMA '+schema)
 const db=new pg.Pool({connectionString:uri.href,options:'-c search_path='+schema})
 let code
 const accounts=new AccountService({db,secret:randomBytes(32),registration:'public',sendCode:async(mail,_,v)=>{assert.equal(mail,'interop@example.invalid');code=v}})
 const signal=new SignalServer({port:0,accounts,bindHost:'127.0.0.1'}),port=await signal.start()
 let ws,child
 t.after(async()=>{child?.kill();ws?.close();await signal.stop();await db.end();await base.query('DROP SCHEMA '+schema+' CASCADE');await base.end()})
 const url='ws://127.0.0.1:'+port+'/v1/signal',email='interop@example.invalid',password=randomBytes(32).toString('hex')
 const pair=generateKeyPairSync('ed25519'),publicKey=pair.publicKey.export({type:'spki',format:'der'}).toString('base64')
 const deviceCode=deriveDeviceCodeFromPublicKey(publicKey),proof=s=>sign(null,Buffer.from(s),pair.privateKey).toString('base64')
 let token
 const store={requireAccountEncryption(){/* isolated in-memory test identity */},getAccountSession:()=>token,saveAccountSession:(_,x)=>{token=x},clearAccountSession:()=>{token=null},getOrCreate:async()=>({deviceCode,publicKey,sign:proof})}
 const pc=new AccountClient({getSignalUrl:()=>url,store,displayName:'Windows interop'}),origin=pc.origin()
 await pc.sendCode(origin,'register',email,'')
 assert.match(code,/^\d{6}$/)
 await pc.complete(origin,'register',email,code,password);await pc.login(origin,email,password);await pc.bind(origin)
 let registered=false,asked=null
 ws=new WebSocket(url)
 ws.onmessage=({data})=>{
  const m=JSON.parse(data),timestamp=Date.now()
  if(m.type==='challenge')ws.send(JSON.stringify({v:1,type:'register',from:deviceCode,timestamp,sig:proof(registrationMessage(deviceCode,timestamp,m.payload.challenge)),payload:{publicKey}}))
  if(m.type==='registered')registered=true
  if(m.type==='session-request')asked=m
 }
 const until=async(f,ms=10000)=>{const end=Date.now()+ms;while(Date.now()<end){const v=await f();if(v)return v;await wait(125)}throw Error('interop client timed out')}
 await until(()=>registered)
 const android=resolve(import.meta.dirname,'../../../../doujiao-remote-android')
 const env={...process.env,DOUJIAO_INTEROP_PORT:String(port),DOUJIAO_INTEROP_PASSWORD:password}
 delete env.ACCOUNT_TEST_DATABASE_URL
 const task=':app:testDebugUnitTest --rerun --tests com.doujiao.remote.account.AndroidAccountInteropTest --offline --console=plain'
 child=process.platform==='win32'?spawn('cmd.exe',['/d','/c','gradlew.bat '+task],{cwd:android,env,windowsHide:true}):spawn('./gradlew',task.split(' '),{cwd:android,env})
 let tail=''
 for(const stream of [child.stdout,child.stderr])stream.on('data',b=>{tail=(tail+b).slice(-2800)})
 const done=new Promise((ok,no)=>{child.on('error',no);child.on('exit',rc=>rc===0?ok():no(Error('Android interop failed: '+tail.replaceAll(password,'[redacted]'))))})
 const exchange=async()=>{
  const phone=await until(async()=>(await pc.devices(origin)).find(d=>d.kind==='android'&&d.online),115000)
  const grantId=await pc.createGrant(origin,phone.publicKey,'view')
  await until(()=>asked)
  assert.ok(asked.publicKey===phone.publicKey&&verifyPeerMessage(asked,phone.publicKey,asked.sig))
  const {accountLeaseId,sessionId}=asked.payload
  const current=await pc.checkLease(origin,accountLeaseId,sessionId)
  assert.equal(current.grantId,grantId);assert.equal(current.controllerKey,phone.publicKey);assert.equal(current.targetKey,publicKey);assert.equal(current.permission,'view')
  await pc.revokeGrant(origin,grantId)
 }
 await Promise.all([exchange(),done])
})
