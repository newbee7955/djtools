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
