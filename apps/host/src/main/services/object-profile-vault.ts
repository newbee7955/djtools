import { readFile, writeFile, rename, unlink, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'

export type StorageOwner = 'object-storage' | 'time-album'
export type ObjectStorageProviderType = 's3' | 'oss' | 'cos' | 'minio' | 'r2' | 'custom'
export interface ObjectStorageProfile {
  id: string
  name: string
  provider: ObjectStorageProviderType
  endpoint: string
  region: string
  accessKeyId: string
  secretAccessKey: string
  defaultBucket?: string
  pathStyle?: boolean
  customDomain?: string
  useSSL?: boolean
  createdAt: number
  lastUsedAt?: number
  revision?: number
  owner?: StorageOwner
}
type PublicProfile = Omit<ObjectStorageProfile, 'secretAccessKey' | 'accessKeyId'> & {
  hasCredentials: boolean
}
export type ProfileInput = Partial<ObjectStorageProfile> & { id: string }

type Source = 'host' | 'browser'
type RecoveryReason = 'invalid-profile' | 'conflicting-profile' | 'invalid-document' | 'previously-migrated'
export interface RecoveryInfo {
  ref: string
  owner: StorageOwner
  source: Source
  position: number | null
  reason: RecoveryReason
  linked?: boolean
  fields?: string[]
}
interface RecoveryRecord extends RecoveryInfo {
  fingerprint: string
  original: unknown
  restored?: boolean
}

interface State {
  recovery?: RecoveryRecord[]
  browserReceipts?: Partial<Record<StorageOwner, string>>
  profiles: ObjectStorageProfile[]
  migrated: StorageOwner[]
  retired?: Partial<Record<StorageOwner, string[]>>
}
interface Protection {
  encrypt: (s: string) => string
  decrypt: (s: string) => string
}
export function storageOwner(id: string): StorageOwner {
  if (id === 'object-storage' || id === 'time-album') return id
  throw Error('对象存储配置未授权')
}
function fieldError(field: string, message: string) {
  return Object.assign(Error(message), { profileField: field })
}
function normalizeProfile(
  input: ProfileInput,
  owner: StorageOwner,
  old?: ObjectStorageProfile,
): ObjectStorageProfile {
  if (!input || typeof input.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(input.id))
    throw fieldError('id', '配置 ID 无效')
  if (input.revision !== undefined && old && input.revision !== old.revision)
    throw Error('配置已更改，请刷新')
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  const endpoint = typeof input.endpoint === 'string' ? input.endpoint.trim() : ''
  const provider = input.provider
  const region =
    input.region == null
      ? 'us-east-1'
      : typeof input.region === 'string'
        ? input.region.trim() || 'us-east-1'
        : ''
  if (!name || name.length > 180) throw fieldError('name', '对象存储配置无效')
  if (!endpoint || endpoint.length > 2048) throw fieldError('endpoint', '对象存储配置无效')
  if (!provider || !['s3', 'oss', 'cos', 'minio', 'r2', 'custom'].includes(provider))
    throw fieldError('provider', '对象存储配置无效')
  if (!/^[A-Za-z0-9-]{1,128}$/.test(region)) throw fieldError('region', '对象存储配置无效')
  const url = new URL(
    endpoint.includes('://') ? endpoint : (input.useSSL === false ? 'http://' : 'https://') + endpoint,
  )
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.hash ||
    url.search ||
    url.pathname !== '/'
  )
    throw Error('对象存储 Endpoint 无效')
  const identity = (p: ProfileInput) =>
    [p.endpoint, p.provider, p.region || 'us-east-1', p.pathStyle === true, p.useSSL !== false].join('|')
  const hasKey = typeof input.accessKeyId === 'string' && input.accessKeyId.length > 0
  const hasSecret = typeof input.secretAccessKey === 'string' && input.secretAccessKey.length > 0
  if (hasKey !== hasSecret || (!hasKey && (!old || identity(old) !== identity(input))))
    throw fieldError('credentials', '请为当前连接输入一对新密钥')
  const accessKeyId = hasKey ? input.accessKeyId! : old!.accessKeyId,
    secretAccessKey = hasSecret ? input.secretAccessKey! : old!.secretAccessKey
  if (
    accessKeyId.length > 512 ||
    secretAccessKey.length > 4096 ||
    /[\r\n]/.test(accessKeyId + secretAccessKey)
  )
    throw fieldError('credentials', '凭据格式无效')
  let customDomain: string | undefined
  if (input.customDomain) {
    if (!URL.canParse(input.customDomain)) throw fieldError('customDomain', 'CDN 地址无效')
    const cdn = new URL(input.customDomain)
    if (!['http:', 'https:'].includes(cdn.protocol) || cdn.username || cdn.password || cdn.search || cdn.hash)
      throw fieldError('customDomain', 'CDN 地址无效')
    customDomain = cdn.href.replace(/\/$/, '')
  }
  if (
    input.defaultBucket !== undefined &&
    (typeof input.defaultBucket !== 'string' || input.defaultBucket.length > 255)
  )
    throw fieldError('defaultBucket', '存储桶名称无效')
  return {
    id: input.id,
    name,
    provider,
    endpoint,
    region,
    accessKeyId,
    secretAccessKey,
    defaultBucket: input.defaultBucket,
    customDomain,
    pathStyle: input.pathStyle === true,
    useSSL: input.useSSL !== false,
    createdAt: old?.createdAt ?? (Number.isFinite(input.createdAt) ? input.createdAt! : Date.now()),
    lastUsedAt: input.lastUsedAt,
    revision: (old?.revision ?? 0) + 1,
    owner,
  }
}
function publicProfile(p: ObjectStorageProfile): PublicProfile {
  const { accessKeyId, secretAccessKey, ...meta } = p
  return { ...meta, hasCredentials: Boolean(accessKeyId && secretAccessKey) }
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

// The old S3 clients used only protocol and host when the endpoint was an explicit HTTP(S) URL.
function legacyOrigin(input: Record<string, unknown>): URL {
  if (typeof input.endpoint !== 'string') throw Error('旧端点无效')
  const value = input.endpoint.trim()
  if (!value || /[\\\u0000-\u001f]/.test(value)) throw Error('旧端点无效')
  const explicit = /^https?:\/\//i.test(value)
  if (explicit ? !/^https?:\/\/[^/?#]/i.test(value) : !/^[^/?#]+\/?$/.test(value)) throw Error('旧端点无效')
  const url = new URL(explicit ? value : (input.useSSL === false ? 'http://' : 'https://') + value)
  if (
    !url.hostname ||
    url.username ||
    url.password ||
    (!explicit && (url.pathname !== '/' || url.search || url.hash))
  ) {
    throw Error('旧端点无效')
  }
  return url
}
function safeLegacyFields(input: Record<string, unknown>, url: URL) {
  return {
    ...input,
    endpoint: url.origin,
    useSSL: url.protocol === 'https:',
    lastUsedAt:
      typeof input.lastUsedAt === 'number' && Number.isFinite(input.lastUsedAt)
        ? input.lastUsedAt
        : undefined,
  }
}
const fingerprint = (value: unknown) =>
  createHash('sha256')
    .update(JSON.stringify(value) ?? 'null')
    .digest('hex')

function mergeLegacy(
  state: State,
  owner: StorageOwner,
  source: Source,
  value: unknown,
  holdUnmatched = false,
) {
  const known = new Map(state.profiles.filter((p) => p.owner === owner).map((p) => [p.id, p]))
  const recovered = new Set(
    (state.recovery ?? []).filter((p) => p.owner === owner && p.source === source).map((p) => p.fingerprint),
  )
  const retired = new Set(state.retired?.[owner] ?? [])
  function keep(original: unknown, position: number | null, reason: RecoveryReason, field?: string) {
    const signature = fingerprint(original)
    if (recovered.has(signature)) return
    recovered.add(signature)
    ;(state.recovery ??= []).push({
      ref: randomUUID(),
      owner,
      source,
      position,
      reason,
      fields: field ? [field] : undefined,
      fingerprint: signature,
      original,
    })
  }
  if (!Array.isArray(value) || value.length > 1000) {
    keep(value, null, 'invalid-document')
    return
  }
  for (const [index, item] of value.entries()) {
    try {
      if (!record(item)) throw Error('旧配置无效')
      if (typeof item.id === 'string' && retired.has(item.id)) continue
      if (recovered.has(fingerprint(item))) continue
      let url: URL
      try {
        url = legacyOrigin(item)
      } catch {
        throw fieldError('endpoint', '旧端点无效')
      }
      const profile = normalizeProfile(safeLegacyFields(item, url) as ProfileInput, owner)
      const existing = known.get(profile.id)
      if (!existing && holdUnmatched) {
        keep(item, index + 1, 'previously-migrated')
      } else if (!existing) {
        known.set(profile.id, profile)
        state.profiles.push(profile)
      } else if (
        existing.accessKeyId !== profile.accessKeyId ||
        existing.secretAccessKey !== profile.secretAccessKey ||
        legacyOrigin({ ...existing }).origin !== profile.endpoint ||
        existing.region !== profile.region ||
        existing.provider !== profile.provider ||
        existing.pathStyle !== profile.pathStyle ||
        existing.defaultBucket !== profile.defaultBucket ||
        existing.customDomain !== profile.customDomain
      ) {
        keep(item, index + 1, 'conflicting-profile')
      }
    } catch (error) {
      keep(
        item,
        index + 1,
        'invalid-profile',
        record(error) && typeof error.profileField === 'string' ? error.profileField : undefined,
      )
    }
  }
}

export class ObjectProfileVault {
  private queue: Promise<unknown> = Promise.resolve()
  private file: string
  private protection: Protection
  constructor(file: string, protection: Protection) {
    this.file = file
    this.protection = protection
  }
  private run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn)
    this.queue = next.catch(() => {})
    return next
  }
  private async write(state: State) {
    const sealed = this.protection.encrypt(JSON.stringify(state))
    if (!sealed || this.protection.decrypt(sealed) !== JSON.stringify(state)) throw Error('凭据保护失败')
    const temp = this.file + '.' + randomUUID() + '.tmp'
    await mkdir(dirname(this.file), { recursive: true })
    try {
      await writeFile(temp, JSON.stringify({ version: 2, sealed }), { mode: 0o600, flag: 'wx' })
      await rename(temp, this.file)
    } finally {
      await unlink(temp).catch(() => {})
    }
  }
  private async read(): Promise<State> {
    let raw: string
    try {
      raw = await readFile(this.file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { profiles: [], migrated: [] }
      throw err
    }
    let value
    try {
      value = JSON.parse(raw.replace(/^\uFEFF/, ''))
    } catch (error) {
      if (!raw.trimStart().startsWith('[')) throw error
      const next: State = { profiles: [], migrated: [] }
      mergeLegacy(next, 'object-storage', 'host', raw)
      await this.write(next)
      return next
    }
    if (Array.isArray(value)) {
      const next: State = { profiles: [], migrated: [] }
      mergeLegacy(next, 'object-storage', 'host', value)
      await this.write(next)
      return next
    }
    if (value?.version !== 2 || typeof value.sealed !== 'string') throw Error('对象存储配置格式无效')
    const state = JSON.parse(this.protection.decrypt(value.sealed))
    if (!Array.isArray(state.profiles) || !Array.isArray(state.migrated)) throw Error('对象存储配置损坏')
    return state
  }
  list(owner: StorageOwner) {
    return this.run(async () =>
      (await this.read()).profiles.filter((p) => p.owner === owner).map(publicProfile),
    )
  }
  credentials(owner: StorageOwner, id: string) {
    return this.run(async () => {
      const p = (await this.read()).profiles.find((p) => p.owner === owner && p.id === id)
      if (!p) throw Error('未找到对象存储配置')
      return p
    })
  }
  draft(owner: StorageOwner, input: ProfileInput) {
    return this.run(async () =>
      normalizeProfile(
        input,
        owner,
        (await this.read()).profiles.find((p) => p.owner === owner && p.id === input.id),
      ),
    )
  }
  save(owner: StorageOwner, input: ProfileInput) {
    return this.run(async () => {
      const state = await this.read(),
        index = state.profiles.findIndex((p) => p.owner === owner && p.id === input.id)
      const profile = normalizeProfile(input, owner, state.profiles[index])
      if (index >= 0) state.profiles[index] = profile
      else state.profiles.push(profile)
      await this.write(state)
      return publicProfile(profile)
    })
  }
  remove(owner: StorageOwner, id: string) {
    return this.run(async () => {
      const state = await this.read()
      if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw Error('配置 ID 无效')
      state.profiles = state.profiles.filter((p) => p.owner !== owner || p.id !== id)
      state.retired ??= {}
      const ids = state.retired[owner] ?? []
      if (!ids.includes(id)) ids.push(id)
      state.retired[owner] = ids
      await this.write(state)
      return true
    })
  }

  migrate(owner: StorageOwner, list: ProfileInput[]) {
    return this.run(async () => {
      const state = await this.read()
      if (!Array.isArray(list) || list.length > 1000) throw Error('旧配置数量无效')
      // An older renderer erases the cache on true. A changed snapshot must first reach trusted startup.
      if (state.migrated.includes(owner)) return state.browserReceipts?.[owner] === fingerprint(list)
      mergeLegacy(state, owner, 'browser', list)
      state.migrated.push(owner)
      ;(state.browserReceipts ??= {})[owner] = fingerprint(list)
      await this.write(state)
      return true
    })
  }
  // Trusted startup reads the same origin again if the renderer changed its cache during encryption.
  migrateBrowser(owner: StorageOwner, raw: string) {
    return this.run(async () => {
      if (typeof raw !== 'string' || raw.length > 8 * 1024 * 1024) throw Error('旧配置过大')
      let data: unknown = raw
      try {
        data = JSON.parse(raw)
      } catch {}
      const state = await this.read(),
        signature = fingerprint(data)
      if (state.browserReceipts?.[owner] === signature) return true
      mergeLegacy(
        state,
        owner,
        'browser',
        data,
        state.migrated.includes(owner) && !state.browserReceipts?.[owner],
      )
      if (!state.migrated.includes(owner)) state.migrated.push(owner)
      ;(state.browserReceipts ??= {})[owner] = signature
      await this.write(state)
      return true
    })
  }
  listRecovery(owner: StorageOwner): Promise<RecoveryInfo[]> {
    return this.run(
      async () =>
        (await this.read()).recovery
          ?.filter((p) => p.owner === owner && !p.restored)
          .map(({ ref, owner, source, position, reason, linked, fields }) => ({
            ref,
            owner,
            source,
            position,
            reason,
            linked,
            fields,
          })) ?? [],
    )
  }
  recover(
    owner: StorageOwner,
    ref: string,
    correction: Partial<ObjectStorageProfile>,
    replacementId?: string,
  ) {
    return this.run(async () => {
      const state = await this.read(),
        item = state.recovery?.find((p) => p.owner === owner && p.ref === ref && !p.restored)
      if (!item || !record(correction)) throw Error('未找到可恢复的旧档案或修正格式无效')
      if (replacementId !== undefined) {
        const target = state.profiles.find((p) => p.owner === owner && p.id === replacementId)
        if (!target || Object.keys(correction).length) throw Error('需要同一插件内已重建的配置')
        item.linked = true
        await this.write(state)
        return publicProfile(target)
      }
      if (Object.hasOwn(correction, 'accessKeyId') !== Object.hasOwn(correction, 'secretAccessKey'))
        throw Error('请完整输入一对新密钥')
      const original = record(item.original) ? item.original : {}
      let oldUrl: URL | undefined
      try {
        oldUrl = legacyOrigin(original)
      } catch {}
      const candidate = {
        ...(oldUrl ? safeLegacyFields(original, oldUrl) : original),
        ...correction,
      } as ProfileInput
      const profile = normalizeProfile(candidate, owner)
      const supplied =
        typeof correction.accessKeyId === 'string' &&
        !!correction.accessKeyId &&
        typeof correction.secretAccessKey === 'string' &&
        !!correction.secretAccessKey
      if (!supplied && (!oldUrl || legacyOrigin({ ...profile }).origin !== oldUrl.origin)) {
        throw Error('改变原连接地址时请重新输入完整凭据')
      }
      if (state.profiles.some((p) => p.owner === owner && p.id === profile.id))
        throw Error('配置 ID 已存在，请使用新的 ID')
      state.profiles.push(profile)
      if (
        item.reason === 'invalid-document' ||
        (supplied &&
          (original.secretAccessKey !== profile.secretAccessKey ||
            original.accessKeyId !== profile.accessKeyId))
      )
        item.linked = true
      else item.restored = true
      await this.write(state)
      return publicProfile(profile)
    })
  }
  exportProfiles() {
    return this.run(async () => (await this.read()).profiles)
  }
  importProfiles(items: ObjectStorageProfile[], overwrite: boolean) {
    return this.run(async () => {
      const state = await this.read(),
        profiles = overwrite ? [] : [...state.profiles]
      if (!Array.isArray(items) || items.length > 2000) throw Error('对象存储配置过多')
      for (const item of items) {
        const owner = storageOwner(item.owner ?? 'object-storage'),
          i = profiles.findIndex((p) => p.owner === owner && p.id === item.id)
        const old = state.profiles.find((p) => p.owner === owner && p.id === item.id)
        const profile = normalizeProfile({ ...item, revision: undefined }, owner, old)
        if (i < 0) profiles.push(profile)
        else profiles[i] = profile
      }
      await this.write({ ...state, profiles })
      return true
    })
  }
}
