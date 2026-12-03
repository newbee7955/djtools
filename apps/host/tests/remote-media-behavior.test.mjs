import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { parseInputEvent } from '../src/main/services/remote-assist/remote-assist-contract.ts'
import { InputSeqDedupe } from '../src/main/services/remote-assist/input-seq-dedupe.ts'

const media = await import('../src/renderer/remote-assist/media.js').catch(() => ({}))

test('the build loads a static session document and obtains config through scoped IPC', async () => {
  const main = await readFile(new URL('../src/main/container/remote-assist-session-window.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(main, /__RA_SESSION__|writeFileSync|session-runtime\.js\?raw/)
  assert.match(main, /remote-assist\/index\.html/)
})

test('clicks retain their own location and stale motion never rewinds a newer click', () => {
  const click = {sessionId:'s',seq:8,type:'pointer-button',x:0.13,y:0.95,button:'left',pressed:true}
  assert.deepEqual(parseInputEvent(click), click)
  assert.throws(() => parseInputEvent({...click,x:1.1}))
  const tracker = new InputSeqDedupe()
  assert.equal(tracker.isDuplicate('pointer-move', 6), false)
  assert.equal(tracker.isDuplicate('pointer-button', 8), false)
  assert.equal(tracker.isDuplicate('pointer-move', 7), true)
  assert.equal(tracker.isDuplicate('pointer-button', 8), true)
  assert.equal(tracker.isDuplicate('pointer-move', 12), false)
  assert.equal(tracker.isDuplicate('pointer-button', 9), false)
  tracker.reset()
  assert.equal(tracker.isDuplicate('pointer-move', 1), false)
})

test('two control endpoints switch to 720p/30, report measured values and replay on reconnect', async () => {
  assert.equal(typeof media.createProfileControl, 'function')
  const changes = [], reports = [], commands = []
  const controller = media.createProfileControl({ onReport:m=>reports.push(m) })
  const host = media.createProfileControl({apply: async (profile,fps) => {
    changes.push([profile, fps])
    return {width:1152,height:648,fps:28,codec:'H264',capturePath:'browser'}
  }})
  const sendTo = endpoint => ({readyState:'open',send: value => {commands.push(JSON.parse(value));endpoint.receive(JSON.parse(value))}})
  host.bind(sendTo(controller))
  controller.bind(sendTo(host))
  controller.request('720p',30)
  await new Promise(resolve=>setImmediate(resolve))
  const result = reports.at(-1)
  assert.deepEqual(changes.at(-1), ['720p',30])
  assert.equal(result.status,'applied')
  assert.deepEqual([result.width,result.height,result.fps,result.codec],[1152,648,28,'H264'])
  controller.bind(sendTo(host))
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(changes.at(-1), ['720p',30])
  assert.ok(commands.filter(m=>m.action==='set-profile').length >= 3)
  controller.close(); host.close()
})

test('expired profile request is not acknowledged as a successful change', async () => {
  assert.equal(typeof media.createProfileControl, 'function')
  const results = []
  const peer = media.createProfileControl({timeoutMs:10,onReport:r=>results.push(r)})
  peer.bind({readyState:'open',send() {}})
  peer.request('720p',30)
  await new Promise(resolve=>setTimeout(resolve,25))
  assert.equal(results.at(-1).status,'timeout')
  peer.close()
})

test('recent video counters use differences and reset across a changed RTP stream', () => {
  assert.equal(typeof media.recentVideoStats, 'function')
  const previous = {id:'stream',timestamp:1000,framesDecoded:100,totalProcessingDelay:2,framesDropped:7}
  const current = {id:'stream',timestamp:2000,framesDecoded:125,totalProcessingDelay:2.25,framesDropped:9}
  assert.deepEqual(media.recentVideoStats(current, previous), {fps:25,delayMs:10,dropped:2})
  assert.deepEqual(media.recentVideoStats({...current,id:'other'}, previous), {})
})

test('peer capture and encoding reports cannot overwrite receiver measurements or the local first frame', () => {
  assert.equal(typeof media.senderMeasurements,'function')
  const local = {decodedWidth:960,decodedHeight:540,decodedFps:59,width:960,height:540,firstFrameMs:130}
  const capture = media.senderMeasurements({width:1920,height:1080,capturePath:'browser',firstFrameMs:3},true)
  const encoded = media.senderMeasurements({width:1280,height:720,encodedFps:60,decodedWidth:42,firstFrameMs:7})
  assert.deepEqual({...local,...capture,...encoded},{...local,captureWidth:1920,captureHeight:1080,capturePath:'browser',encodedWidth:1280,encodedHeight:720,encodedFps:60})
  assert.deepEqual(media.redactDiagnostics({...local,...capture,...encoded}),{...local,...capture,...encoded})
})

test('1080p prioritizes the selected desktop resolution; lower profiles keep their motion preference', () => {
  assert.equal(media.QUALITY_PROFILES['1080p'].degradationPreference,'maintain-resolution')
  for (const id of ['native','720p','540p'])
    assert.equal(media.QUALITY_PROFILES[id].degradationPreference ?? 'maintain-framerate','maintain-framerate')
})

test('redacted diagnostics admit known statistics and exclude all identities, paths and ICE secrets', () => {
  assert.equal(typeof media.redactDiagnostics,'function')
  const r=media.redactDiagnostics({firstFrameMs:31,capturePath:'dxgi',connectionMode:'relay',width:1280,
    address:'127.0.0.9',deviceCode:'123456789',sdp:'secret',iceServers:['turn:secret'],
    codec:'secret-user@example.org',encoderImplementation:'C:/private/secret',rttMs:NaN})
  assert.equal(r.firstFrameMs,31);assert.equal(r.capturePath,'dxgi');assert.equal(r.connectionMode,'relay')
  assert.doesNotMatch(JSON.stringify(r),/secret|123456789|127\.0|private/)
})


test('wait for Chromium to publish its new track dimensions after applyConstraints resolves',async()=>{
  assert.equal(typeof media.readAppliedSettings,'function')
  let calls=0
  const track={getSettings:()=>++calls<3 ? {width:1920,height:1080,frameRate:60} : {width:1280,height:720,frameRate:30}}
  const result=await media.readAppliedSettings(track,media.QUALITY_PROFILES['720p'],30,300)
  assert.deepEqual(result,{width:1280,height:720,frameRate:30})
  const stuck={getSettings:()=>({width:1920,height:1080,frameRate:60})}
  await assert.rejects(media.readAppliedSettings(stuck,media.QUALITY_PROFILES['720p'],30,5),/settle/)
})
