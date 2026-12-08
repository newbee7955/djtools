import test from 'node:test'
import assert from 'node:assert/strict'
import { createPublicKey, verify, randomBytes, createCipheriv, createDecipheriv } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import * as identity from '../src/main/services/remote-assist/device-identity-store.ts'
import { validatePluginArguments } from '../src/main/ipc/plugin-policy.ts'
const account = await import('../src/main/services/remote-assist/account-client.ts').catch(e => { if (e.code !== 'ERR_MODULE_NOT_FOUND') throw e; return {} })
const signal = 'wss://first.test:9443/v1/signal?token=ws-private'
function setup() {
  const rows = new Map(), key = randomBytes(32), calls = []
  const safe = { isEncryptionAvailable: () => true, encryptString(s) {
    const iv=randomBytes(16), c=createCipheriv('aes-256-ctr',key,iv); return Buffer.concat([iv,c.update(s),c.final()])
  }, decryptString(b) {
    const c=createDecipheriv('aes-256-ctr',key,b.subarray(0,16)); return Buffer.concat([c.update(b.subarray(16)),c.final()]).toString()
  }}
  const store = new identity.DeviceIdentityStore({safeStorage:safe, kvStore:{get:k=>rows.get(k),set:(k,v)=>rows.set(k,v),has:k=>rows.has(k)}})
  const d = { getSignalUrl:()=>signal, store, displayName:'PC', async fetch(url, options) {
    calls.push({url:String(url),...options})
    const responses = { login:{email:'me@test.dev',token:'account-secret'}, me:{email:'me@test.dev'}, challenge:{challenge:'one-use-test'}, devices:{devices:[]} }
    return Response.json(responses[String(url).split('/').at(-1)] ?? {ok:true})
  }}
  assert.equal(typeof account.AccountClient,'function')
  return {client:new account.AccountClient(d),d,rows,calls,safe,store}
}
test('account API origin derives only from WSS (or loopback WS) and never copies gateway token',()=>{
  assert.equal(typeof account.accountOrigin,'function')
  assert.equal(account.accountOrigin(signal),'https://first.test:9443')
  assert.equal(account.accountOrigin('ws://[::1]:8765/v1/signal'),'http://[::1]:8765')
  for(const url of ['ws://10.1.2.3','http://first.test','https://evil.test','wss://me:secret@host.test','file:///tmp','ws://localhost.evil.test']) assert.throws(()=>account.accountOrigin(url))
})
test('registration and recovery use code endpoints and never retain passwords or verification codes',async()=>{
  const {client,d,calls,rows} = setup(), origin=account.accountOrigin(signal)
  const email='me@test.dev',code='123456',password='My Test Password 99'
  await client.sendCode(origin,'register',email,'invite')
  await client.complete(origin,'register',email,code,password)
  await client.sendCode(origin,'reset',email)
  await client.complete(origin,'reset',email,code,password)
  assert.deepEqual(calls.map(c=>[new URL(c.url).pathname,JSON.parse(c.body)]), [
    ['/v1/account/register/code',{email,invite:'invite'}],['/v1/account/register/complete',{email,code,password}],
    ['/v1/account/reset/code',{email}],['/v1/account/reset/complete',{email,code,password}]])
  for (const c of calls) { assert.equal(c.method,'POST'); assert.equal(c.redirect,'error'); assert.ok(c.signal); assert.doesNotMatch(c.url,/ws-private/) }
  assert.doesNotMatch(JSON.stringify([...rows]),/My Test Password|123456/)
  d.getSignalUrl=()=>'wss://changed.test'
  await assert.rejects(()=>client.login(origin,email,password))
  assert.equal(calls.length,4)
})
test('encrypted persistent bearer is origin-bound, only leaves main in a fixed authorized request and clears on logout / 401',async()=>{
  const {client,d,rows,calls,safe}=setup(), origin=account.accountOrigin(signal)
  assert.equal(await client.login(origin,'me@test.dev','password-test'),'me@test.dev')
  assert.ok(rows.size); assert.doesNotMatch(JSON.stringify([...rows]),/account-secret|password-test|me@test.dev/)
  const restarted = new account.AccountClient(d)
  assert.equal(await restarted.me(origin),'me@test.dev')
  assert.equal(calls.at(-1).headers.Authorization,'Bearer account-secret')
  d.getSignalUrl=()=>'wss://different.test'
  assert.equal(await restarted.me('https://different.test'),null)
  assert.equal(calls.length,2)
  d.getSignalUrl=()=>signal
  d.fetch=async()=>new Response(null,{status:401})
  await assert.rejects(()=>restarted.devices(origin))
  assert.equal(await restarted.me(origin),null)
  safe.isEncryptionAvailable=()=>false
  await assert.rejects(()=>client.login(origin,'me@test.dev','password-test'))
})
test('logout clears local session even when offline and never sends it to another origin',async()=>{
 const {client,d,calls}=setup(), origin=account.accountOrigin(signal)
 await client.login(origin,'me@test.dev','password-test')
 d.fetch=async(url,options)=>{calls.push({url,...options});throw Error('offline')}
 await assert.rejects(()=>client.logout(origin))
 assert.equal(calls.at(-1).url,origin+'/v1/account/logout')
 assert.equal(calls.at(-1).headers.Authorization,'Bearer account-secret')
 assert.equal(await client.me(origin),null)
})
test('bind proves possession of the existing device key for the server-issued challenge',async()=>{
 const {client,calls,store}=setup(), origin=account.accountOrigin(signal)
 const local=await store.getOrCreate()
 await client.login(origin,'me@test.dev','password-test')
 await client.bind(origin)
 const [challenge,bind]=calls.slice(-2)
 assert.equal(challenge.url,origin+'/v1/account/devices/challenge')
 assert.equal(bind.url,origin+'/v1/account/devices/bind')
 const body=JSON.parse(bind.body)
 assert.equal(body.publicKey,local.publicKey)
 assert.equal(body.challenge,'one-use-test')
 assert.equal(body.name,'PC')
 assert.equal(body.kind,'windows')
 assert.equal(verify(null,Buffer.from(JSON.stringify(['doujiao-account-bind-v1',body.challenge,body.deviceCode,'windows'])),createPublicKey({key:Buffer.from(local.publicKey,'base64'),format:'der',type:'spki'}),Buffer.from(body.signature,'base64')),true)
})
test('automatic reproof uses an update-only request and a signature distinct from enrollment',async()=>{
 const {client,calls,store}=setup(),origin=account.accountOrigin(signal),local=await store.getOrCreate()
 await client.login(origin,'me@test.dev','password-test')
 client.devices=async()=>[{publicKey:local.publicKey,kind:'windows'}]
 await client.resumeBinding(origin)
 const b=JSON.parse(calls.at(-1).body)
 assert.equal(b.existingOnly,true)
 assert.ok(verify(null,Buffer.from(JSON.stringify(['doujiao-account-reprove-v1',b.challenge,b.deviceCode,b.kind])),createPublicKey({key:Buffer.from(local.publicKey,'base64'),format:'der',type:'spki'}),Buffer.from(b.signature,'base64')))
})
test('plugin capability can only open the host account window with zero arguments',async()=>{
 const channel='plugin:remote-assist:open-account'
 assert.doesNotThrow(()=>validatePluginArguments(channel,[]))
 assert.throws(()=>validatePluginArguments(channel,['https://other.test']))
 const get = name=>readFile(new URL(name,import.meta.url),'utf8')
 const plugin=await get('../src/preload/plugin.ts')
 assert.match(plugin,/openAccountWindow:/)
 assert.doesNotMatch(plugin,/remote-account:action/)
 const win=await get('../src/main/container/remote-account-window.ts')
 assert.match(win,/senderFrame !== win.webContents.mainFrame/)
 assert.match(win,/sandbox: true/)
 assert.match(win,/requestRemoteConsent/)
})
test('human challenge only opens the current HTTPS origin and fixed purpose, vouchers are explicit and limited to login or verification code requests',async()=>{
 const {client,d,calls}=setup(), origin=account.accountOrigin(signal)
 assert.equal(typeof client.humanUrl,'function')
 assert.equal(client.humanUrl(origin,'register'),origin+'/v1/account/human?purpose=register')
 assert.throws(()=>client.humanUrl(origin,'https://other.test'))
 assert.throws(()=>client.humanUrl('https://other.test','login'))
 const previous=d.fetch;d.fetch=async()=>Response.json({error:'HUMAN_REQUIRED',url:'https://never.test'},{status:428})
 await assert.rejects(()=>client.login(origin,'me@test.dev','password'),e=>e.code==='HUMAN_REQUIRED' && e.purpose==='login')
 await assert.rejects(()=>client.sendCode(origin,'reset','me@test.dev'),e=>e.code==='HUMAN_REQUIRED' && e.purpose==='reset')
 d.fetch=previous
 await assert.rejects(()=>client.login(origin,'me@test.dev','password','bogus-voucher'))
 const humanProof='a'.repeat(24)
 await client.login(origin,'me@test.dev','password',humanProof)
 await client.sendCode(origin,'register','me@test.dev','invite',humanProof)
 assert.equal(JSON.parse(calls.at(-1).body).humanProof,humanProof)
 assert.equal(JSON.parse(calls.at(-2).body).humanProof,humanProof)
 d.getSignalUrl=()=>'ws://127.0.0.1'
 assert.throws(()=>client.humanUrl('http://127.0.0.1','login'))
})
test('unbind uses the exact selected public key and expired authenticated sessions report a distinct result',async()=>{
 const {client,d,calls}=setup(),origin=account.accountOrigin(signal)
 await client.login(origin,'me@test.dev','password')
 const key=(await d.store.getOrCreate()).publicKey
 await client.unbind(origin,key)
 assert.equal(calls.at(-1).url,origin+'/v1/account/devices/unbind')
 assert.deepEqual(JSON.parse(calls.at(-1).body),{publicKey:key})
 d.fetch=async()=>new Response(null,{status:401})
 await assert.rejects(()=>client.devices(origin),e=>e.code==='SESSION_EXPIRED')
 assert.equal(await client.me(origin),null)
})
test('new passwords need fifteen Unicode characters while existing shorter passwords may still login',async()=>{
 const {client,calls}=setup(),origin=account.accountOrigin(signal)
 await assert.rejects(()=>client.complete(origin,'register','me@test.dev','123456','short'),/15/)
 assert.equal(calls.length,0)
 await client.login(origin,'me@test.dev','legacy')
 await client.complete(origin,'reset','me@test.dev','123456','长'.repeat(15))
 assert.equal(calls.length,2)
})
import { remoteAccountHtml } from '../src/main/container/remote-account-html.ts'
test('local pause remains available when sign-in or the account service is unavailable',()=>{
 assert.ok(remoteAccountHtml.indexOf('id="pause"')<remoteAccountHtml.indexOf('id="guest"'))
})
test('account window only enables OS capture exclusion while this desktop is actively being controlled via remote assist',async()=>{
 const contract=await import('../src/main/services/remote-assist/remote-assist-contract.ts')
 assert.equal(typeof contract.shouldProtectAccountWindow,'function')
 for(const phase of ['idle','requesting','awaiting-consent']){
  assert.equal(contract.shouldProtectAccountWindow({role:'controlled',phase}),false,`controlled/${phase} should stay visible`)
  assert.equal(contract.shouldProtectAccountWindow({role:'controller',phase}),false,`controller/${phase} should stay visible`)
 }
 for(const phase of ['connecting','connected','disconnecting']){
  assert.equal(contract.shouldProtectAccountWindow({role:'controller',phase}),false,`controller/${phase} is not sharing local screen`)
  assert.equal(contract.shouldProtectAccountWindow({role:'controlled',phase}),true,`controlled/${phase} must exclude account window from capture`)
 }
 const win=await readFile(new URL('../src/main/container/remote-account-window.ts',import.meta.url),'utf8')
 assert.doesNotMatch(win,/win\.setContentProtection\(\s*true\s*\)/)
 assert.match(win,/shouldProtectAccountWindow/)
 assert.match(win,/service\.onEvent\(/)
})
test('account window boot state is only clearable by the running preload',()=>{
 // Static boot indicator: visible until the preload ready handler hides it,
 // so a dead preload can never present a silently dead window.
 assert.match(remoteAccountHtml, /id="bootmsg"/)
 assert.ok(remoteAccountHtml.indexOf('id="bootmsg"')<remoteAccountHtml.indexOf('id="guest"'))
})
test('account window escalates a never-loading preload instead of staying dead',async()=>{
 const w=await readFile(new URL('../src/main/container/remote-account-window.ts',import.meta.url),'utf8')
 assert.match(w,/remote-account:loaded/)
 assert.match(w,/preload-error/)
 assert.match(w,/账号窗口初始化失败/)
})
test('account window preload path does not depend on chunk depth',async()=>{
 const w=await readFile(new URL('../src/main/container/remote-account-window.ts',import.meta.url),'utf8')
 assert.match(w,/getAppPath\(\).*out\/preload\/remoteAccount\.cjs/)
 assert.doesNotMatch(w,/preload:join\(__dirname/)
})
