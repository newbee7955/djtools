export const QUALITY_PROFILES = {
  native: { maxWidth: null, maxHeight: null, maxBitrate: null, startBitrateKbps: 6000 },
  '1080p': { maxWidth: 1920, maxHeight: 1080, maxBitrate: 8000000, startBitrateKbps: 5000, degradationPreference:'maintain-resolution' },
  '720p': { maxWidth: 1280, maxHeight: 720, maxBitrate: 4000000, startBitrateKbps: 3000 },
  '540p': { maxWidth: 960, maxHeight: 540, maxBitrate: 2000000, startBitrateKbps: 1500 }
}

export function createProfileControl({apply, onReport = () => {}, timeoutMs = 6000, initialFps = 60} = {}) {
  let channel, timer, requestId = 0, generation = 0
  let desired = {profileId:'1080p', targetFps:initialFps}
  let queue = Promise.resolve()
  const valid = (profileId, fps) => Object.hasOwn(QUALITY_PROFILES,profileId) && [15,30,60].includes(fps)
  const send = data => {
    if (channel?.readyState === 'open') channel.send(JSON.stringify({kind:'control', ...data}))
  }
  function request(profileId, targetFps) {
    if (!valid(profileId,targetFps)) return
    desired = {profileId,targetFps}
    clearTimeout(timer)
    if (channel?.readyState !== 'open') return
    const id = ++requestId
    timer = setTimeout(() => {
      if (id === requestId) { ++requestId; onReport({...desired,status:'timeout'}) }
    }, timeoutMs)
    send({action:'set-profile',requestId:id,...desired})
  }
  function receive(msg) {
    if (msg?.kind !== 'control') return false
    if (!apply && msg.action === 'profile-result') {
      if (msg.requestId === requestId && ['applied','failed','timeout'].includes(msg.status)) {
        clearTimeout(timer)
        onReport({...redactDiagnostics(msg),...desired,status:msg.status})
      }
      return true
    }
    if (!apply || !['set-profile','set-quality','set-fps'].includes(msg.action)) return false
    const profileId = msg.action === 'set-fps' ? desired.profileId : msg.profileId
    const targetFps = msg.action === 'set-quality' ? desired.targetFps : (msg.targetFps ?? msg.fps)
    if (!valid(profileId,targetFps)) return true
    desired = {profileId,targetFps}
    const bound = generation
    queue = queue.then(async () => {
      if (generation !== bound) return
      let alarm
      try {
        const timeout = new Promise(resolve => { alarm = setTimeout(() => resolve(null),timeoutMs) })
        const result = await Promise.race([apply(profileId,targetFps),timeout])
        if (generation !== bound) return
        send({action:'profile-result',requestId:msg.requestId,profileId,targetFps,status:result ? 'applied':'timeout',...redactDiagnostics(result || {})})
        if (result && msg.action === 'set-quality') send({action:'quality-applied',profileId})
        if (result && msg.action === 'set-fps') send({action:'fps-applied',fps:targetFps})
      } catch {
        if (generation === bound) send({action:'profile-result',requestId:msg.requestId,profileId,targetFps,status:'failed'})
      } finally { clearTimeout(alarm) }
    })
    return true
  }
  function bind(next) {
    clearTimeout(timer)
    channel = next
    ++generation
    if (!apply) request(desired.profileId,desired.targetFps)
  }
  return {bind,request,receive,close:()=>{clearTimeout(timer);channel=null;++requestId;++generation}}
}

export function recentVideoStats(current, previous) {
  if (!previous || previous.id !== current.id || current.timestamp <= previous.timestamp) return {}
  const delta = key => {
    const n = current[key] - previous[key]
    return Number.isFinite(n) && n >= 0 ? n : undefined
  }
  const inbound = current.framesDecoded !== undefined
  const frames = delta(inbound ? 'framesDecoded' : 'framesEncoded')
  const elapsed = current.timestamp - previous.timestamp
  const seconds = delta(inbound ? 'totalProcessingDelay' : 'totalEncodeTime')
  const dropped = delta('framesDropped')
  const result = {}
  if (frames !== undefined) result.fps = Math.round(frames * 1000 / elapsed)
  if (frames > 0 && seconds !== undefined) result.delayMs = Math.round(seconds * 1000 / frames)
  if (dropped !== undefined) result.dropped = dropped
  return result
}

export function redactDiagnostics(data) {
  const out = {}
  for (const key of ['firstFrameMs','width','height','fps','captureWidth','captureHeight','encodedWidth','encodedHeight','encodedFps','decodedWidth','decodedHeight','decodedFps','targetFps','encodeMs','rttMs','videoDelayMs','dropped','captureDropped','queuedBytes']) {
    if (Number.isFinite(data[key]) && data[key] >= 0) out[key] = Math.round(data[key])
  }
  if (['browser','dxgi'].includes(data.capturePath)) out.capturePath = data.capturePath
  if (['low-delay','adaptive'].includes(data.playoutMode)) out.playoutMode=data.playoutMode
  if (['p2p-lan','p2p-wan','relay'].includes(data.connectionMode)) out.connectionMode = data.connectionMode
  if (['H264','VP8','VP9','AV1','H265'].includes(String(data.codec).toUpperCase())) out.codec = String(data.codec).toUpperCase()
  if (['cpu','bandwidth','other','none'].includes(data.qualityLimitationReason)) out.qualityLimitationReason = data.qualityLimitationReason
  if (typeof data.encoderImplementation === 'string') {
    const known = /^(ExternalEncoder|OpenH264|libvpx|libaom|MediaFoundation|VideoToolbox|D3D11|NVENC|QuickSync|FFmpeg|unknown)$/i
    out.encoderImplementation = known.test(data.encoderImplementation) ? data.encoderImplementation : 'unknown'
  }
  return out
}

export function senderMeasurements(report, profileAcknowledgement = false) {
  // In 1.2.0 the profile acknowledgement used width/height for capture, and periodic reports for encoding.
  const dimensions = profileAcknowledgement ? ['captureWidth','captureHeight'] : ['encodedWidth','encodedHeight']
  const fields = { ...report, [dimensions[0]]:report[dimensions[0]] ?? report.width,
    [dimensions[1]]:report[dimensions[1]] ?? report.height }
  const result = {}
  for (const key of ['captureWidth','captureHeight','capturePath','captureDropped','encodedWidth','encodedHeight','encodedFps',
    'encodeMs','codec','encoderImplementation','qualityLimitationReason']) result[key]=fields[key]
  return redactDiagnostics(result)
}

export async function readAppliedSettings(track,profile,fps,deadlineMs=3500) {
  const deadline=performance.now()+deadlineMs
  do {
    const value=track.getSettings()
    if (value.width>0 && value.height>0 && (!profile.maxWidth || value.width<=profile.maxWidth) &&
        (!profile.maxHeight || value.height<=profile.maxHeight) && (!value.frameRate || value.frameRate<=fps+1)) return value
    await new Promise(resolve=>setTimeout(resolve,25))
  } while (performance.now()<deadline)
  throw new Error('capture settings did not settle')
}
