// Functions passed to Playwright run in the product renderer and must be self-contained.
function installClockedSource() {
  window.makeMeasurementTrack = (isRed) => {
    window.measurementInputs=[]
    const track = new MediaStreamTrackGenerator({kind: 'video'})
    const writer = track.writable.getWriter()
    let width = 1920, height = 1080, fps = 60, frames = [], tick = 0, due = performance.now()

    // Cache uncompressed I420 test pictures. Only a small marker moves, as on a mostly static desktop.
    // A click changes the centre patch on the next capture tick. It never forces an extra frame.
    function prepare() {
      for (const frame of frames) frame.close()
      frames = []
      const pixels = width * height, chroma = pixels / 4
      for (let color = 0; color < 2; color++) {
        for (let phase = 0; phase < 4; phase++) {
          const data = new Uint8Array(pixels + 2 * chroma).fill(128)
          data.fill(56, 0, pixels)
          for (let y = 0; y < height; y++) {
            const row = y * width
            if ((y % 42) < 3) data.fill(145, row + 64, row + width / 2)
            if (y >= 40 && y < 76) data.fill(190, row + phase * 40, row + phase * 40 + 36)
          }
          for (let y = height / 2 - 32; y < height / 2 + 32; y++)
            data.fill(color ? 81 : 41, y * width + width / 2 - 32, y * width + width / 2 + 32)
          for (let y = height / 4 - 16; y < height / 4 + 16; y++) {
            const offset = pixels + y * (width / 2) + width / 4 - 16
            data.fill(color ? 90 : 240, offset, offset + 32)
            data.fill(color ? 240 : 110, offset + chroma, offset + chroma + 32)
          }
          frames.push(new VideoFrame(data, {format:'I420', codedWidth:width, codedHeight:height, timestamp:0}))
        }
      }
    }
    prepare()
    async function emit() {
      if (track.readyState === 'ended') { for (const f of frames) f.close(); return }
      const at=performance.now()
      const input=window.measurementInputs.at(-1)
      if (input && input.captured===undefined) input.captured=performance.timeOrigin+at
      const frame = new VideoFrame(frames[(isRed() ? 4 : 0) + tick++ % 4], {timestamp:Math.round(at*1000)})
      try { await writer.write(frame) } finally { frame.close() }
      due += 1000 / fps
      if (due < performance.now() - 1000 / fps) due = performance.now()
      setTimeout(emit, Math.max(0, due - performance.now()))
    }
    track.applyConstraints = async (c) => {
      const w = c.width?.max || 1920, h = c.height?.max || 1080
      fps = c.frameRate?.max || fps
      if (width !== w || height !== h) {width=w; height=h; prepare()}
    }
    track.getSettings = () => ({width, height, frameRate:fps})
    void emit()
    return track
  }
}

async function readStats(direction) {
  const pc = window.measurementPeer, reports = await pc.getStats()
  const stat = [...reports.values()].find(r => r.type === direction+'-rtp' && r.kind === 'video')
  if (!stat) return null
  const codec = reports.get(stat.codecId), source = reports.get(stat.mediaSourceId)
  const pair = reports.get(reports.get(stat.transportId)?.selectedCandidatePairId)
  return {
    t:stat.timestamp, width:stat.frameWidth || 0, height:stat.frameHeight || 0,
    frames:stat.framesEncoded ?? stat.framesDecoded ?? 0, fps:stat.framesPerSecond,
    source:source && {width:source.width, height:source.height, frames:source.frames}, bytes:stat.bytesSent ?? stat.bytesReceived,
    dropped:stat.framesDropped ?? 0, codec:codec?.mimeType, encoder:stat.encoderImplementation, decoder:stat.decoderImplementation,
    efficient:stat.powerEfficientEncoder ?? stat.powerEfficientDecoder, reason:stat.qualityLimitationReason, target:stat.targetBitrate,
    bandwidth:pair?.availableOutgoingBitrate, encodeTime:stat.totalEncodeTime, decodeTime:stat.totalDecodeTime,
    jitterDelay:stat.jitterBufferDelay, targetDelay:stat.jitterBufferTargetDelay, emitted:stat.jitterBufferEmittedCount,
    jitterBufferTarget:direction==='inbound'?pc.getReceivers().find(r=>r.track.kind==='video')?.jitterBufferTarget:undefined
  }
}

function rates(first, last) {
  const fps = (frames, ms) => Math.round(100000 * frames / ms)/100
  return {source:fps(last.tx.source.frames-first.tx.source.frames,last.tx.t-first.tx.t),
    encoded:fps(last.tx.frames-first.tx.frames,last.tx.t-first.tx.t),
    decoded:fps(last.rx.frames-first.rx.frames,last.rx.t-first.rx.t)}
}

async function measureProfile(host, control, profile) {
  const {width,height,fps,samples} = profile
  const poll = async () => {
    const [tx,rx] = await Promise.all([host.evaluate(readStats,'outbound'),control.evaluate(readStats,'inbound')])
    return {tx,rx}
  }
  const sized = pair => [pair?.tx?.source,pair?.tx,pair?.rx].every(s => s?.width===width && s?.height===height)
  const valid = (a,b,minimum) => sized(a) && sized(b) && Object.values(rates(a,b)).every(x=>Number.isFinite(x) && x>=minimum)
  const sleep = ms => new Promise(r=>setTimeout(r,ms))
  const minimumSeconds = Number(process.env.REMOTE_WARMUP_SECONDS ?? 15)
  if (!Number.isInteger(minimumSeconds) || minimumSeconds < 0 || minimumSeconds > 90) throw Error('REMOTE_WARMUP_SECONDS must be between 0 and 90')
  let previous = await poll(), consecutive = 0, firstQualifiedSeconds, firstFullSeconds, fullSince
  let ready=false
  const startedAt=performance.now()
  const warmup = []
  for (let n=0; n<Math.max(60,minimumSeconds+20); n++) {
    await sleep(1000)
    const next = await poll()
    if (process.env.REMOTE_MEASURE_DEBUG) console.error('warmup',n+1,next.tx?.codec,next.tx?.width,next.tx?.height,next.tx?.fps,next.rx?.fps,next.tx?.reason)
    consecutive = valid(previous,next,fps*.95) ? consecutive+1 : 0
    warmup.push(next)
    previous = next
    const elapsed=(performance.now()-startedAt)/1000
    if(sized(next)) {
      firstFullSeconds ??= +elapsed.toFixed(2)
      fullSince ??= elapsed
    } else fullSince=undefined
    if(consecutive>=3) {
      firstQualifiedSeconds ??= +elapsed.toFixed(2)
      if(elapsed>=minimumSeconds && elapsed-fullSince>=8) {ready=true;break}
    }
    if(elapsed>=Math.max(75,minimumSeconds+25)) break
  }
  if (!ready) return {qualified:false,reason:'Full-profile warm-up did not settle',warmup,windows:[]}
  const windows = [previous]
  let done = false
  const monitor = (async()=>{
    while (!done) { await sleep(1000); if (!done) windows.push(await poll()) }
  })()
  let result, end
  try {
    result = await control.locator('#remoteVideo').evaluate(async (video, target) => {
      const canvas=document.createElement('canvas'); canvas.width=canvas.height=1
      const ctx=canvas.getContext('2d',{willReadFrequently:true})
      const rect=video.getBoundingClientRect()
      const mouse={button:0,clientX:rect.x+rect.width/2,clientY:rect.y+rect.height/2,bubbles:true}
      const observations=[]
      let seq=0, random=8319, badSize=false, firstPresentation, lastPresentation, callbacks=0
      function observe(_,m) {
        callbacks++
        if(m.width!==target.width || m.height!==target.height) badSize=true
        const mark={at:m.expectedDisplayTime,frames:m.presentedFrames}
        firstPresentation ??= mark
        lastPresentation=mark
        seq=video.requestVideoFrameCallback(observe)
      }
      seq=video.requestVideoFrameCallback(observe)
      try {
        for(let i=0;i<target.samples;i++){
          random=(1664525*random+1013904223)>>>0
          await new Promise(r=>setTimeout(r,18+random%48))
          const start=performance.now(), red=i%2===0
          const changed=new Promise((resolve,reject)=>{
            let cb
            const alarm=setTimeout(()=>{video.cancelVideoFrameCallback(cb);reject(Error('Input did not change presented pixels'))},3000)
            function frame(now,m) {
              ctx.drawImage(video,Math.floor(video.videoWidth/2),Math.floor(video.videoHeight/2),1,1,0,0,1,1)
              const [r,,b]=ctx.getImageData(0,0,1,1).data
              if (red ? r>b+80 : b>r+80) {
                clearTimeout(alarm)
                resolve({displayMs:Math.max(now,m.expectedDisplayTime)-start,callbackMs:now-start,start:performance.timeOrigin+start,
                  receiveToDisplay:Number.isFinite(m.receiveTime)?Math.max(now,m.expectedDisplayTime)-m.receiveTime:undefined})
              } else cb=video.requestVideoFrameCallback(frame)
            }
            cb=video.requestVideoFrameCallback(frame)
          })
          video.dispatchEvent(new MouseEvent('mousedown',mouse))
          video.dispatchEvent(new MouseEvent('mouseup',mouse))
          observations.push(await changed)
        }
      } finally {video.cancelVideoFrameCallback(seq)}
      if(badSize) throw Error('Presented frame dimensions changed during measurement')
      const presentedFps=(lastPresentation.frames-firstPresentation.frames)*1000/(lastPresentation.at-firstPresentation.at)
      return {clicks:observations,presentedFps,callbackFps:(callbacks-1)*1000/(lastPresentation.at-firstPresentation.at),visibility:document.visibilityState}
    },profile)
    end=await poll()
  } finally {done=true; await monitor}
  const {clicks,presentedFps,callbackFps,visibility}=result
  while(windows.length>1 && windows.at(-1).rx.t>=end.rx.t) windows.pop()
  if(end.rx.t-windows.at(-1).rx.t>=500) windows.push(end)
  else windows[windows.length-1]=end
  const measured=rates(windows[0],end)
  const invalid=windows.some((pair,i)=>!sized(pair) || (i>=3 && !valid(windows[i-3],pair,fps*.95)))
  const fullDecode=windows.length>=4 && windows.every(sized) && valid(windows[0],end,fps*.98) && Object.values(measured).every(x=>x<=fps*1.02)
  const qualified=fullDecode && !invalid && callbackFps>=fps*.9 && presentedFps>=fps*.95
  const sorted=clicks.map(c=>c.displayMs).sort((a,b)=>a-b)
  const p=q=>+sorted[Math.ceil(sorted.length*q)-1].toFixed(1)
  const inputs=await host.evaluate(()=>window.measurementInputs)
  if(inputs.length!==clicks.length) throw Error('Input-to-picture sample count mismatch')
  const stages=clicks.map((c,i)=>({inputMs:+(inputs[i].received-c.start).toFixed(2),captureWaitMs:+(inputs[i].captured-inputs[i].received).toFixed(2),receiveToDisplayMs:c.receiveToDisplay}))
  return {qualified,fullDecode,reason:qualified?undefined:'Requested frame rate was not sustained',firstFullSeconds,firstQualifiedSeconds,warmupSeconds:warmup.length,measured,presentedFps,callbackFps,visibility,p50Ms:p(.5),p95Ms:p(.95),p99Ms:p(.99),warmup,windows,stages,
    sampleMs:clicks.map(c=>+c.displayMs.toFixed(2)),callbackMs:clicks.map(c=>+c.callbackMs.toFixed(2))}
}
module.exports={installClockedSource,measureProfile}
