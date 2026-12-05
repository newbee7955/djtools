import { preferH264InSdp, withVideoStartBitrate } from '../../main/services/remote-assist/sdp-h264.ts'
import { QUALITY_PROFILES, createProfileControl, recentVideoStats, redactDiagnostics, readAppliedSettings, senderMeasurements } from './media.js'
import { openNativeCapture } from './native-frames.js'

export function startSession(config) {
    const {isController,permission,clipboardEnabled,iceMode} = config
    const connectStarted = performance.now()
    const metrics = isController ? {playoutMode:config.playoutMode==='low-delay'?'low-delay':'adaptive'} : {}
    let previousVideo = new Map()
    let activeNative = null
    let disposed = false
    let remoteDisplayId
    let control = null
    let lastInteraction = -Infinity
    let transferUnsubscribe = null
    function interaction() {
      const now = performance.now()
      if (now-lastInteraction > 100) {
        lastInteraction=now
        window.remoteAssistSession.transfer?.markInteraction?.()
      }
    }
    let pc = null;
    let dataChannel = null;
    let dataDataChannel = null;
    let seq = 1;
    let localStreamPromise = null;
    let localVideoTrack = null;
    let localVideoSender = null;
    // 默认 1080p：兼顾高清画质与流畅度，被控端为 1080p 时即原生分辨率
    let desiredQuality = '1080p';
    let controllerDesiredQuality = '1080p';
    // 画质档位的中文标签：控制端状态栏回显用（原始/高清/流畅/省流）
    // 受控端：最近一次成功应用的档位，用于跳过重复应用（避免无谓的采集重启）
    let appliedQuality = 'native';
    const initialPreferredFps = config.preferredFps || 60;
    let desiredFps = initialPreferredFps;
    let controllerDesiredFps = initialPreferredFps;
    let appliedFps = initialPreferredFps;
    let pointerChannel = null;     // 不可靠无序鼠标移动专用通道（消除队头阻塞）
    let pendingPointerMove = null; // 节流保留的最新坐标
    let pointerThrottleTimer = null; // 节流定时器
    let lastPointerSendTime = 0;   // 上次发送时间戳
    let lastEncodeStats = { encodeMs: undefined, codec: '', encoderImplementation: '', qualityLimitationReason: '' };
    let encodeStatsLogged = false;
    let localCursorEnabled = true;
    let remoteCursorHidden = permission === 'control';
    let statsTimer = null;
    let directFallbackTimer = null;
    let offerWaitTimer = null;
    let relayFallbackStarted = false;
    let iceRestartInProgress = false;
    let iceGeneration = 0;
    let icePhase = iceMode === 'direct-only' ? 'direct' : 'all';
    let remoteDescriptionGeneration = -1;
    const pendingCandidatesByGeneration = new Map();
    const observedLocalCandidates = new Map();
    const observedRemoteCandidates = new Map();

    const rtcConfig = {
      iceServers: config.iceServers || [],
      bundlePolicy: 'max-bundle',
      iceTransportPolicy: iceMode === 'relay-only' ? 'relay' : 'all',
      // A controlled desktop waits for the offer before allocating any TURN resources.
      iceCandidatePoolSize: isController ? 2 : 0
    };

    // ICE 诊断：用于定位"为什么走了中继而不是 P2P 直连"
    const iceErrors = [];
    const iceDiagState = { reported: false, settledScheduled: false };
    const iceServerUrls = (rtcConfig.iceServers || []).map(function (s) { return s && s.urls; }).flat().filter(Boolean);
    console.log('[ICE] 使用的 ICE 服务器:', iceServerUrls.join(', '));

    // 自动模式同时收集直连和中继候选；诊断模式可单独验证各路径。
    const allIceServers = rtcConfig.iceServers || [];
    const urlsOfIceServer = function (server) {
      if (!server || !server.urls) return [];
      return (Array.isArray(server.urls) ? server.urls : [server.urls]).filter(function (url) { return typeof url === 'string'; });
    };
    const isTurnUrl = function (url) { return /^turns?:/i.test(url); };
    const directOnlyIceServers = [];
    allIceServers.forEach(function (server) {
      const directUrls = urlsOfIceServer(server).filter(function (url) { return !isTurnUrl(url); });
      if (!directUrls.length) return;
      directOnlyIceServers.push(Object.assign({}, server, {
        urls: Array.isArray(server.urls) ? directUrls : directUrls[0],
        username: undefined,
        credential: undefined
      }));
    });
    const turnIceServers = allIceServers.filter(function (server) {
      return urlsOfIceServer(server).some(isTurnUrl);
    });
    const directRtcConfig = {
      iceServers: directOnlyIceServers,
      bundlePolicy: rtcConfig.bundlePolicy,
      iceTransportPolicy: rtcConfig.iceTransportPolicy,
      iceCandidatePoolSize: rtcConfig.iceCandidatePoolSize
    };
    const fullRtcConfig = {
      iceServers: allIceServers,
      bundlePolicy: rtcConfig.bundlePolicy,
      iceTransportPolicy: rtcConfig.iceTransportPolicy,
      iceCandidatePoolSize: rtcConfig.iceCandidatePoolSize
    };
    const ICE_RETRY_TIMEOUT_MS = 12_000;
    const DIRECT_ONLY_DIAGNOSTIC_MS = 10000;
    console.log('[ICE] 模式:', iceMode, '直连服务器:', directOnlyIceServers.length, 'TURN服务器:', turnIceServers.length);

    const CAPTURE_TIMEOUT_MS = 8000;
    const CAPTURE_MAX_ATTEMPTS = 2;

    function withTimeout(promise, ms, fallback) {
      return Promise.race([
        promise,
        new Promise((resolve) => setTimeout(() => resolve(fallback), ms))
      ]);
    }

    function nativeProfile(id,fps) {
      const profile = QUALITY_PROFILES[id]
      return {width:profile.maxWidth || 0,height:profile.maxHeight || 0,fps}
    }

    function browserConstraints(profile,fps) {
      const constraints = {frameRate:{ideal:fps,max:fps},cursor:remoteCursorHidden ? 'never' : 'always'}
      if (profile.maxWidth) { constraints.width={max:profile.maxWidth}; constraints.height={max:profile.maxHeight} }
      return constraints
    }

    async function browserCapture() {
      for (let attempt=0;attempt<CAPTURE_MAX_ATTEMPTS && !disposed;attempt++) {
        let expired=false
        try {
          const constraints = browserConstraints(QUALITY_PROFILES[controllerDesiredQuality],controllerDesiredFps)
          if (!await window.remoteAssistSession.armDisplayCapture()) throw new Error('display grant expired')
          const request = navigator.mediaDevices.getDisplayMedia({video:constraints,audio:false}).then(stream=>{
            if (expired || disposed) { stream.getTracks().forEach(track=>track.stop());return null }
            return stream
          })
          const stream = await withTimeout(request,CAPTURE_TIMEOUT_MS,null)
          expired=true
          if (stream) return stream
        } catch { expired=true }
      }
      throw new Error('approved screen unavailable')
    }

    async function attachTrack(stream, capturePath) {
      const track = stream.getVideoTracks()[0]
      if (!track) throw new Error('missing video track')
      if (disposed) {track.stop();throw new Error('session ended')}
      track.contentHint = 'motion'
      const previous = localVideoTrack
      if (localVideoSender) await localVideoSender.replaceTrack(track)
      else localVideoSender = pc.addTrack(track,stream) || pc.getSenders().find(s=>s.track===track)
      localVideoTrack=track
      if (previous && previous!==track) previous.stop()
      metrics.capturePath=capturePath
      await applyLowLatencyEncoding(localVideoSender,QUALITY_PROFILES[controllerDesiredQuality],controllerDesiredFps)
      preferHardwareH264()
      return stream
    }

    async function recoverBrowserTrack() {
      if (disposed) return
      activeNative=null
      try {
        await attachTrack(await browserCapture(),'browser')
        void checkConnectionMode()
      } catch { if (!disposed) window.remoteAssistSession.disconnect('screen-capture-failed') }
    }

    async function captureScreen() {
      const api = window.remoteAssistSession
      if (permission==='control' && api.readDxgiFrame && typeof MediaStreamTrackGenerator !== 'undefined' && typeof VideoFrame !== 'undefined') {
        try {
          activeNative = await openNativeCapture(api,nativeProfile(controllerDesiredQuality,controllerDesiredFps),recoverBrowserTrack,{
            onCursor:cursor=>{if(dataChannel?.readyState==='open')dataChannel.send(JSON.stringify({kind:'control',action:'cursor-sync',cursor}))}
          })
          if (activeNative) return await attachTrack(new MediaStream([activeNative.track]),'dxgi')
        } catch { activeNative?.stop();activeNative=null }
      }
      try { return await attachTrack(await browserCapture(),'browser') } catch { return null }
    }

    function orderCodecsH264First(caps) {
      if (!caps || !caps.codecs || !caps.codecs.length) return null;
      const h264 = [];
      const rest = [];
      for (let i = 0; i < caps.codecs.length; i++) {
        const codec = caps.codecs[i];
        const mime = String(codec.mimeType || '').toUpperCase();
        if (mime === 'VIDEO/H264') h264.push(codec);
        else rest.push(codec);
      }
      if (!h264.length) return null;
      h264.sort(function (a, b) {
        const aPm = (a.sdpFmtpLine || '').indexOf('packetization-mode=1') >= 0 ? 0 : 1;
        const bPm = (b.sdpFmtpLine || '').indexOf('packetization-mode=1') >= 0 ? 0 : 1;
        return aPm - bPm;
      });
      return h264.concat(rest);
    }

    function preferHardwareH264() {
      if (!pc) return;
      try {
        const senderCaps = (typeof RTCRtpSender !== 'undefined' && RTCRtpSender.getCapabilities)
          ? RTCRtpSender.getCapabilities('video')
          : null;
        const receiverCaps = (typeof RTCRtpReceiver !== 'undefined' && RTCRtpReceiver.getCapabilities)
          ? RTCRtpReceiver.getCapabilities('video')
          : null;
        if (senderCaps && senderCaps.codecs) {
          console.log('[WebRTC] Sender编码能力:', senderCaps.codecs.map(function (c) { return c.mimeType; }).join(', '));
        }
        const transceivers = pc.getTransceivers ? pc.getTransceivers() : [];
        for (let i = 0; i < transceivers.length; i++) {
          const t = transceivers[i];
          if (typeof t.setCodecPreferences !== 'function') continue;
          const kind = (t.receiver && t.receiver.track && t.receiver.track.kind)
            || (t.sender && t.sender.track && t.sender.track.kind);
          if (kind && kind !== 'video') continue;
          const dir = t.direction || '';
          const caps = (dir === 'recvonly' || dir === 'inactive') && receiverCaps ? receiverCaps : (senderCaps || receiverCaps);
          const ordered = orderCodecsH264First(caps);
          if (!ordered) {
            console.warn('[WebRTC] 本机 WebRTC 未列出 H264，将回退 VP8');
            continue;
          }
          try {
            t.setCodecPreferences(ordered);
          } catch (e) {
            console.warn('[WebRTC] setCodecPreferences 失败:', e);
          }
        }
      } catch (e) {
        console.warn('[WebRTC] 设置 H264 编码偏好失败:', e);
      }
    }

    function applyLowLatencyEncoding(sender, profile, targetFps) {
      if (!sender || typeof sender.getParameters !== 'function') return Promise.resolve();
      try {
        const encParams = sender.getParameters();
        encParams.degradationPreference = profile?.degradationPreference ?? 'maintain-framerate';
        if (!encParams.encodings || encParams.encodings.length === 0) {
          encParams.encodings = [{}];
        }
        const enc = encParams.encodings[0];
        if (profile && profile.maxBitrate) enc.maxBitrate = profile.maxBitrate;
        else delete enc.maxBitrate;
        enc.maxFramerate = targetFps || appliedFps || desiredFps || 60;
        enc.priority = 'high';
        enc.networkPriority = 'high';
        return sender.setParameters(encParams).catch(function (e) {
          console.warn('[WebRTC] 设置低延迟编码参数失败:', e);
        });
      } catch (e) {
        console.warn('[WebRTC] 设置低延迟编码参数失败:', e);
        return Promise.resolve();
      }
    }

    function currentStartBitrateKbps() {
      const profileId = isController
        ? desiredQuality
        : (appliedQuality && appliedQuality !== 'native' ? appliedQuality : controllerDesiredQuality);
      const profile = QUALITY_PROFILES[profileId] || QUALITY_PROFILES['720p'];
      return profile.startBitrateKbps || 3000;
    }

    function mungeLowLatencySdp(sdp) {
      if (!sdp || typeof sdp !== 'string') return sdp;
      return withVideoStartBitrate(preferH264InSdp(sdp),currentStartBitrateKbps());
    }

    function applyRemoteCursorHidden(hidden) {
      if (permission !== 'control') return
      remoteCursorHidden=!!hidden
      if (!activeNative && localVideoTrack) {
        localVideoTrack.applyConstraints(browserConstraints(QUALITY_PROFILES[controllerDesiredQuality],controllerDesiredFps)).catch(()=>{})
      }
      window.remoteAssistSession.setRemoteCursorHidden?.(remoteCursorHidden)
    }
    function sendRemoteCursorState(hidden) {
      if (dataChannel?.readyState==='open') dataChannel.send(JSON.stringify({kind:'control',action:'set-remote-cursor',hidden:!!hidden}))
    }

    async function applyProfile(profileId,fps) {
      if (!localVideoTrack) throw new Error('capture not ready')
      controllerDesiredQuality = profileId
      controllerDesiredFps = fps
      const profile = QUALITY_PROFILES[profileId]
      const configured = activeNative ? await activeNative.configure(nativeProfile(profileId,fps)) :
        await localVideoTrack.applyConstraints(browserConstraints(profile,fps)).then(()=>readAppliedSettings(localVideoTrack,profile,fps))
      await applyLowLatencyEncoding(localVideoSender,profile,fps)
      const reports=await pc.getStats()
      metrics.captureWidth=configured.width; metrics.captureHeight=configured.height
      collectMediaStats(reports)
      appliedQuality=profileId;appliedFps=fps
      return {...lastEncodeStats,...metrics,width:configured.width,height:configured.height,
        fps:metrics.encodedFps ?? configured.fps ?? configured.frameRate}
    }

    function showProfile(report) {
      const quality = document.getElementById('qualityStatus'), fps = document.getElementById('fpsStatus')
      if (report.status==='applied') Object.assign(metrics,senderMeasurements(report,true))
      const state = report.status==='timeout' ? '切换超时' : report.status==='failed' ? '切换失败' : ''
      if (quality) {quality.dataset.profileStatus=report.status; quality.textContent=state || '等待读取解码尺寸'}
      if (fps) fps.textContent=state || '等待帧率'
      showDeliveredProfile()
    }
    function showDeliveredProfile() {
      const quality=document.getElementById('qualityStatus'), fps=document.getElementById('fpsStatus')
      if (quality?.dataset?.profileStatus!=='applied') return
      if (metrics.decodedWidth && metrics.decodedHeight) quality.textContent=metrics.decodedWidth+'×'+metrics.decodedHeight
      if (fps && Number.isFinite(metrics.decodedFps)) fps.textContent=metrics.decodedFps+' fps'
    }
    control=createProfileControl({initialFps:desiredFps,apply:isController ? undefined : applyProfile,onReport:showProfile})

    // 传输通道就绪态：驱动发送按钮/聊天输入的可用性与状态提示，避免"点了没反应"
    function setTransferReady(ready) {
      const sendBtn = document.getElementById('sendFilesBtn');
      const input = document.getElementById('chatInput');
      const status = document.getElementById('transferStatus');
      if (sendBtn) {
        sendBtn.disabled = !ready || config.canSendFiles !== true;
        sendBtn.title = ready ? '发送文件' : '传输通道未建立，暂时无法发送';
      }
      if (input) {
        input.disabled = !ready;
        input.title = ready ? '' : '传输通道未建立，暂时无法发送';
      }
      if (status) {
        status.textContent = ready ? '传输通道已就绪' : '传输通道未建立（等待连接）';
      }
    }

    // 传输/聊天数据通道的帧桥接线：双向帧 + 背压 + 就绪/关闭状态（走 Task 7 的 preload API）
    function wireDataChannel(channel) {
      if (!window.remoteAssistSession || !window.remoteAssistSession.transfer) return;
      transferUnsubscribe?.()
      channel.binaryType = 'arraybuffer';
      channel.bufferedAmountLowThreshold = 32768
      channel.onbufferedamountlow=()=>{if(dataDataChannel===channel)window.remoteAssistSession.transfer.reportBackpressure(channel.bufferedAmount)}

      const markReady = () => {
        if(dataDataChannel!==channel) return
        setTransferReady(true);
        window.remoteAssistSession.transfer.notifyReady(pc.sctp?.maxMessageSize || 16384);
      };
      const markClosed = () => {
        if (dataDataChannel!==channel) return
        transferUnsubscribe?.();transferUnsubscribe=null
        setTransferReady(false);
        window.remoteAssistSession.transfer.notifyClosed();
      };
      channel.onopen = () => {
        console.log('[WebRTC] doujiao-data 通道已打开');
        markReady();
      };
      channel.onclose = () => {
        console.log('[WebRTC] doujiao-data 通道已关闭');
        markClosed();
      };
      channel.onerror = (err) => {
        console.warn('[WebRTC] doujiao-data 通道异常:', err);
        if (channel.readyState !== 'open') {
          markClosed();
        }
      };
      channel.onmessage = (event) => {
        if(dataDataChannel!==channel || !(event.data instanceof ArrayBuffer) || event.data.byteLength>524288) return
        window.remoteAssistSession.transfer.sendIncomingChunk(new Uint8Array(event.data));
      };
      // 通道创建时可能已处于 open（或最终不会触发 onopen）：按当前 readyState 初始化就绪态
      if (channel.readyState === 'open') {
        markReady();
      } else {
        setTransferReady(false);
      }
      transferUnsubscribe = window.remoteAssistSession.transfer.onOutgoingChunk((bytes) => {
        if (channel.readyState === 'open') {
          try {
            channel.send(bytes)
            window.remoteAssistSession.transfer.reportBackpressure(channel.bufferedAmount,bytes.byteLength)
          } catch { channel.close();markClosed() }
        }
      });
    }

    // 是否处于全屏态：原生全屏元素存在，或已进入窗口内降级全屏（pseudo-fs）
    function fsActive() {
      return Boolean(document.fullscreenElement) || document.body.classList.contains('pseudo-fs');
    }

    // 切换「隐藏页内标题栏/面板」的类名，保证无论原生还是降级全屏都只看到远端画面
    function applyFsClass(on) {
      document.body.classList.toggle('fs-active', on);
    }

    function setupFullscreen() {
      const btn = document.getElementById('fullscreenBtn');
      if (!btn) return;

      function updateLabel() {
        btn.textContent = fsActive() ? '退出全屏' : '全屏';
      }

      // 进入窗口内降级全屏：不依赖 fullscreen 权限，点了就生效
      function enterPseudoFullscreen(reason) {
        if (reason) console.warn('[WebRTC] 原生全屏不可用，降级为窗口内全屏:', reason);
        document.body.classList.add('pseudo-fs');
        applyFsClass(true);
        updateLabel();
      }

      function enterFullscreen() {
        if (typeof document.documentElement.requestFullscreen !== 'function') {
          enterPseudoFullscreen('当前环境不支持全屏 API');
          return;
        }
        document.documentElement.requestFullscreen().then(() => {
          applyFsClass(true);
          updateLabel();
        }).catch((e) => {
          // 权限被拒或需要重启才生效：不再静默失败，改为窗口内全屏兜底
          enterPseudoFullscreen(e);
        });
      }

      function exitFullscreen() {
        document.body.classList.remove('pseudo-fs');
        applyFsClass(false);
        if (document.fullscreenElement) {
          document.exitFullscreen().catch(() => {});
        }
        updateLabel();
      }

      btn.addEventListener('click', () => {
        if (fsActive()) exitFullscreen();
        else enterFullscreen();
      });

      // 全屏悬浮按钮：退出全屏 / 立即断开（保证全屏下也能随时中止）
      const hud = document.getElementById('fsHud');
      const hudExit = document.getElementById('fsHudExit');
      if (hudExit) {
        hudExit.addEventListener('click', () => exitFullscreen());
      }
      const hudDisconnect = document.getElementById('fsHudDisconnect');
      if (hudDisconnect) {
        hudDisconnect.addEventListener('click', () => {
          if (window.remoteAssistSession) window.remoteAssistSession.disconnect('user-clicked');
        });
      }

      // 全屏模式下：光标移到屏幕顶部时才滑出 HUD，移开后自动隐藏，实现 100% 无遮挡
      window.addEventListener('mousemove', (e) => {
        if (!fsActive() || !hud) return;
        if (e.clientY <= 8 || hud.contains(e.target)) {
          hud.classList.add('visible');
        } else if (e.clientY > 65) {
          hud.classList.remove('visible');
        }
      });

      document.addEventListener('fullscreenchange', () => {
        // 既不在原生全屏也不在降级全屏时，清理隐藏标题栏的类名
        if (!document.fullscreenElement && !document.body.classList.contains('pseudo-fs')) {
          applyFsClass(false);
        }
        updateLabel();
      });

      // F11 切换全屏；Esc 仅在降级全屏下退出（此时才拦截默认行为）
      window.addEventListener('keydown', (e) => {
        if (e.key === 'F11') {
          e.preventDefault();
          if (fsActive()) exitFullscreen();
          else enterFullscreen();
        } else if (e.key === 'Escape' && document.body.classList.contains('pseudo-fs')) {
          e.preventDefault();
          exitFullscreen();
        }
      });
    }

    function normalizeCandidateMetadata(candidate) {
      if (!candidate) return null;
      const line = typeof candidate.candidate === 'string' ? candidate.candidate : '';
      const parts = line.trim().split(/\s+/);
      const typeIndex = parts.indexOf('typ');
      return {
        candidateType: candidate.candidateType || candidate.type || (typeIndex >= 0 ? parts[typeIndex + 1] : 'unknown') || 'unknown',
        protocol: String(candidate.protocol || parts[2] || '?').toLowerCase(),
        address: candidate.address || candidate.ip || parts[4] || '',
        port: candidate.port || (parts[5] ? Number(parts[5]) : ''),
        foundation: candidate.foundation || (parts[0] ? parts[0].replace(/^candidate:/, '') : '')
      };
    }

    function candidateFingerprint(candidate) {
      const meta = normalizeCandidateMetadata(candidate);
      if (!meta) return '';
      return [meta.candidateType, meta.protocol, meta.address, meta.port, meta.foundation].join('|');
    }

    function recordObservedCandidate(target, candidate) {
      const meta = normalizeCandidateMetadata(candidate);
      if (!meta) return;
      target.set(candidateFingerprint(meta), meta);
    }

    function countCandidateTypes(inventory) {
      const counts = {};
      inventory.forEach(function (candidate) {
        const key = (candidate.candidateType || 'unknown') + '/' + (candidate.protocol || '?');
        counts[key] = (counts[key] || 0) + 1;
      });
      return counts;
    }

    // 打印 ICE 明细：事件候选保留完整收集史，getStats 用于候选对与当前状态。
    async function reportIceDiagnostics(reason) {
      if (!pc) return;
      try {
        const stats = await pc.getStats();
        const localInventory = new Map(observedLocalCandidates);
        const remoteInventory = new Map(observedRemoteCandidates);
        const cands = {};
        stats.forEach(function (r) {
          if (r.type === 'local-candidate' || r.type === 'remote-candidate') {
            cands[r.id] = r;
            const target = r.type === 'local-candidate' ? localInventory : remoteInventory;
            const meta = normalizeCandidateMetadata(r);
            if (meta) target.set(candidateFingerprint(meta), meta);
          }
        });
        const localByType = countCandidateTypes(localInventory);
        const remoteByType = countCandidateTypes(remoteInventory);
        const pairs = [];
        stats.forEach(function (r) {
          if (r.type === 'candidate-pair') {
            const l = cands[r.localCandidateId];
            const rc = cands[r.remoteCandidateId];
            pairs.push({
              state: r.state,
              nominated: Boolean(r.nominated),
              selected: Boolean(r.selected),
              localType: l ? (l.candidateType || 'unknown') : 'unknown',
              remoteType: rc ? (rc.candidateType || 'unknown') : 'unknown',
              local: l ? ((l.candidateType || 'unknown') + '/' + (l.protocol || '?') + ' ' + (l.address || l.ip || '') + ':' + (l.port || '')) : '?',
              remote: rc ? ((rc.candidateType || 'unknown') + '/' + (rc.protocol || '?') + ' ' + (rc.address || rc.ip || '') + ':' + (rc.port || '')) : '?',
              sent: r.requestsSent,
              recv: r.responsesReceived
            });
          }
        });
        const probePairs = function (localType, remoteType) {
          const matched = pairs.filter(function (p) {
            return p.localType === localType && p.remoteType === remoteType;
          });
          const scoreOf = function (p) {
            return (p.state === 'succeeded' ? 4 : 0) + (p.nominated ? 2 : 0) + ((Number(p.recv) || 0) > 0 ? 1 : 0);
          };
          let best = null;
          let succeeded = 0;
          let maxRecv = 0;
          matched.forEach(function (p) {
            const recv = Number(p.recv) || 0;
            if (p.state === 'succeeded') succeeded++;
            maxRecv = Math.max(maxRecv, recv);
            if (!best || scoreOf(p) > scoreOf(best) || (scoreOf(p) === scoreOf(best) && (Number(p.sent) || 0) > (Number(best.sent) || 0))) {
              best = p;
            }
          });
          return { count: matched.length, succeeded: succeeded, maxRecv: maxRecv, best: best };
        };
        const fmt = function (o) {
          const keys = Object.keys(o);
          return keys.length ? keys.map(function (k) { return k + '×' + o[k]; }).join(', ') : '无';
        };
        const lines = [];
        lines.push('[ICE诊断] ==== ' + reason + ' ====');
        lines.push('[ICE诊断] ICE 代次/阶段: ' + iceGeneration + '/' + icePhase);
        lines.push('[ICE诊断] ICE 服务器: ' + iceServerUrls.join(', '));
        lines.push('[ICE诊断] 本地候选: ' + fmt(localByType));
        lines.push('[ICE诊断] 远端候选: ' + fmt(remoteByType));
        lines.push('[ICE诊断] 候选对 ' + pairs.length + ' 对，状态: ' + (pairs.map(function (p) { return p.state; }).join(',') || '无'));
        pairs.slice(0, 40).forEach(function (p, i) {
          lines.push('[ICE诊断] 对' + (i + 1) + ': ' + p.state + (p.nominated ? '(nominated)' : '') + ' 本地=' + p.local + ' 远端=' + p.remote + ' 请求/响应=' + p.sent + '/' + p.recv);
        });
        const groups = {};
        pairs.forEach(function (p) {
          const key = p.localType + '\u2194' + p.remoteType;
          if (!groups[key]) groups[key] = { count: 0, succeeded: 0, maxSent: 0, maxRecv: 0 };
          const group = groups[key];
          group.count++;
          if (p.state === 'succeeded') group.succeeded++;
          group.maxSent = Math.max(group.maxSent, Number(p.sent) || 0);
          group.maxRecv = Math.max(group.maxRecv, Number(p.recv) || 0);
        });
        Object.keys(groups).forEach(function (key) {
          const group = groups[key];
          lines.push('[ICE诊断] 汇总 ' + key + ': ' + group.count + '对 成功' + group.succeeded + ' 最大请求/响应=' + group.maxSent + '/' + group.maxRecv);
        });
        const keyPairLine = function (label, localType, remoteType) {
          const probe = probePairs(localType, remoteType);
          if (!probe.count) {
            lines.push('[ICE诊断] 关键组合 ' + label + ': 不存在');
          } else {
            lines.push('[ICE诊断] 关键组合 ' + label + ': ' + probe.count + '对 状态=' + probe.best.state + ' 请求/响应=' + probe.best.sent + '/' + probe.best.recv);
          }
        };
        // RFC 8445 会把本地 srflx pair 替换为其 host base，因此合法直连通常显示为 host↔srflx/prflx。
        keyPairLine('host\u2194srflx', 'host', 'srflx');
        keyPairLine('host\u2194prflx', 'host', 'prflx');
        keyPairLine('host\u2194host', 'host', 'host');
        if (iceErrors.length) {
          lines.push('[ICE诊断] ICE 候选者错误:');
          iceErrors.forEach(function (e) {
            lines.push('[ICE诊断]   ' + e.url + ' code=' + e.code + ' ' + (e.text || '') + ' address=' + (e.address || '?') + ':' + (e.port || '?'));
          });
        } else {
          lines.push('[ICE诊断] 无 ICE 候选者错误');
        }
        const isNonRelay = function (type) { return type !== 'relay' && type !== 'unknown'; };
        const directPairs = pairs.filter(function (pair) {
          return isNonRelay(pair.localType) && isNonRelay(pair.remoteType);
        });
        const directSuccess = directPairs.some(function (pair) { return pair.state === 'succeeded'; });
        const directMaxRecv = directPairs.reduce(function (max, pair) { return Math.max(max, Number(pair.recv) || 0); }, 0);
        const hasSrflxKey = function (bucket) {
          return Object.keys(bucket).some(function (key) { return key.indexOf('srflx') === 0; });
        };
        const localHasSrflx = hasSrflxKey(localByType);
        const remoteHasSrflx = hasSrflxKey(remoteByType);
        lines.push('[ICE诊断] 本机是否有公网映射(srflx): ' + (localHasSrflx ? '是' : '否'));
        lines.push('[ICE诊断] 对端是否有公网映射(srflx): ' + (remoteHasSrflx ? '是' : '否'));
        let verdict;
        if (directSuccess) {
          verdict = '已建立直连（非中继）';
        } else if (!localHasSrflx) {
          verdict = '本机未获得公网映射（无 srflx 候选：STUN 无响应，可能被 VPN/代理/TUN 或安全软件拦截 UDP 出向）';
        } else if (!remoteHasSrflx) {
          verdict = '对端未获得公网映射（无 srflx 候选：对方网络可能拦截 UDP 出向）';
        } else if (directPairs.length && directMaxRecv > 0) {
          verdict = '直连检查已有响应，但握手或提名未完成';
        } else if (directPairs.length) {
          verdict = '直连检查无响应（对端入站 UDP 可能被 NAT/防火墙过滤）';
        } else if (localHasSrflx && remoteHasSrflx) {
          verdict = '已交换公网映射，但未形成可检测的直连候选对';
        } else {
          verdict = '仅中继可用（缺少可直连的候选组合）';
        }
        lines.push('[ICE诊断] 结论: ' + verdict);
        lines.forEach(function (line) { console.log(line); });
      } catch (e) {
        console.warn('[ICE诊断] 生成诊断信息失败:', e);
      }
    }

    function isPcConnected() {
      return Boolean(pc && (
        pc.connectionState === 'connected'
        || pc.iceConnectionState === 'connected'
        || pc.iceConnectionState === 'completed'
      ));
    }

    function paintStatsBar(modeText, rttMs, videoDelayMs, fpsText) {
      const statsBar = document.getElementById('statsBar');
      if (!statsBar || !isPcConnected()) return;
      let text = '已连接 ● ' + (modeText || '识别链路中');
      const encodeBits = [];
      if (typeof lastEncodeStats.encodeMs === 'number') encodeBits.push(lastEncodeStats.encodeMs + 'ms');
      if (lastEncodeStats.codec) encodeBits.push(lastEncodeStats.codec);
      if (lastEncodeStats.encoderImplementation) encodeBits.push(lastEncodeStats.encoderImplementation);
      if (encodeBits.length) text += ' ● 编码: ' + encodeBits.join(' ');
      if (rttMs !== undefined) {
        text += ' ● 网络: ' + rttMs + 'ms';
      }
      if (videoDelayMs !== undefined) {
        text += ' ● 接收: ' + videoDelayMs + 'ms';
      }
      if (lastEncodeStats.qualityLimitationReason && lastEncodeStats.qualityLimitationReason !== 'none') {
        text += ' ● 受限:' + lastEncodeStats.qualityLimitationReason;
      }
      if (fpsText) text += ' ● ' + fpsText;
      if (metrics.capturePath) text+=' ● 采集 '+metrics.capturePath
      if (metrics.playoutMode==='low-delay') text+=' ● 低延迟播放'
      if (metrics.captureWidth && metrics.captureHeight) text+=' '+metrics.captureWidth+'×'+metrics.captureHeight
      if (metrics.encodedWidth && metrics.encodedHeight) text+=' ● 发送 '+metrics.encodedWidth+'×'+metrics.encodedHeight
      if (metrics.decodedWidth && metrics.decodedHeight) text+=' ● 解码 '+metrics.decodedWidth+'×'+metrics.decodedHeight
      if (metrics.firstFrameMs != null) text+=' ● 首帧 '+metrics.firstFrameMs+'ms'
      if (metrics.dropped != null) text+=' ● 近期解码丢帧 '+metrics.dropped
      if (metrics.captureDropped != null) text+=' ● 采集累计丢帧 '+metrics.captureDropped
      if (metrics.queuedBytes != null) text+=' ● 文件排队 '+Math.round(metrics.queuedBytes/1024)+' KiB'
      statsBar.innerText = text;
      statsBar.title = text
      const fsHudStats = document.getElementById('fsHudStats');
      if (fsHudStats) fsHudStats.innerText = text;
      if (!encodeStatsLogged && encodeBits.length) {
        encodeStatsLogged = true;
        console.log('[WebRTC] 视频编码', lastEncodeStats.codec || '未知', lastEncodeStats.encoderImplementation || '', typeof lastEncodeStats.encodeMs === 'number' ? lastEncodeStats.encodeMs + 'ms' : '');
      }
    }

    function collectMediaStats(stats) {
      let videoDelayMs, fpsText=''
      const recent = new Map()
      stats.forEach(report => {
        const wanted = isController ? 'inbound-rtp' : 'outbound-rtp'
        if (report.type!==wanted || (report.kind || report.mediaType)!=='video') return
        const delta=recentVideoStats(report,previousVideo.get(report.id))
        recent.set(report.id,report)
        const fps=delta.fps ?? report.framesPerSecond
        if (Number.isFinite(fps)) {fpsText=fps+' fps';metrics[isController?'decodedFps':'encodedFps']=fps}
        if (report.frameWidth) {
          metrics.width=report.frameWidth; metrics.height=report.frameHeight
          metrics[isController?'decodedWidth':'encodedWidth']=report.frameWidth
          metrics[isController?'decodedHeight':'encodedHeight']=report.frameHeight
        }
        if (isController) showDeliveredProfile()
        if (delta.dropped!==undefined) metrics.dropped=delta.dropped
        if (isController) videoDelayMs=delta.delayMs
        else {
          lastEncodeStats.encodeMs=delta.delayMs
          lastEncodeStats.encoderImplementation=report.encoderImplementation
          lastEncodeStats.qualityLimitationReason=report.qualityLimitationReason
        }
        const mime=report.codecId && stats.get(report.codecId)?.mimeType
        if (mime) lastEncodeStats.codec=mime.split('/').pop().toUpperCase()
      })
      previousVideo=recent
      metrics.queuedBytes=dataDataChannel?.bufferedAmount ?? 0
      if (!isController && dataChannel?.readyState==='open') {
        const nativeStats=activeNative?.settings()
        dataChannel.send(JSON.stringify({kind:'control',action:'media-stats',displayId:config.displayId,
          ...redactDiagnostics({...nativeStats,...metrics,...lastEncodeStats})}))
      }
      return {videoDelayMs,fpsText}
    }
    async function checkConnectionMode() {
      if (!pc) return;
      let modeText = null;
      let modeKey = null;
      let modeTextFull = null;
      let rttMs = undefined;
      let videoDelayMs = undefined;
      let fpsText = '';
      try {
        const stats = await pc.getStats();
        let selectedPairId = null;
        stats.forEach(function (report) {
          if (report.type === 'transport' && report.selectedCandidatePairId) {
            selectedPairId = report.selectedCandidatePairId;
          }
        });
        // A successful check alone does not identify the transport carrying video.
        const activePair = selectedPairId ? stats.get(selectedPairId) : null;

        if (activePair) {
          const localCand = stats.get(activePair.localCandidateId);
          const remoteCand = stats.get(activePair.remoteCandidateId);
          if (typeof activePair.currentRoundTripTime === 'number') {
            rttMs = Math.round(activePair.currentRoundTripTime * 1000);
          }
          if (localCand && remoteCand) {
            const isRelay = localCand.candidateType === 'relay' || remoteCand.candidateType === 'relay';
            const isLan = localCand.candidateType === 'host' && remoteCand.candidateType === 'host';
            modeKey = isRelay ? 'relay' : (isLan ? 'p2p-lan' : 'p2p-wan');
            modeText = isRelay ? '中继转发' : (isLan ? 'P2P 局域网' : 'P2P 直连');
            modeTextFull = isRelay ? '中继转发' : (isLan ? 'P2P 局域网直连' : 'P2P 直连');
            if (isRelay && !iceDiagState.reported) {
              iceDiagState.reported = true;
              void reportIceDiagnostics('连接模式=中继转发（未直连）· 连接即刻快照');
            }
            const badge = document.getElementById('connModeBadge');
            if (badge) {
              badge.innerText = modeText;
              badge.style.background = isRelay ? '#f59e0b' : '#10b981';
              badge.title = modeTextFull + ' (' + localCand.candidateType + ' \u2194 ' + remoteCand.candidateType + ')';
            }
          }
        }

        Object.assign(metrics,{connectionMode:modeKey,rttMs})
        const media = collectMediaStats(stats);
        metrics.videoDelayMs = media.videoDelayMs
        videoDelayMs = media.videoDelayMs;
        fpsText = media.fpsText;

        if (modeKey && window.remoteAssistSession && typeof window.remoteAssistSession.reportStats === 'function') {
          window.remoteAssistSession.reportStats({
            connectionMode: modeKey,
            connectionModeText: modeTextFull,
            rttMs: rttMs,
            videoDelayMs: videoDelayMs
          });
        }
      } catch (e) {
        console.warn('[WebRTC] 获取连接模式异常:', e);
      }
      paintStatsBar(modeTextFull || modeText, rttMs, videoDelayMs, fpsText);
    }

    function startStatsPolling() {
      if (statsTimer) return;
      checkConnectionMode();
      statsTimer = setInterval(checkConnectionMode, 1500);
    }

    function stopStatsPolling() {
      if (statsTimer) {
        clearInterval(statsTimer);
        statsTimer = null;
      }
    }

    function clearDirectFallbackTimer() {
      if (directFallbackTimer) {
        clearTimeout(directFallbackTimer);
        directFallbackTimer = null;
      }
    }

    function scheduleRelayFallback() {
      if (iceMode === 'direct-only') {
        if (directFallbackTimer) return;
        console.log('[ICE] direct-only 诊断模式：保持 STUN/host 配置，不启用 TURN；从 checking 观测 10 秒');
        directFallbackTimer = setTimeout(function () {
          directFallbackTimer = null;
          void reportIceDiagnostics('direct-only 10 秒观测结果');
        }, DIRECT_ONLY_DIAGNOSTIC_MS);
        return;
      }
      if (!isController || iceMode !== 'auto' || relayFallbackStarted || turnIceServers.length === 0 || directFallbackTimer) return;
      directFallbackTimer = setTimeout(function () {
        directFallbackTimer = null;
        void beginRelayFallback('直连候选检查超时');
      }, ICE_RETRY_TIMEOUT_MS);
      console.log('[ICE] 正在同时尝试直连和中继，' + ICE_RETRY_TIMEOUT_MS + 'ms 后仍未连通则重试 ICE');
    }

    function sendIceSignal(type, payload) {
      if (!window.remoteAssistSession) return;
      window.remoteAssistSession.sendSignal(Object.assign({
        type: type,
        iceGeneration: iceGeneration,
        icePhase: icePhase
      }, payload || {}));
    }

    function getSignalGeneration(sig, fallbackGeneration) {
      const value = sig && sig.iceGeneration;
      if (Number.isInteger(value) && value >= 0) return value;
      // 旧版对端没有代次字段；把其信令归入当前唯一待处理的协商代次。
      return fallbackGeneration;
    }

    async function createAndSendOffer(iceRestart) {
      if (!pc) return;
      preferHardwareH264();
      const offer = iceRestart
        ? await pc.createOffer({ iceRestart: true })
        : await pc.createOffer();
      const mungedOffer = { type: offer.type, sdp: mungeLowLatencySdp(offer.sdp) };
      await pc.setLocalDescription(mungedOffer);
      try {
        const videoSection = (mungedOffer.sdp || '').split('m=video')[1] || '';
        console.log('[WebRTC] Offer 视频 m-line:', (videoSection.split('\n')[0] || '').trim());
      } catch (e) {}
      const localDesc = pc.localDescription.toJSON ? pc.localDescription.toJSON() : {
        type: pc.localDescription.type,
        sdp: pc.localDescription.sdp
      };
      console.log('[WebRTC] 控制端已生成并发送 Offer, iceGeneration=' + iceGeneration + ', icePhase=' + icePhase);
      sendIceSignal('offer', { sdp: localDesc });
    }

    async function beginRelayFallback(reason) {
      if (!pc || !isController || iceMode !== 'auto' || relayFallbackStarted || turnIceServers.length === 0) return;
      const alreadyConnected = pc.iceConnectionState === 'connected'
        || pc.iceConnectionState === 'completed'
        || pc.connectionState === 'connected';
      if (alreadyConnected) return;
      relayFallbackStarted = true;
      iceRestartInProgress = true;
      clearDirectFallbackTimer();
      iceGeneration += 1;
      icePhase = 'relay-fallback';
      console.warn('[ICE] 直连未建立，启用 TURN 并重启 ICE:', reason, 'generation=' + iceGeneration);
      const status = document.getElementById('statsBar');
      if (status) status.innerText = 'P2P 直连未建立，正在切换中继...';
      try {
        pc.setConfiguration(fullRtcConfig);
        if (typeof pc.restartIce === 'function') pc.restartIce();
        await createAndSendOffer(true);
      } catch (error) {
        iceRestartInProgress = false;
        console.error('[ICE] ICE restart 失败:', error);
        void reportIceDiagnostics('ICE restart 失败');
        if (window.remoteAssistSession) window.remoteAssistSession.disconnect('ice-restart-failed');
      }
    }

    function notifyConnected() {
      clearDirectFallbackTimer();
      startStatsPolling();
      // 连接后 8 秒再打一次最终 ICE 状态：确认直连候选对最终是否成功过（连接瞬间的快照可能还在竞速中）
      if (!iceDiagState.settledScheduled) {
        iceDiagState.settledScheduled = true;
        setTimeout(function () { void reportIceDiagnostics('连接后 8 秒最终 ICE 状态'); }, 8000);
      }
      if (window.remoteAssistSession) {
        window.remoteAssistSession.setConnected();
      }
    }

    function queueCandidate(generation, candidate) {
      // Trickle may precede the next offer. Keep only this negotiation and the next.
      if (generation > iceGeneration + 1) return;
      const queued = pendingCandidatesByGeneration.get(generation) || [];
      if (queued.length >= 256) return;
      queued.push(candidate);
      pendingCandidatesByGeneration.set(generation, queued);
    }

    function discardStaleCandidateQueues() {
      pendingCandidatesByGeneration.forEach(function (_candidates, generation) {
        if (generation < iceGeneration) pendingCandidatesByGeneration.delete(generation);
      });
    }

    async function safeAddIceCandidate(cand) {
      if (!pc) return;
      try {
        if (cand === null) {
          await pc.addIceCandidate(null);
          console.log('[WebRTC] 已注入远端 End-of-candidates, generation=' + iceGeneration);
          return;
        }
        if (!cand || !cand.candidate) return;
        recordObservedCandidate(observedRemoteCandidates, cand);
        console.log('[WebRTC] 注入远端候选者:', cand.candidate);
        if (typeof RTCIceCandidate === 'function') {
          await pc.addIceCandidate(new RTCIceCandidate(cand));
        } else {
          await pc.addIceCandidate(cand);
        }
      } catch (e) {
        console.warn('[WebRTC] 添加候选者异常:', e);
      }
    }

    async function flushCandidatesForGeneration(generation) {
      const queued = pendingCandidatesByGeneration.get(generation) || [];
      pendingCandidatesByGeneration.delete(generation);
      // Submit the whole backlog in this turn. The peer connection serializes these
      // operations; awaiting each one here lets a new end marker overtake the rest.
      await Promise.all(queued.map(safeAddIceCandidate));
    }

    function initWebRTC() {
      // Legacy peers negotiate all routes at once. A direct-first controller opts in via its offer.
      pc = new RTCPeerConnection(iceMode === 'direct-only' ? directRtcConfig : fullRtcConfig);

      function handleConnectionFailed(reason) {
        if (iceRestartInProgress) {
          console.log('[ICE] 忽略 ICE restart 期间旧代次产生的 failed 事件:', reason);
          return;
        }
        if (isController && iceMode === 'auto' && !relayFallbackStarted && turnIceServers.length > 0) {
          void beginRelayFallback(reason);
          return;
        }
        if (!isController && iceMode === 'auto' && iceGeneration === 0 && turnIceServers.length > 0) {
          const waiting = document.getElementById('statsBar');
          if (waiting) waiting.innerText = 'P2P 直连未建立，等待对端切换中继...';
          return;
        }
        stopStatsPolling();
        clearDirectFallbackTimer();
        console.warn('[WebRTC] 连接中断或失败:', reason);
        const stats = document.getElementById('statsBar');
        if (stats) stats.innerText = '连接中断 (' + reason + ')';
        if (!iceDiagState.reported) {
          iceDiagState.reported = true;
          void reportIceDiagnostics('ICE/连接失败: ' + reason);
        }
        if (window.remoteAssistSession) {
          window.remoteAssistSession.disconnect('connection-failed');
        }
      }

      pc.oniceconnectionstatechange = () => {
        console.log('[WebRTC] ICE 状态变更为:', pc.iceConnectionState);
        const stats = document.getElementById('statsBar');
        if (pc.iceConnectionState === 'checking') {
          scheduleRelayFallback();
        } else if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
          notifyConnected();
          if (stats) stats.innerText = '已连接 ● 正在识别链路';
        } else if (pc.iceConnectionState === 'failed') {
          handleConnectionFailed('ICE 穿透失败');
        } else if (pc.iceConnectionState === 'disconnected') {
          if (stats) stats.innerText = '连接波动中...';
        }
      };

      pc.onconnectionstatechange = () => {
        console.log('[WebRTC] 连接状态变更为:', pc.connectionState);
        const stats = document.getElementById('statsBar');
        if (pc.connectionState === 'connected') {
          if (offerWaitTimer) {
            clearTimeout(offerWaitTimer);
            offerWaitTimer = null;
          }
          notifyConnected();
          if (stats) stats.innerText = '已连接 ● 正在识别链路';
        } else if (pc.connectionState === 'failed') {
          if (offerWaitTimer) {
            clearTimeout(offerWaitTimer);
            offerWaitTimer = null;
          }
          handleConnectionFailed('WebRTC 握手失败');
        } else if (pc.connectionState === 'disconnected') {
          if (stats) stats.innerText = '连接断开 (disconnected)';
        }
      };

      pc.onicecandidate = (event) => {
        if (event.candidate && window.remoteAssistSession) {
          recordObservedCandidate(observedLocalCandidates, event.candidate);
          console.log('[WebRTC] 本地候选者收集:', event.candidate.type, event.candidate.protocol, event.candidate.address || event.candidate.candidate);
          const cand = event.candidate.toJSON ? event.candidate.toJSON() : {
            candidate: event.candidate.candidate,
            sdpMid: event.candidate.sdpMid,
            sdpMLineIndex: event.candidate.sdpMLineIndex
          };
          sendIceSignal('ice-candidate', { candidate: cand });
        } else if (!event.candidate) {
          console.log('[WebRTC] 本地 ICE 候选者收集完成 (End-of-candidates)');
          sendIceSignal('ice-candidate', { candidate: null });
        }
      };

      pc.onicecandidateerror = (event) => {
        console.warn('[WebRTC] ICE 候选者错误:', event.url, event.errorCode, event.errorText);
        try {
          const key = String(event.url) + '|' + String(event.errorCode);
          if (!iceErrors.some(function (x) { return x.key === key; })) {
            iceErrors.push({ key: key, url: event.url, code: event.errorCode, text: event.errorText, address: event.address, port: event.port });
          }
        } catch (e) {}
      };

      if (isController) {
        try {
          pc.addTransceiver('video', { direction: 'recvonly' });
          preferHardwareH264();
        } catch (e) {
          console.warn('[WebRTC] addTransceiver warning:', e);
        }

        dataChannel = pc.createDataChannel('doujiao-input', { ordered: true });
        // 鼠标移动专用：不可靠无序，丢包不重传不阻塞后续坐标（消除队头阻塞）
        pointerChannel = pc.createDataChannel('doujiao-pointer', { ordered: false, maxRetransmits: 0 });
        pointerChannel.onopen = () => console.log('[WebRTC] 控制端 PointerChannel 打开');
        dataChannel.onopen = () => {
          console.log('[WebRTC] 控制端 DataChannel 打开');
          notifyConnected();
          // 通道就绪后同步一次当前画质档位与帧率
          control.bind(dataChannel)
          if (permission === 'control') sendRemoteCursorState(localCursorEnabled)
        };
        dataChannel.onclose=()=>control.close()
        dataChannel.onmessage = msg => {
          try {
            const data=JSON.parse(msg.data)
            if (control.receive(data) || data?.kind!=='control') return
            if (data.action==='cursor-sync' && localCursorEnabled) {
              const allowed=['none','default','text','pointer','wait','crosshair','ew-resize','ns-resize','nwse-resize','nesw-resize','move','not-allowed','progress']
              const video=document.getElementById('remoteVideo')
              if (video && allowed.includes(data.cursor)) video.style.cursor=data.cursor
            }
            if (data.action==='media-stats') {
              const report=senderMeasurements(data)
              Object.assign(metrics,report)
              Object.assign(lastEncodeStats,report)
            }
            if (typeof data.displayId==='string' && /^-?\d{1,15}$/.test(data.displayId)) {
              remoteDisplayId=data.displayId
              const badge=document.getElementById('displayBadge')
              if(badge){badge.hidden=false;badge.textContent='屏幕 '+remoteDisplayId}
            }
          } catch {}
        };

        // 新增：传输/聊天数据通道（与输入通道分离，避免大帧阻塞鼠标键盘事件）
        dataDataChannel = pc.createDataChannel('doujiao-data', { ordered: true });
        wireDataChannel(dataDataChannel);

        pc.ontrack = (event) => {
          console.log('[WebRTC] 接收到远端桌面流轨道, id:', event.track ? event.track.id : 'unknown');
          const video = document.getElementById('remoteVideo');
          // 尽量压小抖动缓冲，降低端到端延迟
          try {
            const receiver = event.receiver;
            if (receiver) {
              if ('playoutDelayHint' in receiver) receiver.playoutDelayHint = 0;
              if ('jitterBufferTarget' in receiver) receiver.jitterBufferTarget = 0;
            }
          } catch (e) {
            console.warn('[WebRTC] 设置低延迟抖动缓冲失败:', e);
          }
          if (video) {
            // 最低延迟渲染：禁用浏览器额外缓冲
            try {
              if ('latencyHint' in video) video.latencyHint = 0;
            } catch (e) {}
            if (event.streams && event.streams[0]) {
              video.srcObject = event.streams[0];
            } else if (event.track) {
              video.srcObject = new MediaStream([event.track]);
            }
            if (metrics.firstFrameMs == null) {
              const shown = () => { if (metrics.firstFrameMs == null) metrics.firstFrameMs=Math.round(performance.now()-connectStarted) }
              if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(shown)
              else video.addEventListener('playing',()=>requestAnimationFrame(shown),{once:true})
            }
            video.play().catch(e => console.warn('[WebRTC] 播放远端视频异常:', e));
            const stats = document.getElementById('statsBar');
            if (stats) stats.innerText = '桌面流已接入';
          }
          notifyConnected();
        };

        // 首代 Offer 只携带 host/STUN 候选；TURN 回退由 checking 计时器触发新的 ICE 代次。
        createAndSendOffer(false).catch(err => {
          console.error('[WebRTC] 生成 Offer 失败:', err);
        });

        setupControllerInput();
      } else {
        // 受控端：启动桌面屏幕流捕获（带超时重试）
        localStreamPromise = captureScreen();
        if (permission === 'control') window.remoteAssistSession.onInput?.(hint => {
          if (hint?.action !== 'keyboard-focus' || hint.displayId !== config.displayId ||
              dataChannel?.readyState !== 'open') return
          dataChannel.send(JSON.stringify(hint))
        })

        // 诊断看门狗：如果受控端就绪 15 秒内未收到任何 Offer 信令，输出明确诊断
        offerWaitTimer = setTimeout(() => {
          if (!pc || pc.remoteDescription) return;
          console.warn('[WebRTC] ⚠ 等待控制端 Offer 超时 (15s)，可能原因：控制端未创建会话窗口、信令在网关被拦截或对端离线');
          const status = document.getElementById('statsBar');
          if (status) status.innerText = '等待控制端发起协商超时...';
        }, 15000);

        pc.ondatachannel = (event) => {
          const channel = event.channel;
          // 不可靠鼠标移动通道：直接转发，不经过可靠通道
          if (channel.label === 'doujiao-pointer') {
            channel.onmessage = (msg) => {
              try {
                const data = JSON.parse(msg.data);
                if (permission==='control' && data.type==='pointer-move' && (!data.displayId || data.displayId===config.displayId)) {
                  window.remoteAssistSession.sendInput(data)
                }
              } catch {}
            };
            return;
          }
          // 传输/聊天通道按 label 分流，交由帧桥接处理
          if (channel.label === 'doujiao-data') {
            dataDataChannel = channel;
            wireDataChannel(channel);
            return;
          }
          if (channel.label!=='doujiao-input' || !channel.ordered) {channel.close();return}
          dataChannel=channel
          const opened=()=>{
            control.bind(channel)
            channel.send(JSON.stringify({kind:'control',action:'display',displayId:config.displayId,imeText:permission==='control'}))
            notifyConnected()
          }
          channel.onopen=opened
          if (channel.readyState==='open') opened()
          channel.onclose=()=>{if(dataChannel===channel)control.close()}
          channel.onmessage=msg=>{
            try {
              if (dataChannel!==channel) return
              const data=JSON.parse(msg.data)
              if (control.receive(data)) return
              if (data?.kind==='control') {
                if (data.action==='request-frame' && typeof config.displayId==='string' && data.displayId===config.displayId)
                  activeNative?.requestFrame()
                if (data.action==='set-remote-cursor') applyRemoteCursorHidden(data.hidden)
                if (data.action==='release-input' && permission==='control') window.remoteAssistSession.releaseInput(data.seq)
                return
              }
              if (permission==='control' && (!data.displayId || data.displayId===config.displayId)) window.remoteAssistSession.sendInput(data)
            } catch {}
          }
        }
      }

      window.remoteAssistSession.onSignal(async (sig) => {
        if (!pc || !sig) return;
        console.log('[WebRTC] 接收到信令:', sig.type);

        try {
          if (sig.type === 'offer' && !isController) {
            if (offerWaitTimer) {
              clearTimeout(offerWaitTimer);
              offerWaitTimer = null;
            }
            const incomingGeneration = getSignalGeneration(sig, iceGeneration);
            if (incomingGeneration < iceGeneration) {
              console.warn('[ICE] 忽略旧代次 Offer:', incomingGeneration, '<', iceGeneration);
              return;
            }
            if (iceMode === 'auto' && incomingGeneration === 0 && sig.icePhase === 'direct') {
              // Do this before setting the first remote description and gathering the answer.
              pc.setConfiguration(directRtcConfig);
              icePhase = 'direct';
            }
            const incomingPhase = sig.icePhase === 'relay-fallback' || incomingGeneration > 0 ? 'relay-fallback' : icePhase;
            if (incomingGeneration > iceGeneration) {
              iceGeneration = incomingGeneration;
              icePhase = incomingPhase;
              discardStaleCandidateQueues();
            }
            if (incomingPhase === 'relay-fallback' && iceMode !== 'direct-only') {
              relayFallbackStarted = true;
              iceRestartInProgress = true;
              icePhase = 'relay-fallback';
              clearDirectFallbackTimer();
              pc.setConfiguration(fullRtcConfig);
              const status = document.getElementById('statsBar');
              if (status) status.innerText = 'P2P 直连未建立，正在建立中继...';
            }
            if (localStreamPromise) {
              const stream = await withTimeout(localStreamPromise, CAPTURE_TIMEOUT_MS * CAPTURE_MAX_ATTEMPTS + 2000, null);
              if (!stream && window.remoteAssistSession) {
                console.error('[WebRTC] 受控端未能成功捕获屏幕流，取消会话');
                window.remoteAssistSession.disconnect('screen-capture-failed');
                return;
              }
            }
            await pc.setRemoteDescription(new RTCSessionDescription(sig.sdp));
            remoteDescriptionGeneration = iceGeneration;
            void flushCandidatesForGeneration(iceGeneration);

            // 确保视频 Transceiver 方向为 sendonly
            try {
              const transceivers = pc.getTransceivers ? pc.getTransceivers() : [];
              const videoTransceiver = transceivers.find(t =>
                (t.receiver && t.receiver.track && t.receiver.track.kind === 'video') ||
                (t.sender && t.sender.track && t.sender.track.kind === 'video')
              );
              if (videoTransceiver) {
                videoTransceiver.direction = 'sendonly';
              }
            } catch (e) {
              console.warn('[WebRTC] 设置视频 Transceiver 异常:', e);
            }

            preferHardwareH264();
            const answer = await pc.createAnswer();
            const mungedAnswer = { type: answer.type, sdp: mungeLowLatencySdp(answer.sdp) };
            await pc.setLocalDescription(mungedAnswer);

            const localDesc = pc.localDescription.toJSON ? pc.localDescription.toJSON() : {
              type: pc.localDescription.type,
              sdp: pc.localDescription.sdp
            };
            sendIceSignal('answer', { sdp: localDesc });
            iceRestartInProgress = false;
          } else if (sig.type === 'answer' && isController) {
            const incomingGeneration = getSignalGeneration(sig, iceGeneration);
            if (incomingGeneration < iceGeneration) {
              console.warn('[ICE] 忽略旧代次 Answer:', incomingGeneration, '<', iceGeneration);
              return;
            }
            if (incomingGeneration > iceGeneration) {
              console.warn('[ICE] 忽略超前代次 Answer:', incomingGeneration, '>', iceGeneration);
              return;
            }
            await pc.setRemoteDescription(new RTCSessionDescription(sig.sdp));
            remoteDescriptionGeneration = iceGeneration;
            await flushCandidatesForGeneration(iceGeneration);
            iceRestartInProgress = false;
          } else if (sig.type === 'ice-candidate' && Object.prototype.hasOwnProperty.call(sig, 'candidate')) {
            const incomingGeneration = getSignalGeneration(sig, iceGeneration);
            if (incomingGeneration < iceGeneration) {
              console.warn('[ICE] 忽略旧代次候选:', incomingGeneration, '<', iceGeneration);
              return;
            }
            if (incomingGeneration > iceGeneration) {
              queueCandidate(incomingGeneration, sig.candidate);
              return;
            }
            const isReady = remoteDescriptionGeneration === iceGeneration && pc.remoteDescription && pc.remoteDescription.type;
            if (isReady) {
              await safeAddIceCandidate(sig.candidate);
            } else {
              queueCandidate(incomingGeneration, sig.candidate);
            }
          }
        } catch (err) {
          console.error('[WebRTC] 处理信令异常:', sig.type, err);
          // offer/answer 是握手关键信令，处理失败会永久卡在 connecting，直接失败退出
          if ((sig.type === 'offer' || sig.type === 'answer') && window.remoteAssistSession) {
            window.remoteAssistSession.disconnect('handshake-error');
          }
        }
      });
    }

    function setupControllerInput() {
      const video = document.getElementById('remoteVideo');
      const disconnectBtn = document.getElementById('disconnectBtn');
      if (disconnectBtn) {
        disconnectBtn.addEventListener('click', () => {
          window.remoteAssistSession.disconnect('user-clicked');
        });
      }

      const qualitySelect = document.getElementById('qualitySelect');
      if (qualitySelect) {
        qualitySelect.value = desiredQuality;
        qualitySelect.addEventListener('change', () => {
          const value = qualitySelect.value;
          // 立即给出「切换中」反馈，并记录待确认档位（受控端回执前一直等待）
          const status=document.getElementById('qualityStatus')
          if(status) {status.dataset.profileStatus='pending';status.textContent='切换中...'}
          desiredQuality=value
          control.request(desiredQuality,desiredFps)
        })
      }
      const fpsSelect=document.getElementById('fpsSelect')
      if(fpsSelect) {
        fpsSelect.value=String(desiredFps)
        fpsSelect.addEventListener('change',()=>{
          const status=document.getElementById('fpsStatus')
          const qualityStatus=document.getElementById('qualityStatus')
          if (qualityStatus) qualityStatus.dataset.profileStatus='pending'
          if(status) status.textContent='切换中...'
          desiredFps=Number(fpsSelect.value)
          window.remoteAssistSession.setPreferredFps?.(desiredFps)
          control.request(desiredQuality,desiredFps)
        })
      }
      document.getElementById('exportDiagnostics')?.addEventListener('click',()=>{
        const blob=new Blob([JSON.stringify(redactDiagnostics({...metrics,...lastEncodeStats}),null,2)],{type:'application/json'})
        const href=URL.createObjectURL(blob), a=document.createElement('a')
        a.href=href;a.download='doujiao-remote-diagnostics.json';a.click()
        setTimeout(()=>URL.revokeObjectURL(href),1000)
      })
      setupFullscreen();

      // 传输/聊天面板：仅查看会话隐藏发送入口；打开接收文件夹保持可用
      const transferApi = window.remoteAssistSession ? window.remoteAssistSession.transfer : null;
      const chatLog = document.getElementById('chatLog');
      // 初始化时若传输通道已打开，主动补正就绪态
      if (dataDataChannel && dataDataChannel.readyState === 'open') {
        setTransferReady(true);
      }
      if (transferApi) {
        // 仅当拥有控制权限时才接线「发送文件」与聊天输入；仅查看会话下不注册
        if (permission === 'control') {
          const sendFilesBtn = document.getElementById('sendFilesBtn');
          if (sendFilesBtn) {
            sendFilesBtn.addEventListener('click', () => {
              // 再次确认通道就绪态，如果已处于 open 态则纠偏并放行
              const isOpen = Boolean(dataDataChannel && dataDataChannel.readyState === 'open');
              if (!isOpen) {
                const status = document.getElementById('transferStatus');
                if (status) status.textContent = '传输通道未建立，无法发送文件';
                return;
              }
              setTransferReady(true);
              transferApi.requestSendFiles();
            });
          }
          const chatInput = document.getElementById('chatInput');
          if (chatInput) {
            chatInput.addEventListener('keydown', (e) => {
              if (e.key === 'Enter' && chatInput.value.trim()) {
                transferApi.sendChat(chatInput.value.trim());
                appendChat('我: ' + chatInput.value.trim());
                chatInput.value = '';
              }
            });
          }
        }
        const openFolderBtn = document.getElementById('openFolderBtn');
        if (openFolderBtn) {
          openFolderBtn.addEventListener('click', () => transferApi.openReceiveFolder());
        }
        transferApi.onState((state) => {
          const status = document.getElementById('transferStatus');
          if (status) {
            status.style.color = '';
            if (state.status === 'done') {
              if (state.direction === 'outgoing') {
                status.textContent = '已成功发送到对方电脑 (对方保存在「下载/豆角远程传输」)';
                status.style.color = '#4ade80';
              } else {
                status.textContent = '已接收文件 (保存在本机的「下载/豆角远程传输」)';
                status.style.color = '#4ade80';
              }
            } else if (state.status === 'active' || state.status === 'pending') {
              const total = state.totalBytes || 0;
              const transferred = state.transferredBytes || 0;
              const pct = total > 0 ? Math.round((transferred / total) * 100) : 0;
              status.textContent = (state.direction === 'outgoing' ? '正在发送: ' : '正在接收: ') + pct + '% (' + transferred + '/' + total + ')';
            } else if (state.status === 'failed') {
              status.textContent = '传输失败: ' + (state.message || '未知错误');
              status.style.color = '#f87171';
            } else if (state.status === 'rejected') {
              status.textContent = '对方拒绝了文件传输: ' + (state.message || '');
              status.style.color = '#f87171';
            } else if (state.status === 'cancelled') {
              status.textContent = '文件传输已取消';
              status.style.color = '#94a3b8';
            } else {
              status.textContent = (state.direction === 'outgoing' ? '发送 ' : '接收 ') + state.status;
            }
          }
        });
        // 主进程发送失败（如无可用传输通道）时，把错误显示到状态栏
        transferApi.onError((msg) => {
          const s = document.getElementById('transferStatus');
          if (s) {
            s.textContent = '发送失败: ' + msg;
            s.style.color = '#f87171';
          }
        });
        transferApi.onChat((text) => appendChat('对方: ' + text));
        // 主进程文件选择结果回执（仅作 UI 反馈）
        transferApi.onPickResult((paths) => {
          const status = document.getElementById('transferStatus');
          if (status && paths && paths.length) {
            status.textContent = '已选择 ' + paths.length + ' 个文件';
          }
        });
      }
      function appendChat(line) {
        if (!chatLog) return;
        chatLog.textContent = line;
        chatLog.title = line;
      }

      if (permission !== 'control' || !video) return;

      // 控制端默认启用 0ms 即时本地光标，配合 DXGI 纯净流与远端光标形状同步，彻底消除双光标重影
      const cursorBtn = document.getElementById('cursorModeBtn');
      video.style.cursor = 'default';
      localCursorEnabled = true;
      if (cursorBtn) {
        cursorBtn.textContent = '光标: 本地';
        cursorBtn.style.background = '#0284c7';
        cursorBtn.addEventListener('click', () => {
          localCursorEnabled = !localCursorEnabled;
          video.style.cursor = localCursorEnabled ? 'default' : 'none';
          cursorBtn.textContent = localCursorEnabled ? '光标: 本地' : '光标: 隐藏';
          sendRemoteCursorState(localCursorEnabled);
          cursorBtn.style.background = localCursorEnabled ? '#0284c7' : '#334155';
          cursorBtn.title = localCursorEnabled
            ? '当前为 本地光标(动态形状同步)，点击隐藏'
            : '当前已隐藏光标，点击开启 本地光标';
        });
      }

      // 精确坐标换算：消除 object-fit: contain 上下/左右黑边带来的非线性拉伸与偏差
      function getNormalizedCoords(e) {
        const rect = video.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return null;

        const vWidth = video.videoWidth;
        const vHeight = video.videoHeight;

        let renderWidth = rect.width;
        let renderHeight = rect.height;
        let offsetX = 0;
        let offsetY = 0;

        if (vWidth > 0 && vHeight > 0) {
          const videoRatio = vWidth / vHeight;
          const containerRatio = rect.width / rect.height;

          if (containerRatio > videoRatio) {
            // 左右留黑边 (Pillarbox)
            renderHeight = rect.height;
            renderWidth = renderHeight * videoRatio;
            offsetX = (rect.width - renderWidth) / 2;
          } else {
            // 上下留黑边 (Letterbox)
            renderWidth = rect.width;
            renderHeight = renderWidth / videoRatio;
            offsetY = (rect.height - renderHeight) / 2;
          }
        }

        const clientX = e.clientX - rect.left - offsetX;
        const clientY = e.clientY - rect.top - offsetY;

        const normX = Math.max(0, Math.min(1, clientX / renderWidth));
        const normY = Math.max(0, Math.min(1, clientY / renderHeight));

        return { normX, normY };
      }

      function sendMotion(evt) {
        interaction()
        const channel = pointerChannel?.readyState === 'open' ? pointerChannel : dataChannel
        // An overloaded pointer stream may lose positions. Preserve the latest for the next drain.
        if (!channel || channel.readyState!=='open') return
        if (channel.bufferedAmount>16384) {
          pendingPointerMove={normX:evt.x,normY:evt.y}
          if (!pointerThrottleTimer) pointerThrottleTimer=setTimeout(()=>{pointerThrottleTimer=null;flushPointerMove()},8)
          return
        }
        channel.send(JSON.stringify({...evt,displayId:remoteDisplayId}))
      }

      function sendReliableInput(evt) {
        interaction()
        if (dataChannel && dataChannel.readyState==='open') dataChannel.send(JSON.stringify({...evt,displayId:remoteDisplayId}))
      }

      function flushPointerMove() {
        if (!pendingPointerMove) return;
        const coords = pendingPointerMove;
        pendingPointerMove = null;
        lastPointerSendTime = performance.now();
        const evt = {
          type: 'pointer-move',
          seq: seq++,
          x: coords.normX,
          y: coords.normY
        };
        sendMotion(evt);
      }

      function sendPointerMove(coords) {
        const now = performance.now();
        const elapsed = now - lastPointerSendTime;

        if (elapsed >= 8) {
          // 距上次已超过 8ms：立即发送（首帧 0ms 延迟）
          if (pointerThrottleTimer) {
            clearTimeout(pointerThrottleTimer);
            pointerThrottleTimer = null;
          }
          pendingPointerMove = null;
          lastPointerSendTime = now;
          const evt = {
            type: 'pointer-move',
            seq: seq++,
            x: coords.normX,
            y: coords.normY
          };
          sendMotion(evt);
        } else {
          // 8ms 内高频移动：保留最新坐标，满 8ms 触发冲刷（最高 125Hz 顺滑传输）
          pendingPointerMove = coords;
          if (!pointerThrottleTimer) {
            pointerThrottleTimer = setTimeout(() => {
              pointerThrottleTimer = null;
              flushPointerMove();
            }, Math.max(1, 8 - elapsed));
          }
        }
      }

      video.addEventListener('mousemove', (e) => {
        const coords = getNormalizedCoords(e);
        if (!coords) return;
        sendPointerMove(coords);
      });

      const pressedButtons=new Set()
      function pointerButton(e,pressed) {
        const button = ['left','middle','right'][e.button]
        if(!button || (!pressed && !pressedButtons.has(button))) return
        const coords = getNormalizedCoords(e)
        if(!coords) return
        if(pressed) pressedButtons.add(button)
        else pressedButtons.delete(button)
        pendingPointerMove=null
        sendReliableInput({type:'pointer-button',seq:seq++,button,pressed,x:coords.normX,y:coords.normY})
      }
      video.addEventListener('mousedown',e=>pointerButton(e,true))
      window.addEventListener('mouseup',e=>pointerButton(e,false))
      function releaseInputs() {
        clearTimeout(pointerThrottleTimer);pointerThrottleTimer=null;pendingPointerMove=null
        pressedButtons.clear()
        sendReliableInput({kind:'control',action:'release-input',seq:seq++})
      }
      window.addEventListener('blur',releaseInputs)
      document.addEventListener('focusin',e=>{if(e.target?.closest?.('input,textarea,select,button,[contenteditable=true]'))releaseInputs()})
      document.addEventListener('visibilitychange',()=>{if(document.hidden)releaseInputs()})

      video.addEventListener('wheel', (e) => {
        e.preventDefault();
        const coords = getNormalizedCoords(e);
        if (!coords) return;
        pendingPointerMove = null;
        const evt = {
          type: 'wheel',
          seq: seq++,
          x: coords.normX,
          y: coords.normY,
          deltaX: e.deltaX,
          deltaY: e.deltaY
        };
        sendReliableInput(evt);
      }, { passive: false });

      video.addEventListener('contextmenu', (e) => e.preventDefault());

      window.addEventListener('keydown', (e) => {
        if (e.target?.closest?.('input,textarea,select,button,[contenteditable=true]') || ['F11','Escape'].includes(e.code)) return
        const evt = {
          type: 'key',
          seq: seq++,
          code: e.code,
          pressed: true,
          modifiers: [
            e.ctrlKey && 'Control',
            e.shiftKey && 'Shift',
            e.altKey && 'Alt'
          ].filter(Boolean)
        };
        sendReliableInput(evt);
      });

      window.addEventListener('keyup', (e) => {
        if (e.target?.closest?.('input,textarea,select,button,[contenteditable=true]') || ['F11','Escape'].includes(e.code)) return
        const evt = {
          type: 'key',
          seq: seq++,
          code: e.code,
          pressed: false,
          modifiers: []
        };
        sendReliableInput(evt);
      });
    }

    // 剪贴板同步指示灯：初始文案由主进程注入；应用远端剪贴板时短暂闪烁提示
    function setupClipboardBadge() {
      const badge = document.querySelector(isController ? '.controller-ui [data-clipboard]' : '.controlled-ui [data-clipboard]');
      if (!badge) return;
      const baseText = clipboardEnabled ? '剪贴板同步中' : '剪贴板同步关闭';
      const baseColor = '#0ea5e9';
      badge.textContent = baseText;
      const api = window.remoteAssistSession ? window.remoteAssistSession.transfer : null;
      if (api && typeof api.onClipboardApplied === 'function') {
        api.onClipboardApplied(() => {
          badge.textContent = '剪贴板已同步';
          badge.style.background = '#10b981';
          setTimeout(() => {
            badge.textContent = baseText;
            badge.style.background = baseColor;
          }, 1500);
        });
      }
    }

    if (window.remoteAssistSession) {
      initWebRTC();
    }
    setupClipboardBadge();
    function dispose() {
      if (disposed) return
      disposed=true
      control.close()
      activeNative?.stop()
      localVideoTrack?.stop()
      clearTimeout(pointerThrottleTimer)
      stopStatsPolling()
      clearDirectFallbackTimer()
      clearTimeout(offerWaitTimer)
      transferUnsubscribe?.()
      pc?.close()
    }
    window.addEventListener('pagehide',dispose,{once:true})
    return {checkConnectionMode,dispose,diagnostics:()=>redactDiagnostics({...metrics,...lastEncodeStats})}
}
