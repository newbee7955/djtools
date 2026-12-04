/**
 * 远程协助核心服务 (Remote Assist Service)
 * 管理设备身份、WSS 信令调度、会话生命周期与权限约束
 */

import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import os from 'node:os'
import path from 'node:path'
import {
  canTransition,
  formatDeviceCode,
  isValidDeviceCode,
  normalizeDeviceCode,
  normalizePermission,
  parseInputEvent,
  type RemoteAssistDeviceInfo,
  type RemoteAssistEvent,
  type RemoteAssistInputEvent,
  type RemoteAssistPermission,
  type RemoteAssistSessionPhase,
  type RemoteAssistSessionStatus,
  type RemoteAssistSignalEnvelope
} from './remote-assist-contract.ts'
import {
  DeviceIdentityStore,
  type DeviceIdentity
} from './device-identity-store.ts'
import { readSessionGrant, transferPolicy, type SessionGrant } from './session-grant.ts'
import { SignalingClient, resolveSignalingEdit } from './signaling-client.ts'
import { RemoteInputHelper } from './remote-input-helper.ts'
import { AccountClient } from './account-client.ts'
import { InputSeqDedupe } from './input-seq-dedupe.ts'
import {
  buildIceServers,
  parseIceUrlHostPort,
  probeStunReachable,
  udpStunEndpoint,
  type TurnConfig
} from './ice-probe.ts'

export interface RemoteAssistServiceOptions {
  identityStore?: DeviceIdentityStore
  signalingClient?: SignalingClient
  inputHelper?: RemoteInputHelper
  displayName?: string
  handshakeTimeoutMs?: number
}

interface PendingIncomingRequest {
  requestId: string
  sessionId: string
  fromDeviceCode: string
  fromDisplayName: string
  permission: RemoteAssistPermission
  safetyCode: string
  providedSafetyCode?: string
  safetyCodeMatched?: boolean
  nonce: string
  timestamp: number
}

export class RemoteAssistService {
  readonly account: AccountClient
  private identityStore: DeviceIdentityStore
  private signalingClient: SignalingClient
  private inputHelper?: RemoteInputHelper
  private displayName: string
  private identity: DeviceIdentity | null = null
  private emitter = new EventEmitter()

  private state: RemoteAssistSessionStatus = {
    sessionId: '',
    role: 'controlled',
    phase: 'idle',
    permission: 'view',
    peerDeviceCode: ''
  }

  private initializePromise?: Promise<void>
  private sessionGrant?: SessionGrant
  private approving = false
  private disconnecting = false
  private pendingRequest: PendingIncomingRequest | null = null

  private inputWindowStartedAt = 0
  private inputWindowCount = 0
  private revokedInputSession = ''
  private inputSeqDedupe = new InputSeqDedupe()
  private pendingMove?: Extract<RemoteAssistInputEvent,{type:'pointer-move'}>
  private moveTimer?: ReturnType<typeof setTimeout>
  private heldInputs = new Set<string>()
  private localOverrideSubscribed = false
  private handshakeTimer: any = null
  private handshakeTimeoutMs: number
  private consentTimer: any = null
  private requestTimer: any = null

  private udpReachability = new Map<string, boolean>()
  private probeGeneration = 0

  private static readonly MAX_INPUT_EVENTS_PER_SECOND = 200
  private static readonly DEFAULT_HANDSHAKE_TIMEOUT_MS = 30000

  private static instance: RemoteAssistService | null = null

  public static getInstance(): RemoteAssistService {
    if (!RemoteAssistService.instance) {
      let storagePath: string | undefined
      try {
        const { app } = require('electron')
        if (app && typeof app.getPath === 'function') {
          storagePath = path.join(app.getPath('userData'), 'remote-assist-identity.json')
        }
      } catch {}

      RemoteAssistService.instance = new RemoteAssistService({
        identityStore: new DeviceIdentityStore({ storagePath }),
        inputHelper: new RemoteInputHelper()
      })
      RemoteAssistService.instance.initialize().catch((err) => {
        console.error('[RemoteAssistService] 初始化异常:', err)
      })
    }
    return RemoteAssistService.instance
  }

  constructor(options: RemoteAssistServiceOptions = {}) {
    this.identityStore = options.identityStore || new DeviceIdentityStore()
    this.signalingClient = options.signalingClient || new SignalingClient()
    this.inputHelper = options.inputHelper
    this.displayName = options.displayName || os.hostname() || 'Doujiao Device'
    this.account = new AccountClient({ getSignalUrl: () => this.signalingClient.getSignalingUrl(), store: this.identityStore, displayName: this.displayName })
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? RemoteAssistService.DEFAULT_HANDSHAKE_TIMEOUT_MS
  }

  public initialize(): Promise<void> {
    return this.initializePromise ??= this.initializeOnce().catch(error => { this.initializePromise = undefined; throw error })
  }

  private async initializeOnce(): Promise<void> {
    const storedUrl = this.identityStore.getSignalingUrl()
    this.identity = await this.identityStore.getOrCreate()
    this.signalingClient.setIdentity(this.identity, this.displayName)
    this.inputHelper?.onUnavailable?.(() => this.inputUnavailable())

    if (this.inputHelper && !this.localOverrideSubscribed && typeof this.inputHelper.onOverride === 'function') {
      this.localOverrideSubscribed = true
      this.inputHelper.onOverride(() => {
        this.clearPendingInput()
        if (this.state.role === 'controlled' && this.state.phase === 'connected') void this.disconnect('local-override')
        this.emitter.emit('event', {
          type: 'local-override',
          at: Date.now()
        } as RemoteAssistEvent)
      })
    }

    this.signalingClient.onStatus((status) => {
      this.emitter.emit('event', {
        type: 'signaling-status',
        status
      } as RemoteAssistEvent)
    })

    this.signalingClient.onMessage((envelope) => {
      this.handleIncomingSignal(envelope)
    })

    // 信令下发/续期 TURN 配置后，主动探测 TURN UDP 端点与兜底 STUN，供 ICE 列表过滤与诊断
    this.signalingClient.onTurn((cfg) => {
      void this.verifyRelayReachability(cfg)
    })

    // 自动连接公网信令网关
    void (storedUrl ? this.signalingClient.setSignalingUrl(storedUrl) : this.signalingClient.connect()).catch((err) => {
      console.warn('[RemoteAssistService] 初始连接信令服务失败，将自动重试:', err)
    })
  }

  public async getDeviceInfo(): Promise<RemoteAssistDeviceInfo> {
    if (!this.identity) {
      await this.initialize()
    } else if (this.signalingClient.getStatus() === 'disconnected') {
      void this.signalingClient.connect().catch(() => {})
    }

    return {
      deviceCode: this.identity?.deviceCode || '',
      rawDeviceId: this.identity?.rawDeviceId || '',
      displayName: this.displayName,
      signalingStatus: this.signalingClient.getStatus(),
      signalingUrl: this.signalingClient.getSignalingUrl().split('?')[0],
      preferredFps: this.getPreferredFps()
    }
  }

  public getPreferredFps(): number {
    return this.identityStore.getPreferredFps()
  }

  public setPreferredFps(fps: number): boolean {
    this.identityStore.setPreferredFps(fps)
    return true
  }

  public refreshSafetyCode(): string {
    return this.identityStore.refreshSafetyCode()
  }

  public pairingDisplay(refresh: boolean) {
    if (this.state.phase !== 'idle' || this.pendingRequest) return null
    return this.identityStore.pairingDisplay(refresh)
  }

  public async setSignalingUrl(url: string, clearSavedToken = false): Promise<boolean> {
    if (this.state.phase !== 'idle') throw new Error('请先结束当前会话')
    const normalized = resolveSignalingEdit(url, this.signalingClient.getSignalingUrl(), clearSavedToken)
    await this.signalingClient.setSignalingUrl(normalized)
    this.identityStore.setSignalingUrl(normalized)
    return true
  }

  public getSessionGrant(sessionId: string): SessionGrant | undefined {
    if (sessionId !== this.state.sessionId || !this.sessionGrant) return undefined
    return structuredClone(this.sessionGrant)
  }

  public getState(): RemoteAssistSessionStatus {
    return { ...this.state }
  }

  public getPendingRequest(): PendingIncomingRequest | null {
    return this.pendingRequest ? { ...this.pendingRequest } : null
  }

  public testSetState(partial: Partial<RemoteAssistSessionStatus>): void {
    this.state = {
      ...this.state,
      ...partial
    }
    this.emitter.emit('event', {
      type: 'session-state',
      status: this.getState()
    } as RemoteAssistEvent)
  }

  private setState(phase: RemoteAssistSessionPhase, updates: Partial<RemoteAssistSessionStatus> = {}): void {
    if (this.state.phase !== phase && !canTransition(this.state.phase, phase)) {
      console.warn(`[RemoteAssistService] 非法状态跃迁: ${this.state.phase} -> ${phase}`)
      return
    }

    const previousPhase = this.state.phase

    this.state = {
      ...this.state,
      ...updates,
      phase
    }

    this.emitter.emit('event', {
      type: 'session-state',
      status: this.getState()
    } as RemoteAssistEvent)

    if (phase === 'connecting' && previousPhase !== 'connecting') {
      this.startHandshakeTimeout()
    } else if (phase !== 'connecting') {
      this.clearHandshakeTimeout()
    }
  }

  private async verifyRelayReachability(cfg: TurnConfig | null): Promise<void> {
    const generation = ++this.probeGeneration
    this.udpReachability.clear()
    const endpoints = new Set(cfg?.urls.map(udpStunEndpoint))
    await Promise.all([...endpoints].map(async (endpoint) => {
      if (!endpoint) return
      const address = parseIceUrlHostPort(endpoint)
      if (!address) return
      const reachable = await probeStunReachable(address.host, address.port)
      if (this.probeGeneration === generation) this.udpReachability.set(endpoint, reachable)
    }))
  }

  /**
   * 进入 WebRTC 握手后启动总超时，避免 offer/answer/ICE 丢包或捕获挂起导致永久卡在 connecting
   */
  private startHandshakeTimeout(): void {
    this.clearHandshakeTimeout()
    this.handshakeTimer = setTimeout(() => {
      this.handshakeTimer = null
      if (this.state.phase !== 'connecting') return
      const turn = this.signalingClient.getTurnConfig()
      const results = [...this.udpReachability.values()]
      let relayStatusText: string
      if (!turn) {
        relayStatusText = '未下发 TURN'
      } else if (results.length && !results.some(Boolean)) {
        relayStatusText = 'TURN UDP 端点无响应（仍保留 TCP/TLS 中继）'
      } else if (results.some(Boolean)) {
        relayStatusText = 'TURN UDP 端点可达（中继分配由 ICE 验证）'
      } else {
        relayStatusText = 'TURN UDP 端点探测中'
      }
      console.warn(
        `[RemoteAssistService] WebRTC 握手超时 (${this.handshakeTimeoutMs}ms)，主动断开。` +
          `中继状态: ${relayStatusText}`
      )
      void this.disconnect('handshake-timeout')
    }, this.handshakeTimeoutMs)
    if (this.handshakeTimer?.unref) {
      this.handshakeTimer.unref()
    }
  }

  private clearHandshakeTimeout(): void {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer)
      this.handshakeTimer = null
    }
  }

  private startConsentTimeout(): void {
    this.clearConsentTimeout()
    this.consentTimer = setTimeout(() => {
      if (this.state.phase === 'awaiting-consent') {
        console.log('[RemoteAssistService] 等待用户授权超时 (60s)，自动取消并重置为 idle')
        this.pendingRequest = null
        this.setState('idle', { sessionId: '', peerDeviceCode: '' })
        this.emitter.emit('event', {
          type: 'session-ended',
          sessionId: '',
          reason: 'consent-timeout'
        } as RemoteAssistEvent)
      }
    }, 60000)
    if (this.consentTimer?.unref) {
      this.consentTimer.unref()
    }
  }

  private clearConsentTimeout(): void {
    if (this.consentTimer) {
      clearTimeout(this.consentTimer)
      this.consentTimer = null
    }
  }

  private startRequestTimeout(): void {
    this.clearRequestTimeout()
    this.requestTimer = setTimeout(() => {
      if (this.state.phase === 'requesting') {
        console.log('[RemoteAssistService] 请求对方协助超时 (45s)，自动重置为 idle')
        const currentSid = this.state.sessionId
        this.setState('idle', { sessionId: '', peerDeviceCode: '' })
        this.emitter.emit('event', {
          type: 'session-ended',
          sessionId: currentSid,
          reason: 'request-timeout'
        } as RemoteAssistEvent)
      }
    }, 45000)
    if (this.requestTimer?.unref) {
      this.requestTimer.unref()
    }
  }

  private clearRequestTimeout(): void {
    if (this.requestTimer) {
      clearTimeout(this.requestTimer)
      this.requestTimer = null
    }
  }

  public async requestSession(
    targetDeviceCode: string,
    permission: RemoteAssistPermission,
    targetSafetyCode?: string,
    grant?: SessionGrant
  ): Promise<RemoteAssistSessionStatus> {
    await this.initialize()
    if (this.state.phase !== 'idle' || this.disconnecting || this.approving) throw new Error('已有远控会话或请求正在进行')
    if (!isValidDeviceCode(targetDeviceCode) || normalizeDeviceCode(targetDeviceCode) === normalizeDeviceCode(this.identity?.deviceCode || '')) throw new Error('无效的对端设备代码')
    if (targetSafetyCode && !/^\d{6}$/.test(targetSafetyCode)) throw new Error('配对码应为六位数字')
    this.sessionGrant = grant ?? { permission, incoming: transferPolicy(), outgoing: transferPolicy() }
    this.signalingClient.clearOutboundQueue()
    const formattedTarget = formatDeviceCode(targetDeviceCode)
    const sessionId = `s_${crypto.randomUUID()}`
    const nonce = crypto.randomBytes(16).toString('hex')
    const now = Date.now()

    const cleanSafetyCode = (targetSafetyCode || '').trim()
    const requestedPermission = normalizePermission(permission)

    this.setState('requesting', {
      sessionId,
      role: 'controller',
      permission: requestedPermission,
      peerDeviceCode: formattedTarget,
      startedAt: now
    })

    this.signalingClient.sendSignal('session-request', formattedTarget, {
      sessionId,
      fromDisplayName: this.displayName,
      permission: requestedPermission,
      pairingProof: cleanSafetyCode ? this.pairingProof(cleanSafetyCode, this.identity!.deviceCode, formattedTarget, sessionId, nonce) : undefined,
      nonce,
      timestamp: now
    })

    this.startRequestTimeout()

    return this.getState()
  }

  private pairingProof(code: string, from: string, to: string, sessionId: string, nonce: string): string {
    return crypto.createHmac('sha256', code).update(JSON.stringify(['pair-v2', normalizeDeviceCode(from), normalizeDeviceCode(to), sessionId, nonce])).digest('hex')
  }

  public async respondToSession(requestId: string, decision: 'view' | 'control' | 'deny', grant?: SessionGrant): Promise<boolean> {
    const pending = this.pendingRequest
    if (!pending || pending.requestId !== requestId || this.state.phase !== 'awaiting-consent' || this.approving) return false
    const { sessionId, fromDeviceCode } = pending
    const deny = () => {
      this.clearConsentTimeout()
      this.signalingClient.sendSignal('session-response', fromDeviceCode, { sessionId, accepted: false })
      this.pendingRequest = null
      this.setState('idle', { sessionId: '', peerDeviceCode: '' })
    }
    if (decision === 'deny' || !grant?.approvedDisplayId) { deny(); return decision === 'deny' }
    if (pending.safetyCodeMatched && !this.identityStore.consumeSafetyCode(pending.safetyCode)) { deny(); return false }
    const permission = pending.permission === 'control' && decision === 'control' && grant.permission === 'control' ? 'control' : 'view'
    this.approving = true
    try {
      if (permission === 'control') {
        if (!this.inputHelper) throw new Error('当前平台无法提供键鼠控制')
        await this.inputHelper.start(crypto.randomBytes(32).toString('hex'))
      }
      if (this.pendingRequest !== pending || this.state.phase !== 'awaiting-consent') {
        if (permission === 'control') await this.inputHelper?.stop()
        return false
      }
      this.clearConsentTimeout()
      this.sessionGrant = { ...grant, permission }
      this.pendingRequest = null
      this.setState('connecting', { sessionId, role: 'controlled', permission, peerDeviceCode: fromDeviceCode })
      this.signalingClient.sendSignal('session-response', fromDeviceCode, { sessionId, accepted: true, permission })
      return true
    } catch {
      if (this.pendingRequest === pending) deny()
      return false
    } finally { this.approving = false }
  }

  public handleRemoteInput(rawEvent: unknown): void {
    if (this.state.phase !== 'connected' || this.state.role !== 'controlled') {
      return
    }

    if (this.state.permission === 'view') {
      throw new Error('[Security] 当前会话为 view-only 仅查看模式，严禁注入键盘与鼠标输入')
    }

    const event: RemoteAssistInputEvent = parseInputEvent(rawEvent)

    const positionedWheel = event.type === 'wheel' && event.x !== undefined
    if (event.sessionId === this.revokedInputSession || event.sessionId !== this.state.sessionId ||
        this.inputSeqDedupe.isDuplicate(event.type, event.seq, positionedWheel)) return
    if (event.type === 'pointer-move') {
      this.pendingMove = event
      if (!this.moveTimer) this.moveTimer = setTimeout(() => {
        const move = this.pendingMove
        this.moveTimer = undefined
        this.pendingMove = undefined
        if (move && this.state.phase === 'connected' && this.state.sessionId === move.sessionId) this.sendNativeInput(move)
      }, 8)
      return
    }
    const key = event.type === 'key' ? event.code : event.type === 'pointer-button' ? event.button : undefined
    const releasing = key && 'pressed' in event && !event.pressed && this.heldInputs.has(key)
    if (!releasing && !this.allowInputEvent()) return
    if ((event.type === 'pointer-button' || positionedWheel) && this.pendingMove && this.pendingMove.seq <= event.seq) {
      // Legacy clicks borrow the preceding motion. A positioned wheel or click carries its own target.
      if (event.type === 'pointer-button' && event.x === undefined) {
        event.x = this.pendingMove.x
        event.y = this.pendingMove.y
      }
      this.pendingMove = undefined
    }
    if (key && 'pressed' in event) {
      if (event.pressed) this.heldInputs.add(key)
      else this.heldInputs.delete(key)
    }
    this.sendNativeInput(event)
  }

  private sendNativeInput(event: RemoteAssistInputEvent): void {
    try { this.inputHelper?.send(event) }
    catch { this.inputUnavailable() }
  }

  private inputUnavailable(): void {
    if (this.state.role === 'controlled' && this.state.permission === 'control' && this.state.phase !== 'idle') {
      void this.disconnect('input-helper-unavailable')
    }
  }

  public setInputDisplay(point:{x:number;y:number} | null):void {
    if (point) this.revokedInputSession = ''
    else this.revokedInputSession = this.state.sessionId
    this.inputHelper?.setDisplay?.(point)
    if (!point) this.clearPendingInput()
  }

  public releaseRemoteInput(seq:number):void {
    if (this.state.phase !== 'connected' || this.state.role !== 'controlled' || this.state.permission !== 'control' ||
        !Number.isSafeInteger(seq) || seq<0 || this.inputSeqDedupe.isDuplicate('pointer-button',seq)) return
    this.clearPendingInput()
    void this.inputHelper?.releaseAll()
  }

  private clearPendingInput():void {
    clearTimeout(this.moveTimer)
    this.moveTimer = undefined
    this.pendingMove = undefined
    this.heldInputs.clear()
  }

  public setRemoteCursorHidden(hidden: boolean): void {
    if (this.inputHelper && this.inputHelper.isStarted()) {
      this.inputHelper.setCursorHidden(hidden)
    }
  }

  /**
   * 每秒输入事件限流，防止恶意控制端洪泛输入注入 (DoS)
   */
  private allowInputEvent(): boolean {
    const now = Date.now()
    if (now - this.inputWindowStartedAt >= 1000) {
      this.inputWindowStartedAt = now
      this.inputWindowCount = 0
    }
    this.inputWindowCount++
    if (this.inputWindowCount > RemoteAssistService.MAX_INPUT_EVENTS_PER_SECOND) {
      if (this.inputWindowCount === RemoteAssistService.MAX_INPUT_EVENTS_PER_SECOND + 1) {
        console.warn('[Security] 远程输入速率超限，已开始丢弃多余事件')
      }
      return false
    }
    return true
  }

  /**
   * 校验入站信令确实来自当前会话对端设备
   */
  private isFromCurrentPeer(envelope: RemoteAssistSignalEnvelope): boolean {
    if (!this.state.peerDeviceCode) return false
    return normalizeDeviceCode(envelope.from) === normalizeDeviceCode(this.state.peerDeviceCode)
  }

  /**
   * 校验入站信令携带的 sessionId 与当前活跃会话一致
   */
  private isEnvelopeForCurrentSession(envelope: RemoteAssistSignalEnvelope): boolean {
    const sid = envelope.payload?.sessionId
    return typeof sid === 'string' && sid.length > 0 && sid === this.state.sessionId
  }

  public async disconnect(reason: string = 'user-initiated'): Promise<boolean> {
    if (this.disconnecting) return false
    this.disconnecting = true
    const { peerDeviceCode, sessionId } = this.state
    this.revokedInputSession = sessionId
    this.pendingRequest = null
    this.sessionGrant = undefined
    this.clearPendingInput()
    this.clearHandshakeTimeout()
    this.clearConsentTimeout()
    this.clearRequestTimeout()

    if (peerDeviceCode && this.state.phase !== 'idle') {
      this.signalingClient.sendSignal('disconnect', peerDeviceCode, {
        sessionId,
        reason
      })
    }
    // 会话断开后，清理离线队列中属于旧会话的信令（除刚发出的 disconnect 外）
    this.signalingClient.clearOutboundQueue((env) => env.type !== 'disconnect')

    this.inputSeqDedupe.reset()
    this.inputWindowCount = 0
    this.inputWindowStartedAt = 0

    this.setState('idle', {
      sessionId: '',
      peerDeviceCode: '',
      safetyCode: undefined,
      connectionMode: undefined,
      connectionModeText: undefined,
      rttMs: undefined,
      error: undefined
    })

    this.emitter.emit('event', {
      type: 'session-ended',
      sessionId,
      reason
    } as RemoteAssistEvent)

    try {
      this.inputHelper?.setCursorHidden?.(false)
      await this.inputHelper?.releaseAll()
    } finally {
      try { await this.inputHelper?.stop() }
      finally { this.disconnecting = false }
    }
    return true
  }

  private handleIncomingSignal(envelope: RemoteAssistSignalEnvelope): void {
    if (this.disconnecting) return
    switch (envelope.type) {
      case 'session-request': {
        if (this.state.phase !== 'idle' || this.approving) return
        const payload = envelope.payload || {}
        const { sessionId, nonce, timestamp } = payload
        if (typeof sessionId !== 'string' || !/^[a-zA-Z0-9_-]{1,96}$/.test(sessionId) ||
            typeof nonce !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(nonce)) return
        const fromDisplayName = typeof payload.fromDisplayName === 'string' ? payload.fromDisplayName.replace(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, 80) : '远端设备'
        // 来源设备代码必须为合法 9 位数字，杜绝将任意字符串当作设备标识透传
        if (!isValidDeviceCode(envelope.from)) {
          console.warn('[Security] 拒绝来源非法的协助请求:', envelope.from)
          return
        }

        const permission = normalizePermission(payload.permission)

        const localSafetyCode = this.identityStore.getSafetyCode()
        const withCode = payload.pairingProof !== undefined || payload.safetyCode !== undefined
        const expected = this.pairingProof(localSafetyCode, envelope.from, this.identity!.deviceCode, sessionId, nonce)
        const safetyCodeMatched = withCode ? typeof payload.pairingProof === 'string' && /^[a-f0-9]{64}$/.test(payload.pairingProof) &&
          crypto.timingSafeEqual(Buffer.from(payload.pairingProof), Buffer.from(expected)) : undefined
        if (withCode && !safetyCodeMatched) {
          this.signalingClient.sendSignal('session-response', envelope.from, { sessionId, accepted: false })
          return
        }
        const requestId = `req_${crypto.randomUUID()}`

        this.pendingRequest = {
          requestId,
          sessionId,
          fromDeviceCode: envelope.from,
          fromDisplayName: fromDisplayName || 'Remote Device',
          permission,
          safetyCode: localSafetyCode,
          safetyCodeMatched,
          nonce,
          timestamp
        }

        this.setState('awaiting-consent', {
          sessionId,
          role: 'controlled',
          permission,
          peerDeviceCode: envelope.from,
          peerDisplayName: fromDisplayName
        })

        this.startConsentTimeout()

        this.emitter.emit('event', {
          type: 'incoming-request',
          requestId,
          fromDeviceCode: envelope.from,
          fromDisplayName: fromDisplayName || 'Remote Device',
          permission,
          safetyCodeMatched
        } as RemoteAssistEvent)
        break
      }

      case 'session-response': {
        if (this.state.role !== 'controller' || this.state.phase !== 'requesting') {
          return
        }
        if (!this.isFromCurrentPeer(envelope) || !this.isEnvelopeForCurrentSession(envelope)) {
          console.warn('[Security] 忽略来源或会话不匹配的 session-response')
          return
        }
        const payload = envelope.payload || {}
        this.clearRequestTimeout()
        if (payload.accepted === true) {
          const permission = this.state.permission === 'control' ? normalizePermission(payload.permission) : 'view'
          if (this.sessionGrant) this.sessionGrant = readSessionGrant({ ...this.sessionGrant, permission }, permission) ?? undefined
          this.setState('connecting', {
            permission,
            safetyCode: undefined
          })
        } else {
          this.disconnect('request-denied')
        }
        break
      }

      case 'disconnect': {
        if (!this.isFromCurrentPeer(envelope) || !this.isEnvelopeForCurrentSession(envelope)) {
          console.warn('[Security] 忽略来源或会话不匹配的 disconnect')
          return
        }
        this.signalingClient.clearOutboundQueue()
        this.disconnect('peer-disconnected')
        break
      }

      case 'offer':
      case 'answer':
      case 'ice-candidate': {
        // 仅接受当前会话对端设备发来的 WebRTC 握手信令
        if (!this.isFromCurrentPeer(envelope) || !this.isEnvelopeForCurrentSession(envelope)) {
          console.warn('[Security] 忽略来源或会话不匹配的 WebRTC 信令:', envelope.type)
          return
        }
        this.emitter.emit('webrtc-signal', envelope)
        break
      }

      case 'error': {
        const payload = envelope.payload || {}
        console.warn(`[RemoteAssistService] 收到信令服务错误响应: [${payload.code || 'UNKNOWN'}] ${payload.message || ''}`)
        if (payload.code === 'PEER_OFFLINE' && this.isEnvelopeForCurrentSession(envelope) &&
            typeof payload.peerDeviceCode === 'string' &&
            normalizeDeviceCode(payload.peerDeviceCode) === normalizeDeviceCode(this.state.peerDeviceCode)) {
          if (this.state.phase === 'requesting' || this.state.phase === 'connecting') {
            this.signalingClient.clearOutboundQueue()
            void this.disconnect('peer-offline')
          }
        }
        break
      }
    }
  }

  public onEvent(callback: (event: RemoteAssistEvent) => void): () => void {
    this.emitter.on('event', callback)
    return () => this.emitter.removeListener('event', callback)
  }

  public onWebRtcSignal(callback: (envelope: RemoteAssistSignalEnvelope) => void): () => void {
    this.emitter.on('webrtc-signal', callback)
    return () => this.emitter.removeListener('webrtc-signal', callback)
  }

  public onKeyboardFocus(sessionId: string, callback: (seq:number, editable:boolean) => void): () => void {
    return this.inputHelper?.onKeyboardFocus?.((seq, editable) => {
      if (this.state.phase === 'connected' && this.state.role === 'controlled' &&
          this.state.permission === 'control' && this.state.sessionId === sessionId &&
          this.revokedInputSession !== sessionId) callback(seq, editable)
    }) ?? (() => {})
  }

  public sendWebRtcSignal(type: 'offer' | 'answer' | 'ice-candidate', payload: any): void {
    const { peerDeviceCode, sessionId } = this.state
    if (!peerDeviceCode) {
      console.warn('[RemoteAssistService] 未指定对端设备代码，丢弃 WebRTC 信号:', type)
      return
    }
    this.signalingClient.sendSignal(type, peerDeviceCode, {
      sessionId,
      ...payload
    })
  }

  public setConnected(): void {
    if (this.state.phase === 'connecting') {
      this.setState('connected')
    }
  }

  public updateConnectionStats(stats: { connectionMode?: 'p2p-lan' | 'p2p-wan' | 'relay', connectionModeText?: string, rttMs?: number }): void {
    if (this.state.phase === 'connected' || this.state.phase === 'connecting') {
      this.setState(this.state.phase, {
        connectionMode: stats.connectionMode,
        connectionModeText: stats.connectionModeText,
        rttMs: stats.rttMs
      })
    }
  }

  public getIceServers(): any[] {
    // 同步返回缓存的可达性探测结果：不可达的 TURN/兜底 STUN 会被剔除，避免死候选拖慢 ICE
    return buildIceServers({
      turn: this.signalingClient.getTurnConfig(),
      udpReachability: this.udpReachability
    })
  }
}
