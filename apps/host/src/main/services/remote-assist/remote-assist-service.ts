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
import { permits, validAccessId, type AccountRun } from './account-access.ts'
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
  leaseClock?: {wall():number;mono():number}
  account?: AccountClient
  accountDesktop?: { unlocked():boolean; displayAvailable(id:string):boolean }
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
  private leaseClock: NonNullable<RemoteAssistServiceOptions['leaseClock']>
  private manualTarget?: {sessionId:string;publicKey:string}
  private accountRun?: AccountRun
  private accountEpoch=0
  public requireLocalAccountUser(epoch?:number) {
    if (!this.accountUnlocked() || this.state.role==='controlled' && this.state.phase!=='idle' || (epoch!==undefined && epoch!==this.accountEpoch)) {
      throw new Error('请先结束受控会话并解锁本机，再管理设备授权')
    }
    return this.accountEpoch
  }
  public localAccountKey() { return this.identity?.publicKey || '' }
  private accountLocked=false
  private accountSuspended=false
  private showAccountIndicator?: (peer:string,control:boolean,sessionId:string)=>Promise<boolean>
  public setAccountIndicator(fn:(peer:string,control:boolean,sessionId:string)=>Promise<boolean>) { this.showAccountIndicator=fn }
  public accountPowerEvent(event:'lock-screen'|'unlock-screen'|'suspend'|'resume') {
    if(event==='lock-screen'||event==='unlock-screen') this.accountLocked=event==='lock-screen'
    if(event==='suspend'||event==='resume') this.accountSuspended=event==='suspend'
    if(this.accountLocked||this.accountSuspended){ this.accountEpoch++;this.stopAccountAccess(event) }
  }
  public removedAccountDisplay(displayId:string) {
    if (this.accountRun?.role==='controlled' && this.accountRun.displayId===displayId) this.stopAccountAccess('display-removed')
  }
  private accountUnlocked() { return !this.accountLocked && !this.accountSuspended && this.accountDesktop.unlocked() }
  private accountDesktop: NonNullable<RemoteAssistServiceOptions['accountDesktop']>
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
    this.leaseClock=options.leaseClock ?? {wall:Date.now,mono:()=>performance.now()}
    this.accountDesktop = options.accountDesktop ?? {
      unlocked: () => ['active','idle'].includes(require('electron').powerMonitor.getSystemIdleState(1)),
      displayAvailable: id => require('electron').screen.getAllDisplays().some((d:{id:number})=>String(d.id)===id)
    }
    this.account = options.account ?? new AccountClient({ getSignalUrl: () => this.signalingClient.getSignalingUrl(), store: this.identityStore, displayName: this.displayName })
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
      if (status !== 'connected') this.stopAccountAccess('signaling-disconnected')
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
    if (this.state.phase !== 'idle' || this.accountRun) throw new Error('请先结束当前会话')
    const normalized = resolveSignalingEdit(url, this.signalingClient.getSignalingUrl(), clearSavedToken)
    await this.signalingClient.setSignalingUrl(normalized)
    this.identityStore.setSignalingUrl(normalized)
    return true
  }

  public isAccountSession(sessionId:string): boolean { return !!sessionId && this.accountRun?.sessionId===sessionId }

  public stopAccountAccess(reason:string) {
    if (this.accountRun) void this.disconnect(reason).catch(()=>{})
  }

  public localGrants(origin:string) {
    this.account.ensureOrigin(origin)
    return this.identityStore.getLocalAccountGrants(origin)
  }

  public async trustController(origin:string, controllerKey:string, permission:'view'|'control',displayId:string) {
    const epoch=this.requireLocalAccountUser()
    if (!this.accountDesktop.displayAvailable(displayId)) throw new Error('请解锁电脑并选择有效的显示器')
    const targetKey=this.identity!.publicKey
    if (controllerKey===targetKey || !(await this.account.devices(origin)).some(row=>row.publicKey===controllerKey)) throw new Error('无效的账号设备')
    this.requireLocalAccountUser(epoch)
    const grantId=await this.account.createGrant(origin,controllerKey,permission)
    if (this.accountRun?.peerKey===controllerKey) this.stopAccountAccess('grant-replaced')
    try {
      this.requireLocalAccountUser(epoch)
      const list=this.localGrants(origin).filter(g=>g.controllerKey!==controllerKey)
      if (!this.accountUnlocked() || !this.accountDesktop.displayAvailable(displayId)) throw new Error('显示器或电脑锁定状态已改变')
      this.identityStore.setLocalAccountGrants(origin,[...list,{grantId,controllerKey,targetKey,permission,displayId}])
    } catch (e) { await this.account.revokeGrant(origin,grantId).catch(()=>{}); throw e }
  }

  public async revokeTrust(origin:string,grantId:string) {
    const list=this.localGrants(origin)
    if (this.accountRun?.grantId===grantId) this.stopAccountAccess('grant-revoked-locally')
    this.identityStore.setLocalAccountGrants(origin,list.filter(g=>g.grantId!==grantId))
    await this.account.revokeGrant(origin,grantId)
  }

  public async unbindDevice(origin:string,publicKey:string) {
    this.account.ensureOrigin(origin)
    const own=publicKey===this.identity?.publicKey
    if (own || this.accountRun?.peerKey===publicKey) this.stopAccountAccess('device-unbound')
    const local=this.localGrants(origin)
    if (local.length) this.identityStore.setLocalAccountGrants(origin,own?[]:local.filter(g=>g.controllerKey!==publicKey))
    await this.account.unbind(origin,publicKey)
  }
  public pauseTrustedAccess(origin:string) {
    this.stopAccountAccess('paused-by-user')
    this.identityStore.setLocalAccountGrants(origin,[])
  }

  private accountUsable(run:AccountRun):boolean {
    try {
      if (this.accountRun!==run || this.account.origin()!==run.origin || this.signalingClient.getStatus()!=='connected' || !this.accountUnlocked() ||
          this.leaseExpired(run)) return false
      if (run.role==='controller') return true
      const grant=this.identityStore.getLocalAccountGrants(run.origin).find(g=>g.grantId===run.grantId && g.controllerKey===run.controllerKey && g.targetKey===run.targetKey)
      return !!grant && permits(grant.permission,run.permission) && grant.displayId===run.displayId && this.accountDesktop.displayAvailable(grant.displayId)
    } catch { return false }
  }
  private leaseExpired(run:AccountRun) {
    return (run.expiresAt!==0 && this.leaseClock.wall()>=run.expiresAt) ||
      (run.monoDeadline!==undefined && this.leaseClock.mono()>=run.monoDeadline)
  }
  private leaseStillLive() {
    if(!this.accountRun || !this.leaseExpired(this.accountRun)) return true
    this.stopAccountAccess('lease-expired')
    return false
  }
  private leaseRequestStart() { return {wall:this.leaseClock.wall(),mono:this.leaseClock.mono()} }
  private deadline(run:AccountRun,expiresAt:number,start:{wall:number;mono:number}) {
    if (!this.accountUsable(run) || !Number.isSafeInteger(expiresAt)) throw new Error('会话租约已失效')
    const now=this.leaseClock.mono()
    // Network transit consumes lease lifetime. A wall-clock rollback cannot move its earlier monotonic bound.
    const limit=Math.min(start.mono+30_000,start.mono+expiresAt-start.wall,now+expiresAt-this.leaseClock.wall())
    if(limit<=now || now<start.mono) throw new Error('会话租约已失效')
    run.expiresAt=expiresAt
    run.monoDeadline=limit
    clearTimeout(run.hardTimer)
    run.hardTimer=setTimeout(()=>{if(this.accountRun===run)this.stopAccountAccess('lease-expired')},Math.max(0,Math.floor(limit-now)))
    run.hardTimer.unref?.()
  }
  private async reviewLease(run:AccountRun) {
    if (!this.accountUsable(run)) throw new Error('当前设备不可使用此授权')
    const start=this.leaseRequestStart()
    const result=await this.account.checkLease(run.origin,run.leaseId,run.sessionId)
    if(result.sessionId!==run.sessionId || result.controllerKey!==run.controllerKey || result.targetKey!==run.targetKey ||
       result.grantId!==run.grantId || result.permission!==run.permission) throw new Error('会话授权与设备或权限不符')
    this.deadline(run,result.expiresAt,start)
  }
  private monitorLease(run:AccountRun) {
    run.poll=setInterval(()=>{
      if(this.accountRun!==run || run.checking)return
      run.checking=true
      void this.reviewLease(run).catch(()=>{if(this.accountRun===run)this.stopAccountAccess('lease-revoked')}).finally(()=>{run.checking=false})
    },5000)
    run.poll.unref?.()
  }

  public async requestTrustedSession(origin:string,targetKey:string,permission:'view'|'control') {
    await this.initialize()
    const [devices,grants]=await Promise.all([this.account.devices(origin),this.account.grants(origin)])
    const device=devices.find(d=>d.kind==='windows' && d.online && d.publicKey===targetKey)
    const grant=grants.find(g=>g.controllerKey===this.identity!.publicKey && g.targetKey===targetKey && permits(g.permission,permission))
    if (!grant || !device) throw new Error('目标电脑离线或尚未授权本机')
    if (this.state.phase!=='idle' || this.accountRun || this.approving || this.disconnecting || !this.accountUnlocked() || this.signalingClient.getStatus()!=='connected') throw new Error('当前不能发起账号会话')
    const sessionId='s_'+crypto.randomUUID()
    const run:AccountRun={...grant,role:'controller',origin,sessionId,leaseId:'',expiresAt:0,permission,peerKey:targetKey}
    this.accountRun=run
    const peerDeviceCode=formatDeviceCode(device.deviceCode)
    this.signalingClient.clearOutboundQueue()
    this.sessionGrant={permission,incoming:transferPolicy(),outgoing:transferPolicy()}
    this.setState('requesting',{sessionId,role:'controller',permission,peerDeviceCode,startedAt:Date.now()})
    try {
      const start=this.leaseRequestStart()
      const lease=await this.account.createLease(origin,grant.grantId,sessionId,permission)
      if(this.accountRun!==run){void this.account.endLease(origin,lease.leaseId).catch(()=>{});throw new Error('连接已取消')}
      run.leaseId=lease.leaseId
      this.deadline(run,lease.expiresAt,start)
      await this.reviewLease(run)
      this.monitorLease(run)
      this.signalingClient.sendSignal('session-request',peerDeviceCode,{sessionId,accountLeaseId:run.leaseId,permission,fromDisplayName:this.displayName,
        nonce:crypto.randomBytes(16).toString('hex'),timestamp:Date.now()})
      this.startRequestTimeout()
    } catch(error){ if (this.accountRun===run) await this.disconnect('lease-unavailable');throw error }
  }

  private async acceptTrustedRequest(envelope:RemoteAssistSignalEnvelope) {
    const {accountLeaseId:leaseId,sessionId,permission}=envelope.payload
    const decline=()=>this.signalingClient.sendSignal('session-response',envelope.from,{sessionId,accepted:false,reason:'trusted-unavailable'})
    if (!validAccessId(leaseId) || !['view','control'].includes(permission) || !envelope.verifiedPeerKey || this.accountRun) {decline();return}
    let run:AccountRun|undefined
    try {
      const origin=this.account.origin()
      const local=this.identityStore.getLocalAccountGrants(origin).find(g=>g.controllerKey===envelope.verifiedPeerKey && g.targetKey===this.identity!.publicKey && permits(g.permission,permission))
      if (!local) { decline();return }
      run={...local,permission,sessionId,origin,role:'controlled',peerKey:envelope.verifiedPeerKey,leaseId,expiresAt:0}
      this.accountRun=run
      const req={requestId:'req_'+crypto.randomUUID(),sessionId,fromDeviceCode:envelope.from,fromDisplayName:envelope.from,permission,
        safetyCode:'',nonce:envelope.payload.nonce,timestamp:Date.now()}
      this.pendingRequest=req
      this.setState('awaiting-consent',{sessionId,role:'controlled',permission,peerDeviceCode:envelope.from})
      await this.reviewLease(run)
      this.monitorLease(run)
      if (!await this.showAccountIndicator?.(envelope.from,permission==='control',sessionId) || !this.accountUsable(run)) throw new Error('本机连接提示不可用')
      const ok=await this.respondToSession(req.requestId,permission,{permission,approvedDisplayId:local.displayId,incoming:transferPolicy(),outgoing:transferPolicy()})
      if(!ok && this.accountRun===run) await this.disconnect('trust-unavailable')
    } catch {
      if(!run || this.accountRun===run)decline()
      if(run && this.accountRun===run)await this.disconnect('lease-unavailable')
    }
  }

  public getSessionGrant(sessionId: string): SessionGrant | undefined {
    if (!this.leaseStillLive()) return undefined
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

    if (phase==='idle') this.manualTarget=undefined
    const previousPhase = this.state.phase
    if (phase==='awaiting-consent' && phase!==previousPhase) this.accountEpoch++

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
        if(this.accountRun){ this.stopAccountAccess('request-timeout');return }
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
    grant?: SessionGrant,
    expectedPublicKey?:string
  ): Promise<RemoteAssistSessionStatus> {
    await this.initialize()
    if (this.state.phase !== 'idle' || this.disconnecting || this.approving) throw new Error('已有远控会话或请求正在进行')
    if (!isValidDeviceCode(targetDeviceCode) || normalizeDeviceCode(targetDeviceCode) === normalizeDeviceCode(this.identity?.deviceCode || '')) throw new Error('无效的对端设备代码')
    if (targetSafetyCode && !/^\d{6}$/.test(targetSafetyCode)) throw new Error('配对码应为六位数字')
    this.sessionGrant = grant ?? { permission, incoming: transferPolicy(), outgoing: transferPolicy() }
    this.signalingClient.clearOutboundQueue()
    const formattedTarget = formatDeviceCode(targetDeviceCode)
    const sessionId = `s_${crypto.randomUUID()}`
    this.manualTarget=expectedPublicKey?{sessionId,publicKey:expectedPublicKey}:undefined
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
    const run=this.accountRun
    const { sessionId, fromDeviceCode } = pending
    const deny = () => {
      this.clearConsentTimeout()
      this.signalingClient.sendSignal('session-response', fromDeviceCode, { sessionId, accepted: false, ...(run ? {reason:'trusted-unavailable'} : {}) })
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
      if (this.pendingRequest !== pending || this.state.phase !== 'awaiting-consent' || (run && !this.accountUsable(run))) {
        if (permission === 'control') await this.inputHelper?.stop()
        return false
      }
      this.clearConsentTimeout()
      this.sessionGrant = { ...grant, permission }
      this.pendingRequest = null
      this.setState('connecting', { sessionId, role: 'controlled', permission, peerDeviceCode: fromDeviceCode })
      if (run && this.accountRun!==run) return false
      this.signalingClient.sendSignal('session-response', fromDeviceCode, { sessionId, accepted: true, permission, ...(run?{accountLeaseId:run.leaseId}:{}) })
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
    if(!this.leaseStillLive())return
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
    const expectedKey=this.accountRun?.peerKey ?? (this.manualTarget?.sessionId===this.state.sessionId?this.manualTarget.publicKey:undefined)
    if (!this.state.peerDeviceCode || (expectedKey && envelope.verifiedPeerKey!==expectedKey)) return false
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
    const run=this.accountRun
    this.accountRun=undefined
    if (run) {
      clearInterval(run.poll);clearTimeout(run.hardTimer)
      if(run.leaseId)void this.account.endLease(run.origin,run.leaseId).catch(()=>{})
    }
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
    const unavailable = this.disconnecting || !this.leaseStillLive()
    if (unavailable && envelope.type !== 'session-request') return
    switch (envelope.type) {
      case 'account-lease-revoked': {
        const run=this.accountRun
        if(envelope.from==='server' && run && envelope.payload?.leaseId===run.leaseId && envelope.payload?.sessionId===run.sessionId) this.stopAccountAccess('server-revoked')
        return
      }
      case 'session-request': {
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
        if (unavailable || this.state.phase !== 'idle' || this.approving) {
          // A repeated request for the occupied session must not cancel its original consent or handshake.
          if (sessionId !== this.state.sessionId || !this.isFromCurrentPeer(envelope)) {
            const finishing=this.disconnecting && envelope.verifiedPeerKey && validAccessId(payload.accountLeaseId)
            this.signalingClient.sendSignal('session-response', envelope.from, { sessionId, accepted: false,
              ...(finishing?{reason:'peer-finishing',accountLeaseId:payload.accountLeaseId}:{reason:'peer-busy'}) })
          } else {
            const run=this.accountRun
            if (!unavailable && run?.role==='controlled' && (run.repeatedAccepts??0)<2 &&
                (this.state.phase==='connecting' || this.state.phase==='connected') &&
                run.sessionId===sessionId && run.leaseId===payload.accountLeaseId && run.permission===payload.permission &&
                this.sessionGrant?.permission===run.permission && this.sessionGrant.approvedDisplayId===run.displayId && this.accountUsable(run)) {
              run.repeatedAccepts=(run.repeatedAccepts??0)+1
              this.signalingClient.sendSignal('session-response',envelope.from,{sessionId,accepted:true,permission:run.permission,accountLeaseId:run.leaseId})
            }
          }
          return
        }

        if (Object.hasOwn(payload,'accountLeaseId')) { void this.acceptTrustedRequest(envelope); return }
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
          const run=this.accountRun
          if(run && (payload.accountLeaseId!==run.leaseId || payload.permission!==run.permission || !this.accountUsable(run))) {
            this.stopAccountAccess('unverified-lease-response');return
          }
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
    if (!this.leaseStillLive()) return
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
    if (!this.leaseStillLive()) return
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
