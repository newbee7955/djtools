import { readFile, writeFile, rename, unlink, mkdir } from 'node:fs/promises'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'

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
interface State {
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
function normalizeProfile(
  input: ProfileInput,
  owner: StorageOwner,
  old?: ObjectStorageProfile,
): ObjectStorageProfile {
  if (!input || typeof input.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(input.id))
    throw Error('配置 ID 无效')
  if (input.revision !== undefined && old && input.revision !== old.revision)
    throw Error('配置已更改，请刷新')
  const name = input.name?.trim(),
    endpoint = input.endpoint?.trim(),
    provider = input.provider,
    region = input.region?.trim() || 'us-east-1'
  if (
    !name ||
    name.length > 180 ||
    !endpoint ||
    endpoint.length > 2048 ||
    !provider ||
    !['s3', 'oss', 'cos', 'minio', 'r2', 'custom'].includes(provider) ||
    !/^[A-Za-z0-9-]{1,128}$/.test(region)
  )
    throw Error('对象存储配置无效')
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
    throw Error('请为当前连接输入一对新密钥')
  const accessKeyId = hasKey ? input.accessKeyId! : old!.accessKeyId,
    secretAccessKey = hasSecret ? input.secretAccessKey! : old!.secretAccessKey
  if (
    accessKeyId.length > 512 ||
    secretAccessKey.length > 4096 ||
    /[\r\n]/.test(accessKeyId + secretAccessKey)
  )
    throw Error('凭据格式无效')
  let customDomain: string | undefined
  if (input.customDomain) {
    const cdn = new URL(input.customDomain)
    if (!['http:', 'https:'].includes(cdn.protocol) || cdn.username || cdn.password || cdn.search || cdn.hash)
      throw Error('CDN 地址无效')
    customDomain = cdn.href.replace(/\/$/, '')
  }
  if (
    input.defaultBucket !== undefined &&
    (typeof input.defaultBucket !== 'string' || input.defaultBucket.length > 255)
  )
    throw Error('存储桶名称无效')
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
    const value = JSON.parse(raw)
    if (Array.isArray(value)) {
      const next: State = { profiles: value.map((p) => normalizeProfile(p, 'object-storage')), migrated: [] }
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
      if (!state.migrated.includes(owner)) {
        state.retired ??= {}
        const ids = state.retired[owner] ?? []
        if (!ids.includes(id)) ids.push(id)
        state.retired[owner] = ids
      }
      await this.write(state)
      return true
    })
  }
  migrate(owner: StorageOwner, list: ProfileInput[]) {
    return this.run(async () => {
      const state = await this.read()
      if (state.migrated.includes(owner)) return true
      if (!Array.isArray(list) || list.length > 1000) throw Error('旧配置数量无效')
      for (const p of list) {
        if (
          !state.retired?.[owner]?.includes(p.id) &&
          !state.profiles.some((old) => old.owner === owner && old.id === p.id)
        )
          state.profiles.push(normalizeProfile(p, owner))
      }
      state.migrated.push(owner)
      if (state.retired) delete state.retired[owner]
      await this.write(state)
      return true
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
