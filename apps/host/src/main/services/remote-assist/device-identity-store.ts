/**
 * 远程协助设备身份与加密存储 (Device Identity Store)
 * 基于 Ed25519 密钥对生成确定性 9 位设备代码，并使用 Electron safeStorage 加密保护私钥
 */

import { validGrant, type LocalAccountGrant } from './account-access.ts'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { formatDeviceCode } from './remote-assist-contract.ts'

export interface DeviceIdentity {
  rawDeviceId: string
  deviceCode: string
  publicKey: string // base64 DER (spki)
  sign(payload: string | Buffer): string // base64 Ed25519 signature
}

export interface SafeStorageAdapter {
  isEncryptionAvailable(): boolean
  encryptString(plainText: string): Buffer
  decryptString(encryptedBuffer: Buffer): string
}

export interface KeyValueAdapter {
  get(key: string): any
  set(key: string, value: any): void
  has(key: string): boolean
}

export interface DeviceIdentityStoreOptions {
  kvStore?: KeyValueAdapter
  safeStorage?: SafeStorageAdapter
  storagePath?: string
  now?: () => number
}

interface StoredIdentityPayload {
  rawDeviceId: string
  deviceCode: string
  publicKey: string
  encryptedPrivateKey: string
  privateKeyProtected?: boolean
  signalingUrl?: string
  protectedLocalGrants?: string
  protectedAccountSession?: string
  protectedSignalingUrl?: string
  safetyCode?: string
  preferredFps?: number
}

const STORAGE_KEY = 'remote_assist_device_identity_v1'

/**
 * 生成 6 位随机安全核对码 (例如: "582109")
 */
export function generateRandomSafetyCode(): string {
  const num = crypto.randomInt(100000, 1000000)
  return num.toString()
}

/**
 * 从公钥派生稳定的 9 位设备代码 (格式: "839 201 442")
 */
export function deriveDeviceCodeFromPublicKey(publicKeyData: string | Buffer): string {
  const buf = typeof publicKeyData === 'string'
    ? Buffer.from(publicKeyData, 'utf8')
    : publicKeyData
  const hash = crypto.createHash('sha256').update(buf).digest('hex')
  const num = (BigInt('0x' + hash.slice(0, 12)) % 900000000n) + 100000000n
  return formatDeviceCode(num.toString())
}

/**
 * 从握手摘要派生 6 位确认安全码 (Safety Code)
 */
export function deriveSafetyCode(transcriptOrHash: string): string {
  const hash = crypto.createHash('sha256').update(transcriptOrHash, 'utf8').digest('hex')
  const num = (BigInt('0x' + hash.slice(0, 8)) % 900000n) + 100000n
  return num.toString()
}

export class DeviceIdentityStore {
  private kvStore?: KeyValueAdapter
  private safeStorage?: SafeStorageAdapter
  private storagePath?: string
  private code?: { value: string; expires: number }
  private now: () => number
  private cachedIdentity: DeviceIdentity | null = null
  private cachedPayload: StoredIdentityPayload | null = null

  constructor(options: DeviceIdentityStoreOptions = {}) {
    this.now = options.now ?? Date.now
    this.kvStore = options.kvStore
    this.safeStorage = options.safeStorage
    this.storagePath = options.storagePath
  }

  private resolveStoragePath(): string | null {
    if (this.storagePath) {
      return this.storagePath
    }
    try {
      const electron = require('electron')
      const app = electron?.app || electron?.default?.app
      if (app && typeof app.getPath === 'function') {
        return path.join(app.getPath('userData'), 'remote-assist-identity.json')
      }
    } catch {}
    return null
  }

  private resolveSafeStorage(): SafeStorageAdapter | null {
    if (this.safeStorage) {
      return this.safeStorage
    }
    try {
      // Dynamic require Electron safeStorage if available in runtime
      const electron = require('electron')
      if (electron?.safeStorage) {
        return electron.safeStorage
      }
    } catch {}
    return null
  }

  private readStoredPayload(): StoredIdentityPayload | null {
    if (this.kvStore) {
      return (this.kvStore.get(STORAGE_KEY) as StoredIdentityPayload) || null
    }

    const resolvedPath = this.resolveStoragePath()
    if (resolvedPath && fs.existsSync(resolvedPath)) {
      try {
        const raw = fs.readFileSync(resolvedPath, 'utf8')
        const parsed = JSON.parse(raw) as StoredIdentityPayload
        this.cachedPayload = parsed
        return parsed
      } catch (err) {
        console.warn('[DeviceIdentityStore] 读取存储文件失败:', err)
      }
    }

    return this.cachedPayload
  }

  private writeStoredPayload(payload: StoredIdentityPayload): void {
    this.cachedPayload = { ...payload }

    if (this.kvStore) {
      this.kvStore.set(STORAGE_KEY, payload)
      return
    }

    const resolvedPath = this.resolveStoragePath()
    if (resolvedPath) {
      try {
        const dir = path.dirname(resolvedPath)
        if (!fs.existsSync(dir)) {
          fs.mkdirSync(dir, { recursive: true })
        }
        // 原子写：先写临时文件再重命名，避免写入中断导致身份文件损坏
        const tmpPath = `${resolvedPath}.tmp`
        fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8')
        fs.renameSync(tmpPath, resolvedPath)
      } catch (err) {
        throw new Error('无法保存本机远控配置', { cause: err })
      }
    }
  }

  public getSignalingUrl(): string | undefined {
    const stored = this.readStoredPayload()
    if (stored?.protectedSignalingUrl) {
      const safe = this.resolveSafeStorage()
      if (!safe?.isEncryptionAvailable()) throw new Error('请先解锁系统凭据存储以读取远控连接配置')
      const url = safe.decryptString(Buffer.from(stored.protectedSignalingUrl, 'base64'))
      if (url.split('?')[0] !== stored.signalingUrl) throw new Error('远控连接配置不匹配')
      return url
    }
    const legacy = stored?.signalingUrl
    if (legacy?.includes('?')) this.setSignalingUrl(legacy)
    return legacy
  }

  public setSignalingUrl(url: string): void {
    const payload = this.readStoredPayload() || {
      rawDeviceId: '',
      deviceCode: '',
      publicKey: '',
      encryptedPrivateKey: ''
    }
    const [publicUrl] = url.split('?')
    let protectedSignalingUrl: string | undefined
    if (publicUrl !== url) {
      const safe = this.resolveSafeStorage()
      if (!safe?.isEncryptionAvailable()) throw new Error('请先解锁系统凭据存储以保存带令牌的远控连接配置')
      protectedSignalingUrl = safe.encryptString(url).toString('base64')
    }
    this.writeStoredPayload({ ...payload, signalingUrl: publicUrl, protectedSignalingUrl })
  }

  public requireAccountEncryption(): SafeStorageAdapter {
    const safe = this.resolveSafeStorage()
    if (!safe?.isEncryptionAvailable()) throw new Error('请解锁系统凭据存储后再登录')
    return safe
  }

  public saveAccountSession(origin: string, token: string): void {
    const safe = this.requireAccountEncryption()
    const payload = this.readStoredPayload() ?? { rawDeviceId:'', deviceCode:'', publicKey:'', encryptedPrivateKey:'' }
    this.writeStoredPayload({ ...payload, protectedAccountSession: safe.encryptString(JSON.stringify({ origin,token })).toString('base64') })
  }

  public getAccountSession(origin: string): string | null {
    const data = this.readStoredPayload()?.protectedAccountSession
    if (!data) return null
    const decrypted = this.requireAccountEncryption().decryptString(Buffer.from(data, 'base64'))
    const session = JSON.parse(decrypted)
    return session.origin === origin && typeof session.token === 'string' ? session.token : null
  }

  public clearAccountSession(origin: string, token: string): void {
    if (this.getAccountSession(origin) !== token) return
    const payload = this.readStoredPayload()!
    this.writeStoredPayload({ ...payload, protectedAccountSession: undefined })
  }

  public getLocalAccountGrants(origin: string): LocalAccountGrant[] {
    const cipher = this.readStoredPayload()?.protectedLocalGrants
    if (!cipher) return []
    const data = JSON.parse(this.requireAccountEncryption().decryptString(Buffer.from(cipher, 'base64')))
    if (data.origin !== origin) return []
    if (!Array.isArray(data.grants) || !data.grants.every((g:any)=>validGrant(g) && typeof (g as LocalAccountGrant).displayId==='string' && (g as LocalAccountGrant).displayId)) throw new Error('本机设备授权无效')
    return data.grants
  }
  public setLocalAccountGrants(origin: string, grants: LocalAccountGrant[]): void {
    const payload=this.readStoredPayload()
    if (!payload) throw new Error('本机设备身份尚未建立')
    this.writeStoredPayload({...payload, protectedLocalGrants:this.requireAccountEncryption().encryptString(JSON.stringify({origin,grants})).toString('base64')})
  }

  public getSafetyCode(): string {
    if (!this.code || this.code.expires <= this.now()) return this.refreshSafetyCode()
    return this.code.value
  }

  public pairingDisplay(refresh: boolean): { value: string; expires: number } {
    const value = refresh ? this.refreshSafetyCode() : this.getSafetyCode()
    return { value, expires: this.code!.expires }
  }

  public consumeSafetyCode(value: string): boolean {
    if (!this.code || this.code.expires <= this.now() || this.code.value !== value) return false
    this.code = undefined
    return true
  }

  public refreshSafetyCode(): string {
    const value = generateRandomSafetyCode()
    this.code = { value, expires: this.now() + 300_000 }
    return value
  }

  public getPreferredFps(): number {
    const payload = this.readStoredPayload()
    const fps = payload?.preferredFps
    if (typeof fps === 'number' && (fps === 15 || fps === 30 || fps === 60)) {
      return fps
    }
    return 60
  }

  public setPreferredFps(fps: number): void {
    const validFps = fps === 15 || fps === 30 ? fps : 60
    const payload = this.readStoredPayload() || {
      rawDeviceId: '',
      deviceCode: '',
      publicKey: '',
      encryptedPrivateKey: ''
    }
    payload.preferredFps = validFps
    this.writeStoredPayload(payload)
  }

  /**
   * 获取已有设备身份，或自动生成并持久化
   */
  public async getOrCreate(): Promise<DeviceIdentity> {
    if (this.cachedIdentity) {
      return this.cachedIdentity
    }

    const safeStorage = this.resolveSafeStorage()
    const stored = this.readStoredPayload()
    if (stored?.safetyCode) { delete stored.safetyCode; this.writeStoredPayload(stored) }

    if (stored && stored.encryptedPrivateKey && stored.publicKey && stored.deviceCode) {
      try {
        if (!safeStorage?.isEncryptionAvailable()) throw new Error('系统凭据存储不可用')
        const storedBytes = Buffer.from(stored.encryptedPrivateKey, 'base64')
        let keyText: string
        if (stored.privateKeyProtected === false) {
          keyText = storedBytes.toString('utf8')
        } else {
          try { keyText = safeStorage.decryptString(storedBytes) }
          catch (error) {
            if (stored.privateKeyProtected === true) throw error
            keyText = storedBytes.toString('utf8')
          }
        }
        const privKey = crypto.createPrivateKey({ key: Buffer.from(keyText, 'base64'), format: 'der', type: 'pkcs8' })
        const pub = crypto.createPublicKey(privKey).export({ format: 'der', type: 'spki' })
        if (privKey.asymmetricKeyType !== 'ed25519' || pub.toString('base64') !== stored.publicKey ||
            deriveDeviceCodeFromPublicKey(pub) !== stored.deviceCode) throw new Error('本机身份密钥与设备代码不匹配')
        if (stored.privateKeyProtected !== true) {
          this.writeStoredPayload({ ...stored, encryptedPrivateKey: safeStorage.encryptString(keyText).toString('base64'),
            privateKeyProtected: true })
        }

        const identity: DeviceIdentity = {
          rawDeviceId: stored.rawDeviceId,
          deviceCode: stored.deviceCode,
          publicKey: stored.publicKey,
          sign: (payload: string | Buffer) => {
            const data = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload
            return crypto.sign(null, data, privKey).toString('base64')
          }
        }

        this.cachedIdentity = identity
        return identity
      } catch (err) {
        throw new Error('本机远控身份读取失败，请先解锁系统凭据存储', { cause: err })
      }
    }

    // 生成新的 Ed25519 密钥对
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
    const pubDer = publicKey.export({ type: 'spki', format: 'der' })
    const privDer = privateKey.export({ type: 'pkcs8', format: 'der' })

    const rawDeviceId = crypto.randomUUID()
    const deviceCode = deriveDeviceCodeFromPublicKey(pubDer)
    const pubBase64 = pubDer.toString('base64')
    const privBase64 = privDer.toString('base64')

    if (safeStorage?.isEncryptionAvailable()) {
      this.writeStoredPayload({
        rawDeviceId, deviceCode, publicKey: pubBase64,
        encryptedPrivateKey: safeStorage.encryptString(privBase64).toString('base64'),
        privateKeyProtected: true,
        signalingUrl: stored?.signalingUrl,
        protectedSignalingUrl: stored?.protectedSignalingUrl,
        protectedAccountSession: stored?.protectedAccountSession,
        protectedLocalGrants: stored?.protectedLocalGrants,
        preferredFps: stored?.preferredFps
      })
    }

    const identity: DeviceIdentity = {
      rawDeviceId,
      deviceCode,
      publicKey: pubBase64,
      sign: (payload: string | Buffer) => {
        const data = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload
        return crypto.sign(null, data, privateKey).toString('base64')
      }
    }

    this.cachedIdentity = identity
    return identity
  }
}
