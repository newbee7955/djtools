import { verify, type KeyObject } from 'node:crypto'
import semver from 'semver'
import { OFFICIAL_ED25519_PUBLIC_KEY } from '../security/keys.ts'

export interface UpdateManifest {
  schemaVersion: 1
  appId: string
  productName: string
  version: string
  platform: string
  arch: string
  releaseDate: string
  changelog: string
  downloadUrl: string
  fallbackUrls: string[]
  size: number
  sha256: string
  signature: string
}
export interface UpdateRuntime {
  currentVersion: string
  platform: string
  arch: string
  publicKey?: string | KeyObject
}
export const UPDATE_APP_ID = 'com.doujiao.app'
const fields = [
  'schemaVersion',
  'appId',
  'productName',
  'version',
  'platform',
  'arch',
  'releaseDate',
  'changelog',
  'downloadUrl',
  'fallbackUrls',
  'size',
  'sha256'
] as const

/** Fixed-order JSON tuple with a domain distinct from plugin artifact signatures. */
export function updateSigningBytes(value: Omit<UpdateManifest, 'signature'>): Buffer {
  return Buffer.from('doujiao.host-update.v1\0' + JSON.stringify(fields.map((k) => value[k])), 'utf8')
}

export function isUpdateUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 4096) return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !!url.hostname && !url.username && !url.password && !url.hash
  } catch {
    return false
  }
}

export function verifyUpdateManifest(raw: unknown, runtime: UpdateRuntime): UpdateManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('更新清单格式无效')
  const m = raw as UpdateManifest
  if (
    Object.keys(m).some((k) => k !== 'signature' && !(fields as readonly string[]).includes(k)) ||
    m.schemaVersion !== 1 ||
    m.appId !== UPDATE_APP_ID ||
    m.platform !== runtime.platform ||
    m.arch !== runtime.arch
  ) {
    throw new Error('更新清单与当前应用、平台或架构不匹配')
  }
  const version = typeof m.version === 'string' && m.version.length <= 128 ? semver.valid(m.version) : null
  if (
    !version ||
    m.version !== m.version.trim() ||
    m.version.split('+', 1)[0] !== version ||
    typeof m.productName !== 'string' ||
    !m.productName ||
    m.productName.length > 128 ||
    typeof m.changelog !== 'string' ||
    m.changelog.length > 32768 ||
    typeof m.releaseDate !== 'string' ||
    m.releaseDate.length > 64 ||
    !Number.isFinite(Date.parse(m.releaseDate)) ||
    !Number.isSafeInteger(m.size) ||
    m.size <= 0 ||
    typeof m.sha256 !== 'string' ||
    !/^[a-f0-9]{64}$/.test(m.sha256) ||
    !isUpdateUrl(m.downloadUrl) ||
    !Array.isArray(m.fallbackUrls) ||
    m.fallbackUrls.length > 12 ||
    !m.fallbackUrls.every(isUpdateUrl)
  )
    throw new Error('更新清单字段无效')
  if (
    typeof m.signature !== 'string' ||
    !/^[A-Za-z0-9+/]{86}==$/.test(m.signature) ||
    !verify(
      null,
      updateSigningBytes(m),
      runtime.publicKey ?? OFFICIAL_ED25519_PUBLIC_KEY,
      Buffer.from(m.signature, 'base64')
    )
  ) {
    throw new Error('无法验证更新清单的发布者签名')
  }
  return { ...m, fallbackUrls: [...m.fallbackUrls] }
}
