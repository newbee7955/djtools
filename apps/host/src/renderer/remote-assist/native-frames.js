const shapes = ['none','default','text','pointer','wait','crosshair','ew-resize','ns-resize','nwse-resize','nesw-resize','move','not-allowed','progress']

export async function openNativeCapture(api, initial, onLost, {
  makeTrack = () => new MediaStreamTrackGenerator({kind:'video'}),
  makeFrame = f => new VideoFrame(f.pixels,{format:'BGRA',codedWidth:f.width,codedHeight:f.height,timestamp:f.timestamp}),
  onCursor = () => {}
} = {}) {
  const track = makeTrack()
  const writer = track.writable.getWriter()
  let profile = initial, waiter, stopped = false, lastTimestamp, lastCursor
  let actual = {capturePath:'dxgi',captureDropped:0}
  function stop() {
    if (stopped) return
    stopped = true
    api.stopDxgi()
    waiter?.reject(new Error('native track stopped')); waiter = null
    Promise.resolve(writer.close()).catch(()=>{}).finally(()=>writer.releaseLock())
    track.stop()
  }
  async function next() {
    const requested = profile
    const packet = await api.readDxgiFrame(requested)
    if (!packet || stopped) throw new Error('capture stopped')
    actual.captureDropped += packet.dropped || 0
    if (packet.cursor !== lastCursor && Object.hasOwn(shapes, packet.cursor)) {
      lastCursor = packet.cursor
      onCursor(shapes[packet.cursor])
    }
    if (!packet.width || requested !== profile) return false
    const frame = makeFrame(packet)
    try { await writer.write(frame) } finally { frame.close() }
    const delta = packet.timestamp-lastTimestamp
    actual = {...actual,width:packet.width,height:packet.height,fps:delta>0 ? Math.min(240,Math.round(1000000/delta)) : undefined}
    lastTimestamp = packet.timestamp
    if (waiter && requested === profile) {waiter.resolve(actual);waiter=null}
    return true
  }
  try {
    const end = performance.now()+2500
    while (!await next()) if (performance.now() >= end) throw new Error('first frame timed out')
  } catch { stop(); return null }
  // Let the caller install the track before a subsequent failure can request replacement.
  setTimeout(async () => {
    try { while (!stopped) await next() }
    catch { if (!stopped) { stop(); onLost() } }
  },0)
  return {track,stop,settings:()=>({...actual}), configure: nextProfile => {
    if (stopped) return Promise.reject(new Error('native track ended'))
    if (profile.width===nextProfile.width && profile.height===nextProfile.height && profile.fps===nextProfile.fps) return Promise.resolve(actual)
    waiter?.reject(new Error('capture settings superseded'))
    profile = nextProfile
    return new Promise((resolve,reject)=>{waiter={resolve,reject}})
  }}
}
