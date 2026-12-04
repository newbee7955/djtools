import type { DeviceIdentityStore } from './device-identity-store.ts'
import { deriveDeviceCodeFromPublicKey } from './device-identity-store.ts'

import { validGrant, validAccessId, type DeviceGrant, type LeaseReview } from './account-access.ts'

export function accountOrigin(signal: string): string {
  const url = new URL(signal)
  if (url.username || url.password || url.hash) throw new Error('无效的信令地址')
  if (url.protocol === 'wss:') url.protocol = 'https:'
  else if (url.protocol === 'ws:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname)) url.protocol = 'http:'
  else throw new Error('账号服务需要安全的信令地址')
  return url.origin
}

export interface AccountDevice {
  deviceCode: string
  publicKey: string
  name: string
  kind: 'windows' | 'android'
  online: boolean
  lastSeenAt: number | null
}
interface ClientOptions {
  getSignalUrl(): string
  store: DeviceIdentityStore
  displayName: string
  fetch?: typeof fetch
}
export type HumanPurpose='login'|'register'|'reset'
export class AccountActionError extends Error {
  readonly code:'HUMAN_REQUIRED'|'SESSION_EXPIRED'
  readonly purpose?:HumanPurpose
  constructor(code:'HUMAN_REQUIRED'|'SESSION_EXPIRED',purpose?:HumanPurpose) {
    super(code==='HUMAN_REQUIRED'?'请先完成人机验证，再重试此操作':'登录已过期或已被撤销，请重新登录。')
    this.code=code;this.purpose=purpose
  }
}
function proofBody(proof?:string) {
  if (proof===undefined || proof==='') return {}
  if (typeof proof!=='string' || !/^[a-f0-9]{24}$/.test(proof)) throw new Error('请粘贴验证页显示的 24 位凭证')
  return {humanProof:proof}
}
function validEmail(email: unknown): email is string {
  return typeof email === 'string' && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
}
function validToken(value: unknown): value is string {
  return typeof value === 'string' && /^[\x21-\x7e]{1,4096}$/.test(value)
}
function credentials(email: string, password?: string) {
  if (!validEmail(email)) throw new Error('请输入有效邮箱')
  if (password !== undefined && (typeof password !== 'string' || !password.length || password.length > 512)) throw new Error('请输入有效密码')
}
function codeMode(mode: string) {
  if (mode !== 'register' && mode !== 'reset') throw new Error('无效操作')
  return mode
}
async function json(response: Response) {
  const reader = response.body?.getReader()
  if (!reader) return {}
  const chunks: Buffer[] = []
  let size = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 256 * 1024) { await reader.cancel(); throw new Error('账号服务响应过大') }
      chunks.push(Buffer.from(value))
    }
    return size ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
  } finally { reader.releaseLock() }
}
export class AccountClient {
  private options: ClientOptions
  constructor(options: ClientOptions) { this.options = options }

  origin() { return accountOrigin(this.options.getSignalUrl()) }
  ensureOrigin(origin: string) {
    if (origin !== this.origin()) throw new Error('信令服务已更改，请关闭并重新打开账号窗口')
  }
  humanUrl(origin:string,purpose:HumanPurpose) {
    this.ensureOrigin(origin)
    if (!origin.startsWith('https://') || !['login','register','reset'].includes(purpose)) throw new Error('验证页需要与当前服务同源的 HTTPS 地址')
    return origin+'/v1/account/human?purpose='+purpose
  }
  private async request(origin: string, route: string, body?: Record<string,unknown>, token?: string) {
    this.ensureOrigin(origin)
    const headers: Record<string,string> = { Accept:'application/json' }
    if (token) headers.Authorization = 'Bearer ' + token
    if (body) headers['Content-Type'] = 'application/json'
    const response = await (this.options.fetch ?? fetch)(origin + '/v1/account/' + route,{
      method: body ? 'POST' : 'GET', headers, ...(body ? {body:JSON.stringify(body)} : {}),
      redirect:'error', credentials:'omit', cache:'no-store', signal:AbortSignal.timeout(10000)
    })
    this.ensureOrigin(origin)
    if (!response.ok) {
      const purpose:HumanPurpose|undefined = route==='login'?'login':route==='register/code'?'register':route==='reset/code'?'reset':undefined
      if (response.status===428 && purpose) {
        const result=await json(response)
        this.ensureOrigin(origin)
        if (result?.error==='HUMAN_REQUIRED') throw new AccountActionError('HUMAN_REQUIRED',purpose)
      } else if(response.status===409 && route==='devices/bind' && body?.existingOnly===true){
        const problem=await json(response)
        this.ensureOrigin(origin)
        if(problem?.error==='DEVICE_UNAVAILABLE')return {} // Concurrent removal wins. Explicit enrollment is still available.
      } else { await response.body?.cancel() }
      if (token && response.status === 401) {
        this.options.store.clearAccountSession(origin,token)
        throw new AccountActionError('SESSION_EXPIRED')
      }
      const errors: Record<number,string> = {400:'信息格式或验证码有误',401:'登录信息无效或已过期',403:'验证码、邀请信息或操作权限无效',404:'此服务未启用该账号功能',409:'账号或设备已存在绑定',429:'操作过于频繁，请稍后再试',503:'账号或邮件服务暂不可用'}
      throw new Error(errors[response.status] || ('账号服务请求失败（HTTP ' + response.status + '）'))
    }
    const result = await json(response)
    this.ensureOrigin(origin)
    return result
  }
  async sendCode(origin: string, mode:'register'|'reset', email:string, invite?:string, humanProof?:string) {
    credentials(email)
    if (invite && (typeof invite !== 'string' || invite.length > 512)) throw new Error('无效邀请码')
    await this.request(origin, codeMode(mode)+'/code',{email,...proofBody(humanProof),...(mode==='register' && invite ? {invite} : {})})
  }
  async complete(origin:string, mode:'register'|'reset', email:string, code:string, password:string) {
    credentials(email,password)
    if ([...password].length<15 || Buffer.byteLength(password)>256) throw new Error('新密码至少需要 15 个字符，且不能超过 256 字节')
    if (!/^\d{6}$/.test(code)) throw new Error('请输入六位邮件验证码')
    await this.request(origin,codeMode(mode)+'/complete',{email,code,password})
  }
  async login(origin:string,email:string,password:string,humanProof?:string) {
    credentials(email,password)
    this.ensureOrigin(origin)
    this.options.store.requireAccountEncryption()
    const data=await this.request(origin,'login',{email,password,...proofBody(humanProof)})
    if (!validEmail(data.email) || !validToken(data.token)) throw new Error('账号服务返回的登录信息无效')
    this.options.store.saveAccountSession(origin,data.token)
    return data.email as string
  }
  private token(origin:string) {
    this.ensureOrigin(origin)
    const token=this.options.store.getAccountSession(origin)
    if (!validToken(token)) throw new AccountActionError('SESSION_EXPIRED')
    return token
  }
  async me(origin:string):Promise<string|null> {
    this.ensureOrigin(origin)
    const token=this.options.store.getAccountSession(origin)
    if (!token) return null
    const data=await this.request(origin,'me',undefined,token)
    if (!validEmail(data.email)) throw new Error('账号服务返回的邮箱无效')
    return data.email
  }
  async logout(origin:string) {
    const token=this.token(origin)
    // Revoke locally even when the server cannot be reached.
    this.options.store.clearAccountSession(origin,token)
    await this.request(origin,'logout',{},token)
  }
  async devices(origin:string):Promise<AccountDevice[]> {
    const data=await this.request(origin,'devices',undefined,this.token(origin))
    if (!Array.isArray(data.devices)) throw new Error('设备列表无效')
    return data.devices.map((row:any)=>{
      if (typeof row?.deviceCode !== 'string' || !/^\d{9}$/.test(row.deviceCode) ||
          typeof row.publicKey !== 'string' || row.publicKey.length > 256 ||
          deriveDeviceCodeFromPublicKey(Buffer.from(row.publicKey,'base64')).replace(/\s/g,'')!==row.deviceCode ||
          typeof row.name !== 'string' || row.name.length > 256 ||
          !['windows','android'].includes(row.kind) || typeof row.online !== 'boolean' ||
          !(row.lastSeenAt===null || Number.isSafeInteger(row.lastSeenAt))) throw new Error('服务返回了无效的设备记录')
      return {deviceCode:row.deviceCode,publicKey:row.publicKey,name:row.name,kind:row.kind,online:row.online,lastSeenAt:row.lastSeenAt}
    })
  }
  async unbind(origin:string,publicKey:string) {
    await this.request(origin,'devices/unbind',{publicKey},this.token(origin))
  }
  async grants(origin:string):Promise<DeviceGrant[]> {
    const {grants}=await this.request(origin,'grants',undefined,this.token(origin))
    if (!Array.isArray(grants) || !grants.every(validGrant)) throw new Error('授权列表无效')
    return grants
  }
  async createGrant(origin:string,controllerKey:string,permission:'view'|'control'):Promise<string> {
    const {grantId}=await this.request(origin,'grants',{controllerKey,permission},this.token(origin))
    if (!validAccessId(grantId)) throw new Error('服务端授权无效')
    return grantId
  }
  async revokeGrant(origin:string,grantId:string) {
    await this.request(origin,'grants/revoke',{grantId},this.token(origin))
  }
  async createLease(origin:string,grantId:string,sessionId:string,permission:'view'|'control') {
    const {leaseId,expiresAt}=await this.request(origin,'leases',{grantId,sessionId,permission},this.token(origin))
    if (!validAccessId(leaseId) || !Number.isSafeInteger(expiresAt)) throw new Error('服务端会话租约无效')
    return {leaseId:leaseId as string,expiresAt:expiresAt as number}
  }
  async checkLease(origin:string,leaseId:string,sessionId:string):Promise<LeaseReview> {
    const row=await this.request(origin,'leases/check',{leaseId,sessionId},this.token(origin))
    if (!validGrant(row) || !Number.isSafeInteger((row as LeaseReview).expiresAt)) throw new Error('服务端返回了无效授权')
    return row as LeaseReview
  }
  async endLease(origin:string,leaseId:string) {
    await this.request(origin,'leases/end',{leaseId},this.token(origin))
  }
  async resumeBinding(origin:string) {
    // Only re-prove an identity the account already owns. New bindings remain explicit.
    const identity=await this.options.store.getOrCreate()
    if ((await this.devices(origin)).some(row=>row.publicKey===identity.publicKey && row.kind==='windows')) await this.bind(origin,true)
  }
  async bind(origin:string,existingOnly=false) {
    const token=this.token(origin)
    const identity=await this.options.store.getOrCreate()
    const {challenge}=await this.request(origin,'devices/challenge',{},token)
    if (!validToken(challenge) || this.token(origin)!==token) throw new Error('绑定验证无效，请重试')
    const kind='windows', deviceCode=identity.deviceCode.replace(/\s/g,'')
    const signature=identity.sign(JSON.stringify([existingOnly?'doujiao-account-reprove-v1':'doujiao-account-bind-v1',challenge,deviceCode,kind]))
    await this.request(origin,'devices/bind',{...(existingOnly?{existingOnly:true}:{}),challenge,deviceCode,publicKey:identity.publicKey,signature,name:this.options.displayName,kind},token)
  }
}
