import assert from 'node:assert/strict'
import test from 'node:test'
const pump=await import('../src/renderer/remote-assist/native-frames.js').catch(()=>({}))
const nextTick=()=>new Promise(r=>setImmediate(r))
const profile={width:1280,height:720,fps:30}
test('a returning viewer gets a new sample of a static desktop without changing profile',async()=>{
  const samples=[], pending=[]
  const api={readDxgiFrame:p=>new Promise(done=>pending.push({p,done})),stopDxgi(){}}
  const frame=n=>({width:2,height:2,timestamp:n,pixels:new Uint8Array(16)})
  const waitRead=async()=>{for(let i=0;i<100 && !pending.length;i++)await new Promise(r=>setTimeout(r,1));return pending.shift()}
  const opened=pump.openNativeCapture(api,profile,()=>{},{
    makeFrame:p=>({n:p.timestamp,close(){}}),makeTrack:()=>({stop(){},writable:{getWriter:()=>({
      write:async f=>samples.push(f.n),close:async()=>{},releaseLock(){}})}})})
  ;(await waitRead()).done(frame(1));const cap=await opened
  try {
    const idle=await waitRead(); cap.requestFrame();cap.requestFrame()
    idle.done({width:0,height:0})
    const forced=await waitRead();assert.equal(forced.p.refresh,true);forced.done(frame(2))
    const next=await waitRead();assert.ok(!next.p.refresh);assert.deepEqual(samples,[1,2])
    cap.stop();next.done(null)
  } finally {cap.stop()}
})
test('first-frame failures select the browser fallback; a mid-stream interruption notifies once',async()=>{
  assert.equal(typeof pump.openNativeCapture,'function')
  const interfaces={makeTrack:()=>({stop(){},writable:{getWriter:()=>({write:async()=>{},close:async()=>{},releaseLock(){}})}}),makeFrame:()=>({close(){}})}
  let stops=0,reads=0,lost=0
  const api={stopDxgi:()=>stops++,readDxgiFrame:async()=>null}
  assert.equal(await pump.openNativeCapture(api,profile,()=>lost++,interfaces),null)
  api.readDxgiFrame=async()=>++reads===1?{width:2,height:2,timestamp:1,pixels:new Uint8Array(16)}:null
  let notify
  const notified=new Promise(resolve=>{notify=resolve})
  const c=await pump.openNativeCapture(api,profile,()=>{lost++;notify()},interfaces)
  assert.equal(c.settings().width,2)
  await notified
  assert.equal(lost,1)
  assert.equal(stops,2)
})
test('a slow generator writer prevents a second native frame from entering the pipe',async()=>{
  assert.equal(typeof pump.openNativeCapture,'function')
  let reads=0, release
  const frame={width:2,height:2,timestamp:1,pixels:new Uint8Array(16)}
  const work=pump.openNativeCapture({readDxgiFrame:async()=>++reads===1?frame:null,stopDxgi(){}},profile,()=>{},{
    makeFrame:()=>({close(){}}),makeTrack:()=>({stop(){},writable:{getWriter:()=>({
      write:()=>new Promise(r=>{release=r}),close:async()=>{},releaseLock(){}})}})})
  await nextTick();assert.equal(reads,1);release();await work
})
