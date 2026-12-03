// Build @doujiao/host first. PLAYWRIGHT_MODULE and CHROMIUM_PATH can select local installations.
// Runs both shipped session pages with synthetic capture/input. Default: 720p@30, direct UDP, no file.
// REMOTE_QUALITY=720p|1080p, REMOTE_FPS=30|60, REMOTE_FILE_MIB=0..64 (repeat a checksum-verified file).
// REMOTE_ROUTE=relay requires a local TURN UDP listener at 127.0.0.1:REMOTE_TURN_PORT and
// REMOTE_TURN_USERNAME / REMOTE_TURN_PASSWORD. Both selected candidates must be verified loopback relays.
// REMOTE_RENDERER_DIR may point to an existing build's apps/host/out/renderer directory.
// REMOTE_STRICT_PROFILE=1 gates results on actual dimensions, frame counts and pixel changes.
// REMOTE_RUNTIME=electron selects the shipped engine. REMOTE_PLAYOUT_MODE=adaptive|low-delay controls its playout buffer.
// REMOTE_NATIVE_VIEWPORT=1 additionally requires a native-sized fitted video. REMOTE_FULLSCREEN=1 uses the product fullscreen button.
const playwright = require(process.env.PLAYWRIGHT_MODULE || 'playwright')
const strictProfile = process.env.REMOTE_STRICT_PROFILE === '1'
const electronRuntime = process.env.REMOTE_RUNTIME === 'electron'
const playoutMode = process.env.REMOTE_PLAYOUT_MODE || 'adaptive'
if (!['adaptive','low-delay'].includes(playoutMode)) throw Error('REMOTE_PLAYOUT_MODE must be adaptive or low-delay')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const out = path.resolve(process.env.REMOTE_RENDERER_DIR || path.join(__dirname,'../apps/host/out/renderer'))
const count = Number(process.env.REMOTE_SAMPLES || 40)
if (!Number.isInteger(count) || count < 1 || count > 1000) throw Error('REMOTE_SAMPLES must be between 1 and 1000')

const quality = process.env.REMOTE_QUALITY || '720p'
const frameRate = Number(process.env.REMOTE_FPS || 30)
const fileMiB = Number(process.env.REMOTE_FILE_MIB || 0)
const routeMode = process.env.REMOTE_ROUTE || 'direct'
if (!['720p', '1080p'].includes(quality) || ![30, 60].includes(frameRate))
  throw Error('Unsupported video profile')
if (!Number.isInteger(fileMiB) || fileMiB < 0 || fileMiB > 64)
  throw Error('REMOTE_FILE_MIB must be between 0 and 64')
if (!['direct', 'relay'].includes(routeMode)) throw Error('REMOTE_ROUTE must be direct or relay')
const width = quality === '720p' ? 1280 : 1920,
  height = quality === '720p' ? 720 : 1080
const iceServers = []
if (routeMode === 'relay') {
  const port = Number(process.env.REMOTE_TURN_PORT),
    username = process.env.REMOTE_TURN_USERNAME,
    credential = process.env.REMOTE_TURN_PASSWORD
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !username || !credential)
    throw Error('Configure a loopback TURN port and credentials')
  iceServers.push({ urls: 'turn:127.0.0.1:' + port + '?transport=udp', username, credential })
}

function installBridge(options) {
  if (location.origin !== 'http://127.0.0.1') return
  const controller = new URL(location.href).searchParams.get('role') === 'controller'
  const comm = new BroadcastChannel('synthetic-signal')
  const signals = []
  let handler, red = false, paint, ticker, fps = 60
  const noop = () => {}
  const unsubscribe = () => noop
  const loopCandidate = line => {
    const f = line.replace(/^a=/,'').split(' ')
    return ['127.0.0.1','::1'].includes(f[4]) && f[2]?.toLowerCase()==='udp' && f[7]===(options.relay?'relay':'host')
  }
  comm.onmessage = event => handler ? handler(event.data) : signals.push(event.data)
  const prepare = () => {
    window.benchmarkStart = performance.now()
    return {isController:controller,permission:'control',iceMode:options.relay?'relay-only':'direct-only',iceServers:options.iceServers,
      preferredFps:60,playoutMode:options.playoutMode,displayId:controller ? undefined:'51',canSendFiles:options.files,clipboardEnabled:false,peerDeviceCode:'合成设备'}
  }
  const Pc = window.RTCPeerConnection
  window.RTCPeerConnection = class extends Pc {
    constructor(config) {
      const urls=(config.iceServers || []).flatMap(s=>s.urls || [])
      if (options.relay ? config.iceTransportPolicy !== 'relay' || urls.length!==1 || urls[0]!==options.iceServers[0].urls : urls.length) {
        throw Error('Production ICE configuration did not select the requested loopback route')
      }
      super({...config,iceCandidatePoolSize:0})
      window.measurementPeer = this
    }
  }
  Object.defineProperty(navigator.mediaDevices,'getDisplayMedia',{value:async()=>{
    if (controller) throw Error('Unexpected capture')
    if (options.strictProfile) {
      const track=window.makeMeasurementTrack(()=>red)
      window.syntheticTrack=track
      paint=()=>{}
      return new MediaStream([track])
    }
    const canvas = document.createElement('canvas')
    canvas.width=1920;canvas.height=1080
    const g=canvas.getContext('2d')
    let index=0
    paint=()=>{
      g.fillStyle=red?'#ee1010':'#1010ee';g.fillRect(0,0,canvas.width,canvas.height)
      g.fillStyle='white';g.fillRect(index++%canvas.width,0,3,3)
    }
    paint()
    const stream=canvas.captureStream(60)
    const track=stream.getVideoTracks()[0]
    const originalApply=track.applyConstraints.bind(track)
    const setTick=()=>{clearInterval(ticker);ticker=setInterval(paint,1000/fps)}
    setTick()
    track.applyConstraints=async c=>{
      canvas.width=c.width?.max || 1920; canvas.height=c.height?.max || 1080
      fps=c.frameRate?.max || fps
      setTick();paint()
      await originalApply({frameRate:{max:fps}})
    }
    window.syntheticTrack=track
    return stream
  }})
  let outgoing, buffered=0
  const notice=(event,value)=>{if(options.files)void window.benchmarkFileEvent(event,value)}
  window.benchmarkSendFileFrame=encoded=>{
    if (!outgoing) throw Error('File SCTP channel is not wired')
    outgoing(Uint8Array.from(atob(encoded),x=>x.charCodeAt(0)))
  }
  const incoming=bytes=>{
    if (!options.files) return
    let binary=''
    for (let i=0; i<bytes.length; i+=16384) binary+=String.fromCharCode(...bytes.subarray(i,i+16384))
    notice('frame',btoa(binary))
  }
  window.remoteAssistSession={
    getSessionInfo:async()=>prepare(),armDisplayCapture:async()=>!controller,
    sendSignal:sig=>{
      if (sig.candidate && !loopCandidate(sig.candidate.candidate)) return
      if (sig.sdp) sig={...sig,sdp:{...sig.sdp,sdp:sig.sdp.sdp.split('\r\n').filter(l=>
        !l.startsWith('a=remote-candidates:') && (!l.startsWith('a=candidate:') || loopCandidate(l))
      ).map(l=>l.startsWith('c=IN IP')?'c=IN IP4 0.0.0.0':l).join('\r\n')}}
      comm.postMessage(sig)
    },
    onSignal:f=>{handler=f;signals.splice(0).forEach(s=>f(s))},
    setConnected:noop,setPreferredFps:noop,reportStats:noop,setRemoteCursorHidden:noop,releaseInput:noop,
    sendInput:e=>{if(!controller && e.type==='pointer-button' && e.pressed) {
      red=!red
      if (options.strictProfile) window.measurementInputs.push({received:performance.timeOrigin+performance.now()})
      paint()
    }},
    disconnect:reason=>{window.benchmarkError=reason},
    transfer:{notifyReady:mtu=>notice('ready',mtu),notifyClosed:()=>notice('closed'),markInteraction:()=>notice('input'),
      reportBackpressure:amount=>{if(amount!==buffered){buffered=amount;notice('buffer',amount)}},
      onOutgoingChunk:f=>{outgoing=f;return ()=>{if(outgoing===f)outgoing=null}},
      sendIncomingChunk:incoming,onState:unsubscribe,onError:unsubscribe,onChat:unsubscribe,onPickResult:unsubscribe,onClipboardApplied:unsubscribe}
  }
}

async function selectedLoopback(expectedType) {
  const stats=await window.measurementPeer.getStats()
  const transport=[...stats.values()].find(x=>x.type==='transport' && x.selectedCandidatePairId)
  const pair=transport && stats.get(transport.selectedCandidatePairId)
  if (!pair || ![pair.localCandidateId,pair.remoteCandidateId].every(id=>{
    const x=stats.get(id)
    return x && ['127.0.0.1','::1'].includes(x.address || x.ip) && x.protocol==='udp' && x.candidateType===expectedType
  })) throw Error('Selected candidate pair is not verified loopback UDP '+expectedType)
  const video=[...stats.values()].find(x=>x.type==='inbound-rtp' && x.kind==='video')
  return video && {localCandidateType:stats.get(pair.localCandidateId).candidateType, remoteCandidateType:stats.get(pair.remoteCandidateId).candidateType,
    localRelayProtocol:stats.get(pair.localCandidateId).relayProtocol, candidateRttMs:Math.round((pair.currentRoundTripTime || 0)*1000),codec:stats.get(video.codecId)?.mimeType,width:video.frameWidth,height:video.frameHeight,
    measuredFps:video.framesPerSecond,decoded:video.framesDecoded,dropped:video.framesDropped}
}

async function measure() {
  await fs.access(path.join(out,'remote-assist/index.html'))
  const requireNativeSize = process.env.REMOTE_NATIVE_VIEWPORT === '1'
  const viewport = requireNativeSize
    ? {width:1920, height:1200}
    : {width:1600, height:900}
  const {playoutLaunchArgs}=require('../apps/host/src/main/services/remote-assist/playout-mode.ts')
  const flags=playoutLaunchArgs([
    '--force-webrtc-ip-handling-policy=default','--allow-loopback-in-peer-connection','--webrtc-local-ips-allowed-urls=*',
    '--disable-features=WebRtcHideLocalIpsWithMdns,MediaRouter,DialMediaRouteProvider','--use-fake-device-for-media-stream',
    '--disable-background-networking','--disable-component-update','--disable-sync','--dns-prefetch-disable',
    '--host-resolver-rules=MAP * ~NOTFOUND','--proxy-server=http://127.0.0.1:9','--mute-audio',
    ...(!electronRuntime || process.env.REMOTE_SOFTWARE==='1' ? ['--disable-gpu','--disable-accelerated-video-encode','--disable-accelerated-video-decode'] : []),
    '--disable-renderer-backgrounding','--disable-background-timer-throttling','--disable-backgrounding-occluded-windows','--autoplay-policy=no-user-gesture-required'],playoutMode==='low-delay')
  const browser=electronRuntime ? await require('./measure-remote-electron.cjs')(playwright,flags,viewport) :
    await playwright.chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH || undefined,args:flags})
  let fileLoad
  try {
    const context=await browser.newContext({permissions:['camera'],viewport})
    if (strictProfile) await context.addInitScript(require('./measure-remote-profile.cjs').installClockedSource)
    await context.addInitScript(installBridge,{relay:routeMode==='relay',iceServers,files:fileMiB>0,strictProfile,playoutMode})
    await context.route('**/*',async route=>{
      const u=new URL(route.request().url())
      if (u.origin!=='http://127.0.0.1') return route.abort()
      if (u.pathname!=='/remote-assist/index.html' && !/^\/assets\/[\w.-]+\.js$/.test(u.pathname)) return route.abort()
      return route.fulfill({path:path.join(out,u.pathname.slice(1)),contentType:u.pathname.endsWith('.js')?'application/javascript':'text/html'})
    })
    const host=await context.newPage(), control=await context.newPage()
    if (fileMiB) fileLoad=await require('./measure-remote-file-load.cjs').createFileLoad(control,host,fileMiB)
    for (const p of [host,control]) {
      p.on('pageerror',e=>process.stderr.write(e.message+'\n'))
      if (process.env.REMOTE_MEASURE_DEBUG) p.on('console',m=>process.stderr.write(m.type()+' '+m.text()+'\n'))
    }
    const url='http://127.0.0.1/remote-assist/index.html?role='
    await host.goto(url+'controlled')
    await host.waitForFunction(()=>!!window.syntheticTrack)
    await control.goto(url+'controller')
    const video=control.locator('#remoteVideo')
    await control.waitForFunction(()=>document.getElementById('remoteVideo').videoWidth>0 || window.benchmarkError).catch(async error=>{
      const state=await control.evaluate(()=>{
        const video=document.querySelector('#remoteVideo'),pc=window.measurementPeer
        return {visibility:document.visibilityState,ready:video?.readyState,paused:video?.paused,track:video?.srcObject?.getVideoTracks()[0]?.readyState,connection:pc?.connectionState}
      })
      throw Error('Receiver did not present the first frame: '+JSON.stringify(state),{cause:error})
    })
    const error=await control.evaluate(()=>window.benchmarkError)
    if(error)throw Error(error)
    await control.evaluate(selectedLoopback,routeMode==='relay'?'relay':'host')
    await control.selectOption('#qualitySelect',quality)
    await control.selectOption('#fpsSelect',String(frameRate))
    if (strictProfile) {
      if (requireNativeSize && process.env.REMOTE_FULLSCREEN === '1') {
        await control.locator('#fullscreenBtn').click()
        await control.waitForFunction(()=>document.body.classList.contains('fs-active'))
      }
      if (fileLoad) await fileLoad.start()
      const result=await require('./measure-remote-profile.cjs').measureProfile(host,control,{width,height,fps:frameRate,samples:count})
      const layout=await video.evaluate(el=>{
        const box=el.getBoundingClientRect()
        const scale=Math.min(box.width/el.videoWidth,box.height/el.videoHeight)*devicePixelRatio
        return {viewport:[innerWidth,innerHeight],devicePixelRatio,fit:getComputedStyle(el).objectFit,
          videoPixels:[Math.round(el.videoWidth*scale),Math.round(el.videoHeight*scale)]}
      })
      result.fullCadence=result.qualified
      if (requireNativeSize && (layout.videoPixels[0]<width || layout.videoPixels[1]<height)) {
        result.qualified=false
        result.reason='Video presentation area was smaller than the decoded frame'
      }
      const route=await control.evaluate(selectedLoopback,routeMode==='relay'?'relay':'host')
      const files=fileLoad ? await fileLoad.finish() : {fileMiB:0}
      console.log(JSON.stringify({engine:electronRuntime?'Electron':'Chromium',electron:electronRuntime?require('electron/package.json').version:undefined,
        chromium:browser.version(),playoutMode,route,files,layout,
        source:'clocked synthetic I420 track',target:{width,height,fps:frameRate},samples:count,...result},null,2))
      if (!result.qualified) throw Error(result.reason)
      return
    }
    await control.waitForFunction(({width,height})=>(document.querySelector('#qualityStatus').dataset.profileStatus==='applied' ||
      document.querySelector('#qualityStatus').textContent===width+'×'+height) &&
      document.querySelector('#remoteVideo').videoWidth>0 && document.querySelector('#remoteVideo').videoWidth<=width &&
      document.querySelector('#remoteVideo').videoHeight>0 && document.querySelector('#remoteVideo').videoHeight<=height &&
      /^\d+ fps$/.test(document.querySelector('#fpsStatus').textContent) && document.querySelector('#displayBadge').textContent.includes('51'),{width,height},{timeout:9000}).catch(async () => {
      const snapshot = await control.evaluate(() => ({
        width:document.getElementById('remoteVideo').videoWidth,height:document.getElementById('remoteVideo').videoHeight,
        quality:document.getElementById('qualityStatus').textContent,fps:document.getElementById('fpsStatus').textContent,
        display:document.getElementById('displayBadge').textContent,stats:document.getElementById('statsBar').textContent
      }))
      const source=await host.evaluate(()=>{const {width,height,frameRate}=window.syntheticTrack.getSettings();return {width,height,frameRate}})
      throw Error('Profile acknowledgement or presentation failed: '+JSON.stringify({snapshot,source}))
    })
    // Chromium may ramp resolution below the requested capture profile; record the delivered dimensions separately.
    const fullResolution = await control.waitForFunction(({width,height})=>{
      const v=document.querySelector('#remoteVideo');return v.videoWidth===width && v.videoHeight===height
    },{width,height},{timeout:6000}).then(()=>true,()=>false)
    if (fileLoad) await fileLoad.start()
    const samples=await video.evaluate(async(el,total)=>{
      const canvas=document.createElement('canvas');canvas.width=canvas.height=1
      const ctx=canvas.getContext('2d',{willReadFrequently:true}), values=[]
      const rect=el.getBoundingClientRect()
      const point={button:0,clientX:rect.x+rect.width/2,clientY:rect.y+rect.height/2,bubbles:true}
      for(let i=0;i<total;i++){
        const red=i%2===0,start=performance.now()
        const presented = new Promise((resolve,reject)=>{
          let callback
          const timer=setTimeout(()=>{el.cancelVideoFrameCallback(callback);reject(Error('Color did not change'))},3500)
          function frame(){
            ctx.drawImage(el,Math.floor(el.videoWidth/2),Math.floor(el.videoHeight/2),1,1,0,0,1,1)
            const [r,,b]=ctx.getImageData(0,0,1,1).data
            if(red?r>b+80:b>r+80){clearTimeout(timer);resolve(performance.now()-start)}
            else callback=el.requestVideoFrameCallback(frame)
          }
          callback=el.requestVideoFrameCallback(frame)
        })
        el.dispatchEvent(new MouseEvent('mousedown',point))
        el.dispatchEvent(new MouseEvent('mouseup',point))
        values.push(await presented)
      }
      return values
    },count)
    // Snapshot RTP immediately; completing the last file may take additional time.
    const snapshot=Promise.all([control.evaluate(selectedLoopback,routeMode==='relay'?'relay':'host'),host.evaluate(async()=>{
      const stats=await window.measurementPeer.getStats()
      const s=[...stats.values()].find(x=>x.type==='outbound-rtp' && x.kind==='video')
      return s ? {width:s.frameWidth,height:s.frameHeight,fps:s.framesPerSecond,qualityLimitationReason:s.qualityLimitationReason,
        targetBitrate:s.targetBitrate,encoderImplementation:s.encoderImplementation} : undefined
    })])
    const [[media,outbound],load]=await Promise.all([snapshot,fileLoad ? fileLoad.finish() : {fileMiB:0}])
    const source=await host.evaluate(()=>{const {width,height,frameRate}=window.syntheticTrack.getSettings();return {width,height,frameRate}})
    if(source.width!==width || source.height!==height || source.frameRate!==frameRate) throw Error('Synthetic source failed to switch')
    const download=control.waitForEvent('download')
    await control.click('#exportDiagnostics')
    const report=JSON.parse(await fs.readFile(await (await download).path(),'utf8'))
    if(!Number.isFinite(report.firstFrameMs) || report.capturePath!=='browser')throw Error('Incomplete production diagnostics')
    const sorted=[...samples].sort((a,b)=>a-b)
    const percentile=p=>Number(sorted[Math.ceil(sorted.length*p)-1].toFixed(1))
    console.log(JSON.stringify({os:os.platform()+' '+os.release(),chromium:browser.version(),render:'shipped renderer',
      route:'verified loopback UDP '+(routeMode==='relay'?'TURN':'direct'),source:'synthetic color canvas',encoder:'software',target:width+'x'+height+'@'+frameRate,
      observedFullResolutionBeforeInput:fullResolution,fileLoad:load,firstFrameProfile:'initial 1080p / preferred 60 FPS before profile selection',
      captureSettings:source,outbound,samples:count,firstFrameMs:report.firstFrameMs,p50Ms:percentile(.5),p95Ms:percentile(.95),p99Ms:percentile(.99),...(process.env.REMOTE_RAW_SAMPLES==='1' ? {sampleMs:samples.map(x=>Number(x.toFixed(1)))} : {}),...media},null,2))
  } finally {try {if(fileLoad)await fileLoad.close()} finally {await browser.close()}}
}
measure().catch(e=>{console.error(e.message);process.exitCode=1})
