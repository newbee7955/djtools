import assert from 'node:assert/strict'
import test from 'node:test'
const pump=await import('../src/renderer/remote-assist/native-frames.js').catch(()=>({}))
const nextTick=()=>new Promise(r=>setImmediate(r))
const profile={width:1280,height:720,fps:30}
test('first-frame failures select the browser fallback; a mid-stream interruption notifies once',async()=>{
  assert.equal(typeof pump.openNativeCapture,'function')
  const interfaces={makeTrack:()=>({stop(){},writable:{getWriter:()=>({write:async()=>{},close:async()=>{},releaseLock(){}})}}),makeFrame:()=>({close(){}})}
  let stops=0,reads=0,lost=0
  const api={stopDxgi:()=>stops++,readDxgiFrame:async()=>null}
  assert.equal(await pump.openNativeCapture(api,profile,()=>lost++,interfaces),null)
  api.readDxgiFrame=async()=>++reads===1?{width:2,height:2,timestamp:1,pixels:new Uint8Array(16)}:null
  const c=await pump.openNativeCapture(api,profile,()=>lost++,interfaces)
  assert.equal(c.settings().width,2)
  await nextTick()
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
