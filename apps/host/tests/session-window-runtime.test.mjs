import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

const read = (relativeUrl) => readFile(new URL(relativeUrl, import.meta.url), 'utf8')

test('session window embedded script executes without ReferenceError in simulated WebRTC lifecycle', async () => {
  const bundled = await build({entryPoints:[fileURLToPath(new URL('../src/renderer/remote-assist/session.js',import.meta.url))],
    bundle:true,format:'iife',globalName:'Ra',write:false})
  const runtime = bundled.outputFiles[0].text

  for (const [isCtrl,native] of [[true,false],[false,false],[false,true]]) {
    const script = runtime + '\nconst live = Ra.startSession(' + JSON.stringify({
      isController: isCtrl,
      permission: 'control',
      displayId: '42',
      clipboardEnabled: true,
      iceMode: 'auto',
      iceServers: []
    }) + ');'

    const signalCallbacks = []
    const addedCandidates = []
    const answerCreating = Promise.withResolvers(), allowAnswer = Promise.withResolvers()
    const firstCandidateStarted = Promise.withResolvers(), allowFirstCandidate = Promise.withResolvers()
    const videoListeners = new Map()
    const sentInput = []
    const mockElement = {
      innerText: '',
      textContent: '',
      value: '',
      style: {},
      addEventListener: () => {},
      classList: { add: () => {}, remove: () => {} },
      appendChild: () => {},
      play: async () => {}
    }
    const mockDoc = {
      getElementById: id => id === 'remoteVideo' ? {
        ...mockElement,
        videoWidth: 1600, videoHeight: 900,
        getBoundingClientRect: () => ({ left: 20, top: 10, width: 800, height: 600 }),
        addEventListener: (name, callback) => videoListeners.set(name, callback)
      } : mockElement,
      querySelector: () => mockElement,
      querySelectorAll: () => [],
      createElement: () => mockElement,
      body: mockElement,
      exitFullscreen: async () => {},
      fullscreenElement: null,
      addEventListener: () => {},
      removeEventListener: () => {}
    }

    let instancePC = null

    class MockRTCPeerConnection {
      constructor() {
        this.connectionState = 'new'
        this.iceConnectionState = 'new'
        this.localDescription = { type: isCtrl ? 'offer' : 'answer', sdp: 'v=0...' }
        this.remoteDescription = null
        this.onconnectionstatechange = null
        this.oniceconnectionstatechange = null
        this.onicecandidate = null
        this.ondatachannel = null
        instancePC = this
      }
      createDataChannel(label) {
        return {
          readyState: 'open',
          send: bytes => { if (label === 'doujiao-input') sentInput.push(JSON.parse(bytes)) },
          addEventListener: () => {},
          close: () => {}
        }
      }
      addTransceiver() { return {} }
      getTransceivers() { return [] }
      getSenders() { return [] }
      addTrack() {}
      setConfiguration() {}
      async setLocalDescription(desc) { this.localDescription = desc }
      async setRemoteDescription(desc) { this.remoteDescription = desc }
      async createOffer() { return { type: 'offer', sdp: 'mock-offer' } }
      async createAnswer() {
        answerCreating.resolve()
        await allowAnswer.promise
        return { type: 'answer', sdp: 'mock-answer' }
      }
      async addIceCandidate(candidate) {
        addedCandidates.push(candidate?.candidate ?? null)
        if (isCtrl && addedCandidates.length === 1) {
          firstCandidateStarted.resolve()
          await allowFirstCandidate.promise
        }
      }
      async getStats() { return new Map() }
      close() {}
    }

    const sandbox = {
      window: {
        addEventListener: () => {},
        removeEventListener: () => {},
        remoteAssistSession: {
          armDisplayCapture: async()=>true,
          onSignal: (cb) => { signalCallbacks.push(cb) },
          sendSignal: () => {},
          sendInput: () => {},
          disconnect: () => {},
          setConnected: () => {},
          reportStats: () => {},
          setRemoteCursorHidden: () => {},
          transfer: {
            onOutgoingChunk: () => () => {},
            sendIncomingChunk: () => {},
            notifyReady: () => {},
            notifyClosed: () => {},
            reportBackpressure: () => {},
            onClipboardApplied: () => () => {},
            onState: () => () => {},
            onChat: () => () => {},
            onProgress: () => () => {},
            onIncomingPrompt: () => () => {},
            onIncomingStart: () => () => {},
            onSpeedSample: () => () => {},
            onSummary: () => () => {},
            onCancelled: () => () => {},
            onError: () => () => {},
            requestSendFiles: () => {},
            sendChat: () => {},
            openReceiveFolder: () => {},
            respondIncoming: () => {},
            cancelTransfer: () => {},
            onPickResult: () => () => {}
          }
        }
      },
      document: mockDoc,
      navigator: {
        mediaDevices: {
          getDisplayMedia: async () => ({
            getVideoTracks: () => [{
              id: 'track-1',
              applyConstraints: async () => {},
              getSettings: () => ({ width: 1920, height: 1080 })
            }]
          })
        }
      },
      RTCPeerConnection: MockRTCPeerConnection,
      RTCRtpSender: { getCapabilities: () => ({ codecs: [] }) },
      RTCSessionDescription: function (d) { return d },
      RTCIceCandidate: function (c) { return c },
      MediaStream: function (tracks) { this.tracks = tracks },
      console: { log: () => {}, warn: () => {}, error: () => {} },
      setTimeout: (fn) => setTimeout(fn, 1),
      clearTimeout: (id) => clearTimeout(id),
      setInterval: () => 123,
      clearInterval: () => {},
      requestAnimationFrame: (fn) => setTimeout(fn, 1),
      cancelAnimationFrame: () => {},
      performance: { now: () => Date.now() },
      Date,
      Math,
      JSON,
      Array,
      Object,
      Map,
      Set,
      Promise,
      Error,
      Uint8Array
    }
    sandbox.window.document = mockDoc
    const reads=[]
    if (native) {
      let first=true
      sandbox.window.remoteAssistSession.readDxgiFrame=profile=>{
        if(first){first=false;return Promise.resolve({width:2,height:2,timestamp:1,pixels:new Uint8Array(16)})}
        return new Promise(resolve=>reads.push({profile,resolve}))
      }
      sandbox.window.remoteAssistSession.stopDxgi=()=>{}
      sandbox.MediaStream=class { constructor(tracks){this.tracks=tracks} getVideoTracks(){return this.tracks} }
      sandbox.MediaStreamTrackGenerator=class {writable={getWriter:()=>({write:async()=>{},close:async()=>{},releaseLock(){}})};stop(){} }
      sandbox.VideoFrame=class {close(){}}
    }

    const context = vm.createContext(sandbox)
    assert.doesNotThrow(() => vm.runInContext(script, context), `Script execution failed for isController=${isCtrl}`)

    if (isCtrl) {
      videoListeners.get('wheel')({ clientX: 220, clientY: 422.5, deltaX: 3, deltaY: -120, preventDefault() {} })
      const wheel = sentInput.find(input => input.type === 'wheel')
      assert.deepEqual([wheel.x, wheel.y, wheel.deltaX, wheel.deltaY], [0.25, 0.75, 3, -120])
    }

    for (const cb of signalCallbacks) {
      if (!isCtrl) {
        const host = 'candidate:1 1 UDP 2122260223 device.local 1234 typ host'
        await cb({ type: 'ice-candidate', candidate: { candidate: host, sdpMid: '0', sdpMLineIndex: 0 }, iceGeneration: 0 })
        const handlingOffer = cb({ type: 'offer', sdp: { type: 'offer', sdp: 'mock-offer' }, iceGeneration: 0, icePhase: 'direct' })
        await answerCreating.promise
        const handlingEnd = cb({ type: 'ice-candidate', candidate: null, iceGeneration: 0 })
        allowAnswer.resolve()
        await Promise.all([handlingOffer, handlingEnd])
        assert.deepEqual(addedCandidates, [host, null], 'an end marker received during answer creation must follow the earlier LAN candidate')
        if (native) {
          const ch=Object.assign(instancePC.createDataChannel('doujiao-input'),{label:'doujiao-input',ordered:true})
          instancePC.ondatachannel({channel:ch})
          const nextRead=async()=>{
            for(let i=0;!reads.length && i<200;i++) await new Promise(resolve=>setTimeout(resolve,2))
            assert.ok(reads.length,'active desktop capture');return reads.shift()
          }
          const message=id=>ch.onmessage({data:JSON.stringify({kind:'control',action:'request-frame',displayId:id})})
          const idle=await nextRead()
          message('99'); idle.resolve({width:0,height:0})
          const unchanged=await nextRead();assert.ok(!unchanged.profile.refresh)
          message('42'); unchanged.resolve({width:0,height:0})
          const forced=await nextRead();assert.equal(forced.profile.refresh,true)
          forced.resolve({width:2,height:2,timestamp:2,pixels:new Uint8Array(16)})
        }

        addedCandidates.length = 0
        const send = (candidate, generation) => cb({ type: 'ice-candidate', candidate: {candidate, sdpMid: '0', sdpMLineIndex: 0}, iceGeneration: generation })
        for (let i = 0; i < 300; i++) await send(`candidate:${i} 1 UDP 2122260223 test.local 1234 typ host`, 1)
        await send('candidate:far 1 UDP 2122260223 future.local 1234 typ host', 2)
        await cb({ type: 'offer', sdp: { type: 'offer', sdp: 'restart' }, iceGeneration: 1, icePhase: 'relay-fallback' })
        assert.equal(addedCandidates.length, 256, 'buffered candidates for a future ICE restart are bounded')
        addedCandidates.length = 0
        await send(host, 0)
        await cb({ type: 'offer', sdp: { type: 'offer', sdp: 'next-restart' }, iceGeneration: 2, icePhase: 'relay-fallback' })
        assert.equal(addedCandidates.length, 0, 'old and unannounced distant generations are not carried into a restart')
      } else {
        const hosts = ['one.local', 'two.local'].map((name,i) => `candidate:${i+1} 1 UDP 2122260223 ${name} 1234 typ host`)
        for (const host of hosts) {
          await cb({ type: 'ice-candidate', candidate: { candidate: host, sdpMid: '0', sdpMLineIndex: 0 }, iceGeneration: 0 })
        }
        const handlingAnswer = cb({ type: 'answer', sdp: { type: 'answer', sdp: 'mock-answer' }, iceGeneration: 0 })
        await firstCandidateStarted.promise
        const handlingEnd = cb({ type: 'ice-candidate', candidate: null, iceGeneration: 0 })
        allowFirstCandidate.resolve()
        await Promise.all([handlingAnswer, handlingEnd])
        assert.deepEqual(addedCandidates, [...hosts, null], 'new trickle messages must not overtake buffered LAN candidates')
      }
    }

    if (instancePC) {
      if (typeof instancePC.onconnectionstatechange === 'function') {
        instancePC.connectionState = 'connected'
        instancePC.iceConnectionState = 'connected'
        assert.doesNotThrow(() => instancePC.onconnectionstatechange(), 'pc.onconnectionstatechange connected failed')
        assert.match(mockElement.innerText, /正在识别链路/)

        const reports = new Map()
        reports.set('t', { type: 'transport', selectedCandidatePairId: 'p' })
        reports.set('p', {
          type: 'candidate-pair',
          selected: true,
          localCandidateId: 'l',
          remoteCandidateId: 'r',
          currentRoundTripTime: 0.048
        })
        reports.set('l', { candidateType: 'host' })
        reports.set('r', { candidateType: 'host' })
        reports.set('c', { type: 'codec', mimeType: 'video/H264', id: 'c' })
        reports.set('in', {
          type: isCtrl ? 'inbound-rtp' : 'outbound-rtp',
          kind: 'video',
          framesDecoded: 10,
          totalProcessingDelay: 0.12,
          framesPerSecond: 60,
          codecId: 'c'
        })
        instancePC.getStats = async () => reports
        const check = vm.runInContext('live.checkConnectionMode', context)
        assert.equal(typeof check, 'function')
        await check()
        assert.match(mockElement.innerText, /P2P/)
        assert.doesNotMatch(mockElement.innerText, /正在识别链路/)
        assert.match(mockElement.innerText, /编码:/)
        assert.match(mockElement.innerText, /H264/)

        instancePC.connectionState = 'failed'
        assert.doesNotThrow(() => instancePC.onconnectionstatechange(), 'pc.onconnectionstatechange failed failed')
      }
      if (typeof instancePC.oniceconnectionstatechange === 'function') {
        instancePC.iceConnectionState = 'connected'
        assert.doesNotThrow(() => instancePC.oniceconnectionstatechange(), 'pc.oniceconnectionstatechange connected failed')
      }
    }
  }
})
