// Build @doujiao/host first. PLAYWRIGHT_MODULE and CHROMIUM_PATH can select local installations.
// Runs both shipped session pages, an isolated signal bridge, and a synthetic color source.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const out = path.resolve(__dirname,'../apps/host/out/renderer')
const count = Number(process.env.REMOTE_SAMPLES || 40)
if (!Number.isInteger(count) || count < 1 || count > 1000) throw Error('REMOTE_SAMPLES must be between 1 and 1000')

function installBridge() {
  const controller = new URL(location.href).searchParams.get('role') === 'controller'
  const comm = new BroadcastChannel('synthetic-signal')
  const signals = []
  let handler, red = false, paint, ticker, fps = 60
  const noop = () => {}
  const unsubscribe = () => noop
  const loopCandidate = line => {
    const f = line.replace(/^a=/,'').split(' ')
    return ['127.0.0.1','::1'].includes(f[4]) && f[2]?.toLowerCase()==='udp' && f[7]==='host'
  }
  comm.onmessage = event => handler ? handler(event.data) : signals.push(event.data)
  const prepare = () => {
    window.benchmarkStart = performance.now()
    return {isController:controller,permission:'control',iceMode:'direct-only',iceServers:[],
      preferredFps:60,displayId:controller ? undefined:'51',canSendFiles:false,clipboardEnabled:false,peerDeviceCode:'合成设备'}
  }
  const Pc = window.RTCPeerConnection
  window.RTCPeerConnection = class extends Pc {
    constructor(config) {
      if (config.iceServers.length) throw Error('Unexpected ICE server')
      super({...config,iceCandidatePoolSize:0})
      window.measurementPeer = this
    }
  }
  Object.defineProperty(navigator.mediaDevices,'getDisplayMedia',{value:async()=>{
    if (controller) throw Error('Unexpected capture')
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
    sendInput:e=>{if(!controller && e.type==='pointer-button' && e.pressed) {red=!red;paint()}},
    disconnect:reason=>{window.benchmarkError=reason},
    transfer:{notifyReady:noop,notifyClosed:noop,markInteraction:noop,reportBackpressure:noop,onOutgoingChunk:unsubscribe,
      sendIncomingChunk:noop,onState:unsubscribe,onError:unsubscribe,onChat:unsubscribe,onPickResult:unsubscribe,onClipboardApplied:unsubscribe}
  }
}

async function selectedLoopback() {
  const stats=await window.measurementPeer.getStats()
  const transport=[...stats.values()].find(x=>x.type==='transport' && x.selectedCandidatePairId)
  const pair=transport && stats.get(transport.selectedCandidatePairId)
  if (!pair || ![pair.localCandidateId,pair.remoteCandidateId].every(id=>{
    const x=stats.get(id)
    return x && ['127.0.0.1','::1'].includes(x.address || x.ip) && x.protocol==='udp'
  })) throw Error('Selected route is not verified loopback UDP')
  const video=[...stats.values()].find(x=>x.type==='inbound-rtp' && x.kind==='video')
  return video && {codec:stats.get(video.codecId)?.mimeType,width:video.frameWidth,height:video.frameHeight,
    measuredFps:video.framesPerSecond,decoded:video.framesDecoded,dropped:video.framesDropped}
}

async function measure() {
  await fs.access(path.join(out,'remote-assist/index.html'))
  const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH || undefined,args:[
    '--force-webrtc-ip-handling-policy=default','--allow-loopback-in-peer-connection','--webrtc-local-ips-allowed-urls=*',
    '--disable-features=WebRtcHideLocalIpsWithMdns,MediaRouter,DialMediaRouteProvider','--use-fake-device-for-media-stream',
    '--disable-background-networking','--disable-component-update','--disable-sync','--dns-prefetch-disable',
    '--host-resolver-rules=MAP * ~NOTFOUND','--proxy-server=http://127.0.0.1:9','--mute-audio','--disable-gpu',
    '--disable-accelerated-video-encode','--disable-accelerated-video-decode','--disable-renderer-backgrounding',
    '--disable-background-timer-throttling','--disable-backgrounding-occluded-windows','--autoplay-policy=no-user-gesture-required']})
  try {
    const context=await browser.newContext({permissions:['camera'],viewport:{width:1600,height:900}})
    await context.addInitScript(installBridge)
    await context.route('**/*',async route=>{
      const u=new URL(route.request().url())
      if (u.origin!=='http://127.0.0.1') return route.abort()
      if (u.pathname!=='/remote-assist/index.html' && !/^\/assets\/[\w.-]+\.js$/.test(u.pathname)) return route.abort()
      return route.fulfill({path:path.join(out,u.pathname.slice(1)),contentType:u.pathname.endsWith('.js')?'application/javascript':'text/html'})
    })
    const host=await context.newPage(), control=await context.newPage()
    for (const p of [host,control]) {
      p.on('pageerror',e=>process.stderr.write(e.message+'\n'))
      if (process.env.REMOTE_MEASURE_DEBUG) p.on('console',m=>process.stderr.write(m.type()+' '+m.text()+'\n'))
    }
    const url='http://127.0.0.1/remote-assist/index.html?role='
    await host.goto(url+'controlled')
    await host.waitForFunction(()=>!!window.syntheticTrack)
    await control.goto(url+'controller')
    const video=control.locator('#remoteVideo')
    await control.waitForFunction(()=>document.getElementById('remoteVideo').videoWidth>0 || window.benchmarkError)
    const error=await control.evaluate(()=>window.benchmarkError)
    if(error)throw Error(error)
    await control.evaluate(selectedLoopback)
    await control.selectOption('#qualitySelect','720p')
    await control.selectOption('#fpsSelect','30')
    await control.waitForFunction(()=>document.querySelector('#qualityStatus').textContent==='1280×720' &&
      document.querySelector('#remoteVideo').videoWidth>0 && document.querySelector('#remoteVideo').videoWidth<=1280 &&
      document.querySelector('#remoteVideo').videoHeight>0 && document.querySelector('#remoteVideo').videoHeight<=720 &&
      /^\d+ fps$/.test(document.querySelector('#fpsStatus').textContent) && document.querySelector('#displayBadge').textContent.includes('51'),null,{timeout:9000}).catch(async () => {
      const snapshot = await control.evaluate(() => ({
        width:document.getElementById('remoteVideo').videoWidth,height:document.getElementById('remoteVideo').videoHeight,
        quality:document.getElementById('qualityStatus').textContent,fps:document.getElementById('fpsStatus').textContent,
        display:document.getElementById('displayBadge').textContent,stats:document.getElementById('statsBar').textContent
      }))
      const source=await host.evaluate(()=>{const {width,height,frameRate}=window.syntheticTrack.getSettings();return {width,height,frameRate}})
      throw Error('Profile acknowledgement or presentation failed: '+JSON.stringify({snapshot,source}))
    })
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
    const source=await host.evaluate(()=>{const {width,height,frameRate}=window.syntheticTrack.getSettings();return {width,height,frameRate}})
    if(source.width!==1280 || source.height!==720 || source.frameRate!==30) throw Error('Synthetic source failed to switch')
    const media=await control.evaluate(selectedLoopback)
    const download=control.waitForEvent('download')
    await control.click('#exportDiagnostics')
    const report=JSON.parse(await fs.readFile(await (await download).path(),'utf8'))
    if(!Number.isFinite(report.firstFrameMs) || report.capturePath!=='browser')throw Error('Incomplete production diagnostics')
    const sorted=[...samples].sort((a,b)=>a-b)
    const percentile=p=>Number(sorted[Math.ceil(sorted.length*p)-1].toFixed(1))
    console.log(JSON.stringify({os:os.platform()+' '+os.release(),chromium:browser.version(),render:'shipped renderer',
      route:'verified loopback UDP',source:'synthetic color canvas',encoder:'software',target:'1280x720@30',
      captureSettings:source,samples:count,firstFrameMs:report.firstFrameMs,p50Ms:percentile(.5),p95Ms:percentile(.95),p99Ms:percentile(.99),...media},null,2))
  } finally {await browser.close()}
}
measure().catch(e=>{console.error(e.message);process.exitCode=1})
