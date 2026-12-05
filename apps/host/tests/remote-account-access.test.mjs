import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { RemoteAssistService } from '../src/main/services/remote-assist/remote-assist-service.ts'
import { DeviceIdentityStore } from '../src/main/services/remote-assist/device-identity-store.ts'
import { SignalingClient } from '../src/main/services/remote-assist/signaling-client.ts'
import { MockWebSocket, peer, other } from './remote-signaling-fixture.mjs'
const tick=()=>new Promise(r=>setImmediate(r))
async function setup(leaseClock){
 let ws, unlocked=true, display=true, ending=0, stopping=0,check
 const grantId=randomUUID(),leaseId=randomUUID(),sessionId='s_'+randomUUID(),origin='https://signal.test'
 const store=new DeviceIdentityStore({safeStorage:{isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()}})
 const id=await store.getOrCreate()
 const permission='view',targetKey=id.publicKey,controllerKey=peer.publicKey
 const local={grantId,controllerKey,targetKey,permission,displayId:'42'}
 const data={grantId,controllerKey,targetKey,permission,sessionId,expiresAt:Date.now()+29000}
 const account={origin:()=>origin,checkLease:async()=>check?check():data,endLease:async()=>{ending++},
   grants:async()=>[local],createLease:async()=>({leaseId,expiresAt:Date.now()+29000})}
 const signalingClient=new SignalingClient({signalingUrl:'wss://signal.test/v1/signal',createWebSocket:u=>ws=new MockWebSocket(u)})
 const service=new RemoteAssistService({identityStore:store,signalingClient,account,leaseClock,accountDesktop:{unlocked:()=>unlocked,displayAvailable:k=>display&&k==='42'},
   inputHelper:{onUnavailable(){},async start(){},async releaseAll(){},async stop(){stopping++}}})
 service.setAccountIndicator(async()=>true)
 await service.initialize(); await signalingClient.connect()
 const incoming=(signed=peer,payload={})=>ws.simulateServerMessage({v:1,type:'session-request',from:signed.deviceCode,to:id.deviceCode,timestamp:Date.now(),
    payload:{sessionId,nonce:'fake_nonce',timestamp:Date.now(),permission,accountLeaseId:leaseId,...payload}})
 let prompts=0;service.onEvent(e=>{if(e.type==='incoming-request')prompts++})
 return {service,ws,store,origin,id,local,data,account,incoming,sessionId,leaseId,grantId,changedCheck:fn=>{check=fn},lock:()=>{unlocked=false},removeDisplay:()=>{display=false},
  ended:()=>ending,stopped:()=>stopping,prompts:()=>prompts,close:()=>signalingClient.disconnect()}
}
test('a lost trusted acceptance is confirmed again only for the exact live lease, without starting another session',async()=>{
 const h=await setup();h.store.setLocalAccountGrants(h.origin,[h.local])
 let indications=0;h.service.setAccountIndicator(async()=>{indications++;return true})
 const accepts=()=>h.ws.sentMessages.filter(m=>m.type==='session-response'&&m.payload.accepted).length
 try{
   h.incoming();await tick();assert.equal(accepts(),1)
   h.incoming(peer,{nonce:'retry_1'});await tick();assert.equal(accepts(),2)
   for(const payload of [{accountLeaseId:randomUUID()},{permission:'control'}])h.incoming(peer,{nonce:randomUUID(),...payload})
   h.incoming(other,{nonce:randomUUID()});await tick();assert.equal(accepts(),2)
   h.lock();h.incoming(peer,{nonce:'retry_after_lock'});await tick()
   assert.equal(accepts(),2);assert.equal(indications,1)
 }finally{await h.service.disconnect();h.close()}
})
test('a trusted reconnect during teardown can retry, and the old disconnect cannot end the new control session',async()=>{
 const h=await setup(), permission='control'
 h.store.setLocalAccountGrants(h.origin,[{...h.local,permission}])
 const nextId='s_'+randomUUID(), nextLease=randomUUID()
 const nextRequest=()=>h.incoming(peer,{sessionId:nextId,accountLeaseId:nextLease,permission,nonce:randomUUID()})
 let current=h.sessionId
 h.changedCheck(()=>({...h.data,permission,sessionId:current}))
 try {
   h.incoming(peer,{permission});await tick();assert.equal(h.service.getState().phase,'connecting')
   const ended=h.service.disconnect()
   current=nextId
   nextRequest()
   await ended;await tick()
   assert.ok(h.ws.sentMessages.some(m=>m.type==='session-response' && m.payload.reason==='peer-finishing' && m.payload.accountLeaseId===nextLease))
   nextRequest();await tick()
   assert.ok(h.ws.sentMessages.some(m=>m.type==='session-response' && m.payload.accepted && m.payload.accountLeaseId===nextLease))
   h.service.handleIncomingSignal({type:'disconnect',from:peer.deviceCode,verifiedPeerKey:peer.publicKey,payload:{sessionId:h.sessionId}})
   assert.equal(h.service.getState().sessionId,nextId)
   assert.equal(h.service.getState().phase,'connecting')
 }finally{await h.service.disconnect();h.close()}
})
test('account requests never fall back to manual when local grant missing, key mismatched, display removed, or endpoint rejects',async()=>{
 for(const kind of ['missing','other','display','server','upgrade','lock']){
 const h=await setup()
 if(kind!=='missing') h.store.setLocalAccountGrants(h.origin,[h.local])
 if(kind==='display')h.removeDisplay()
 if(kind==='server')h.changedCheck(()=>{throw Error('revoked')})
 if(kind==='lock')h.lock()
 h.incoming(kind==='other'?other:peer,kind==='upgrade'?{permission:'control'}:{})
 await tick()
 assert.equal(h.prompts(),0,kind);assert.equal(h.service.getState().phase,'idle',kind)
 assert.equal(h.ws.sentMessages.some(m=>m.type==='session-response'&&m.payload.accepted),false)
 assert.deepEqual(h.ws.sentMessages.find(m=>m.type==='session-response')?.payload,
   {sessionId:h.sessionId,accepted:false,reason:'trusted-unavailable'},kind)
 h.close()
 }
})
test('a verified exact-key and monitor-specific lease permits only its ceiling; server revocation immediately destroys the grant and stops input',async()=>{
 const h=await setup()
 h.store.setLocalAccountGrants(h.origin,[h.local]); h.incoming();await tick()
 assert.equal(h.service.getState().phase,'connecting'); assert.equal(h.prompts(),0)
 const g=h.service.getSessionGrant(h.sessionId)
 assert.equal(g.permission,'view'); assert.equal(g.approvedDisplayId,'42');assert.equal(g.incoming.clipboard.text,false)
 assert.equal(h.ws.sentMessages.find(m=>m.type==='session-response'&&m.payload.accepted).payload.accountLeaseId,h.leaseId)
 h.ws.deliver({v:1,type:'account-lease-revoked',from:'server',to:h.id.deviceCode,timestamp:Date.now(),payload:{leaseId:randomUUID(),sessionId:h.sessionId}})
 assert.equal(h.service.getState().phase,'connecting')
 h.ws.deliver({v:1,type:'account-lease-revoked',from:'server',to:h.id.deviceCode,timestamp:Date.now(),payload:{leaseId:h.leaseId,sessionId:h.sessionId}})
 await tick(); assert.equal(h.service.getState().phase,'idle');assert.equal(h.stopped(),1);assert.equal(h.service.getSessionGrant(h.sessionId),undefined);h.close()
})
test('lock during pending verification cancels approval and late response cannot revive a session',async()=>{
 const h=await setup(); h.store.setLocalAccountGrants(h.origin,[h.local])
 let resume;h.changedCheck(()=>new Promise(r=>{resume=r}))
 h.incoming();await tick();h.lock();h.service.stopAccountAccess('lock-screen')
 resume(h.data);await tick();assert.equal(h.service.getState().phase,'idle'); assert.equal(h.prompts(),0);h.close()
})
test('independent hard deadline ends actual session while a renew request hangs',async()=>{
 const h=await setup();h.store.setLocalAccountGrants(h.origin,[h.local])
 h.data.expiresAt=Date.now()+120
 h.incoming();await tick();assert.equal(h.service.getState().phase,'connecting')
 h.changedCheck(()=>new Promise(()=>{}))
 await new Promise(r=>setTimeout(r,180));assert.equal(h.service.getState().phase,'idle');assert.equal(h.stopped(),1);h.close()
})
test('controller sends its server-checked lease inside the signed request and requires a matching signed response from the granted full key',async()=>{
 for (const mode of ['ok','other','missing','expired']){
  const h=await setup();const deviceCode=peer.deviceCode.replaceAll(' ','')
  const grant={grantId:h.grantId,controllerKey:h.id.publicKey,targetKey:peer.publicKey,permission:'control'}
  let sid
  Object.assign(h.account,{devices:async()=>[{publicKey:peer.publicKey,kind:'windows',online:true,deviceCode}],
    grants:async()=>[grant],createLease:async(_o,_g,sessionId)=>{sid=sessionId;return {leaseId:h.leaseId,expiresAt:Date.now()+29_000}},
    checkLease:async()=>({...grant,permission:'view',sessionId:sid,expiresAt:Date.now()+(mode==='expired'?-1:29000)})})
  const create=()=>h.service.requestTrustedSession(h.origin,peer.publicKey,'view')
  if(mode==='expired'){await assert.rejects(create());assert.equal(h.service.getState().phase,'idle');h.close();continue}
  await create();const sent=h.ws.sentMessages.find(m=>m.type==='session-request')
  assert.equal(sent.payload.accountLeaseId,h.leaseId);assert.equal(sent.payload.sessionId,sid);assert.ok(sent.sig)
  h.ws.simulateServerMessage({v:1,type:'session-response',from:(mode==='other'?other:peer).deviceCode,timestamp:Date.now(),
    payload:{sessionId:sid,permission:'view',accepted:true,...(mode==='missing'?{}:{accountLeaseId:h.leaseId})}})
  await tick();assert.equal(h.service.getState().phase,mode==='ok'?'connecting':mode==='other'?'requesting':'idle')
  await h.service.disconnect();h.close()
 }
})
test('account session rejects unconfirmed native indication and tears down on first failed five-second renewal or socket loss',async()=>{
 const h=await setup();h.store.setLocalAccountGrants(h.origin,[h.local])
 h.service.setAccountIndicator(async()=>false);h.incoming();await tick()
 assert.equal(h.service.getState().phase,'idle');assert.equal(h.ws.sentMessages.some(m=>m.type==='session-response'&&m.payload.accepted),false)
 h.service.setAccountIndicator(async()=>true);h.incoming();await tick()
 h.changedCheck(()=>{throw Error('revoked')})
 await new Promise(r=>setTimeout(r,5150));assert.equal(h.service.getState().phase,'idle')
 h.changedCheck(null);h.incoming();await tick();h.close();await tick();assert.equal(h.service.getState().phase,'idle')
})
test('remote sessions cannot create trust on the controlled PC or re-use an open native approval after a session started',async()=>{
 const h=await setup()
 h.service.testSetState({phase:'connected',role:'controlled',sessionId:'remote'})
 h.account.ensureOrigin=()=>{}
 h.account.devices=async()=>[{publicKey:peer.publicKey}]
 let calls=0;h.account.createGrant=async()=>{calls++;return h.grantId}
 await assert.rejects(()=>h.service.trustController(h.origin,peer.publicKey,'control','42'))
 assert.equal(calls,0);h.close()
})
test('manual directory connection pins every peer signal to selected public key while typed-code connections retain existing behavior',async()=>{
 const h=await setup()
 const signals=[];h.service.onWebRtcSignal(e=>signals.push(e.type))
 // Exercise the service after websocket authentication. The unit inputs model two
 // authenticated key identities under the same short display code.
 const wire=(key,type,sid,payload={})=>h.service.handleIncomingSignal({v:1,type,from:peer.deviceCode,verifiedPeerKey:key,timestamp:Date.now(),
   payload:{sessionId:sid,...payload}})
 const state=await h.service.requestSession(peer.deviceCode,'view',undefined,undefined,peer.publicKey)
 const sid=state.sessionId
 wire(other.publicKey,'session-response',sid,{accepted:true,permission:'view'})
 assert.equal(h.service.getState().phase,'requesting')
 wire(peer.publicKey,'session-response',sid,{accepted:true,permission:'view'})
 assert.equal(h.service.getState().phase,'connecting')
 for(const t of ['offer','answer','ice-candidate','disconnect'])wire(other.publicKey,t,sid)
 assert.deepEqual(signals,[]);assert.equal(h.service.getState().phase,'connecting')
 wire(peer.publicKey,'offer',sid);assert.deepEqual(signals,['offer']);await h.service.disconnect()
 const legacy=await h.service.requestSession(peer.deviceCode,'view')
 wire(other.publicKey,'session-response',legacy.sessionId,{accepted:true,permission:'view'})
 assert.equal(h.service.getState().phase,'connecting')
 await h.service.disconnect();h.close()
})
test('late lease reply after a wall clock rollback cannot create or revive a session past the monotonic request deadline',async()=>{
 const wall=Date.now();let mono=100,wallNow=wall
 const h=await setup({wall:()=>wallNow,mono:()=>mono});h.store.setLocalAccountGrants(h.origin,[h.local])
 let release;h.changedCheck(()=>new Promise(r=>{release=r}))
 h.incoming();await tick();mono+=30_001;wallNow-=86400000
 release({...h.data,expiresAt:wall+29_000});await tick()
 assert.equal(h.service.getState().phase,'idle')
 assert.equal(h.ws.sentMessages.some(m=>m.type==='session-response'&&m.payload.accepted),false);h.close()
})
test('previous hard expiry wins over a late renewal even if the OS has not delivered its timeout callback',async()=>{
 const wall=Date.now();let mono=100,wallNow=wall
 const h=await setup({wall:()=>wallNow,mono:()=>mono});h.store.setLocalAccountGrants(h.origin,[h.local])
 h.data.expiresAt=wall+500;h.incoming();await tick();assert.equal(h.service.getState().phase,'connecting')
 let finish;h.changedCheck(()=>new Promise(r=>{finish=r}))
 const run=h.service.accountRun,renew=h.service.reviewLease(run)
 mono+=510;wallNow-=500_000;finish({...h.data,expiresAt:wall+28_000})
 await assert.rejects(renew);h.service.setConnected();assert.equal(h.service.getState().phase,'idle');h.close()
})
