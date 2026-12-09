import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'
import {
  DEFAULT_KB_CONNECTOR_SYNC,
  KB_ENTRY_TYPE_ID_RE,
  type KbConnectorConfig,
  type KbConnectorInput,
  type KbConnectorSyncSettings,
  type KbConnectorView,
  type KbEntryType,
  type KbPrivacy
} from '../../../shared/kb.ts'

export interface KbConnectorStoreDeps {
  configPath: string
  encrypt: (plain: string) => string
  decrypt: (cipher: string) => string
  now?: () => string
  makeId?: () => string
}

interface StoredConnector extends KbConnectorConfig {
  secretCipher?: string
}

interface ConnectorFile {
  version: 1
  connectors: StoredConnector[]
}

const CONTROL_CHAR_RE = new RegExp('[\\u0000-\\u001f\\u007f]')
const SCOPE_KEY_RE = /^[A-Za-z0-9_.-]{1,64}$/
const SPACE_ILLEGAL_RE = /[\\/:*?"<>|]/

export function checkBalancedParens(text: string): boolean {
  let depth = 0
  let inSingle = false
  let inDouble = false
  for (const ch of text) {
    if (inSingle) {
      if (ch === "'") inSingle = false
      continue
    }
    if (inDouble) {
      if (ch === '"') inDouble = false
      continue
    }
    if (ch === "'") inSingle = true
    else if (ch === '"') inDouble = true
    else if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth < 0) return false
    }
  }
  return depth === 0 && !inSingle && !inDouble
}

function isPrivateOrLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  if (host === 'localhost' || host === '::1' || host === '[::1]') return true
  if (!host.includes('.') && !host.includes(':')) return true
  if (/\.(local|internal|lan|corp|home|intranet)$/.test(host)) return true
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])]
    if (a === 10 || a === 127) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 169 && b === 254) return true
    return false
  }
  if (host.includes(':')) {
    return (
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      host.startsWith('fe8') ||
      host.startsWith('fe9') ||
      host.startsWith('fea') ||
      host.startsWith('feb')
    )
  }
  return false
}

/** Normalize and validate a connector base URL (context paths allowed, credentials/query rejected). */
export function normalizeBaseUrl(raw: string): string {
  const text = String(raw ?? '').trim()
  let url: URL
  try {
    url = new URL(text)
  } catch {
    throw new Error('服务地址无效')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('服务地址无效：仅支持 http/https')
  if (url.username || url.password) throw new Error('服务地址不能内嵌用户名密码')
  if (url.search || url.hash) throw new Error('服务地址不能包含查询参数或片段')
  if (url.protocol === 'http:' && !isPrivateOrLocalHost(url.hostname)) {
    throw new Error('公网地址必须使用 https（避免凭据明文传输）')
  }
  const pathname = url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, '')
  return `${url.origin}${pathname}`
}

function sanitizeStringList(raw: unknown, maxItems: number, maxLen: number): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const value = item.trim()
    if (!value || value.length > maxLen || CONTROL_CHAR_RE.test(value)) continue
    if (seen.has(value)) continue
    seen.add(value)
    out.push(value)
    if (out.length >= maxItems) break
  }
  return out
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

function normalizeSyncSettings(raw: unknown): KbConnectorSyncSettings {
  const base = { ...DEFAULT_KB_CONNECTOR_SYNC }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base
  const r = raw as Record<string, unknown>
  return {
    enabled: r.enabled === true,
    intervalMinutes: clampInt(r.intervalMinutes, base.intervalMinutes, 5, 1440),
    includeComments: r.includeComments !== false,
    reprocessAiOnSync: r.reprocessAiOnSync === true,
    directConnection: r.directConnection === true,
    allowSelfSignedCert: r.allowSelfSignedCert === true,
    maxItems: clampInt(r.maxItems, base.maxItems, 1, 50000),
    requestIntervalMs: clampInt(r.requestIntervalMs, base.requestIntervalMs, 0, 5000)
  }
}

function validateInput(input: KbConnectorInput): Omit<KbConnectorConfig, 'id' | 'createdAt' | 'updatedAt'> {
  if (!input || typeof input !== 'object') throw new Error('连接器参数无效')
  if (input.provider !== 'confluence' && input.provider !== 'jira') throw new Error('连接器类型无效')
  const label = String(input.label ?? '').trim()
  if (!label || label.length > 40 || CONTROL_CHAR_RE.test(label)) throw new Error('连接器名称无效（1–40 字）')
  const baseUrl = normalizeBaseUrl(input.baseUrl)

  const authMode = input.auth?.mode
  if (authMode !== 'pat' && authMode !== 'basic') throw new Error('认证方式无效')
  let username: string | undefined
  if (authMode === 'basic') {
    username = String(input.auth.username ?? '').trim()
    if (!username || username.length > 128 || CONTROL_CHAR_RE.test(username)) throw new Error('Basic 认证需要用户名')
  }
  const secret = input.auth.secret
  if (secret !== undefined && (typeof secret !== 'string' || secret.length > 4096 || CONTROL_CHAR_RE.test(secret))) {
    throw new Error('凭据无效')
  }

  const scopeRaw = (input.scope ?? {}) as KbConnectorInput['scope']
  const spaceKeys = sanitizeStringList(scopeRaw.spaceKeys, 50, 64).filter((k) => SCOPE_KEY_RE.test(k))
  const projectKeys = sanitizeStringList(scopeRaw.projectKeys, 50, 64).filter((k) => SCOPE_KEY_RE.test(k))
  const labels = sanitizeStringList(scopeRaw.labels, 20, 80)
  const extraCql = typeof scopeRaw.extraCql === 'string' ? scopeRaw.extraCql.trim() : ''
  const extraJql = typeof scopeRaw.extraJql === 'string' ? scopeRaw.extraJql.trim() : ''
  if (extraCql.length > 2000 || extraJql.length > 2000) throw new Error('附加过滤条件过长')
  if (extraJql && !checkBalancedParens(extraJql)) throw new Error('JQL 括号不匹配')
  if (extraCql && !checkBalancedParens(extraCql)) throw new Error('CQL 括号不匹配')

  const targetRaw = (input.target ?? {}) as KbConnectorInput['target']
  const space = String(targetRaw.space ?? '').trim()
  if (!space || space.length > 40 || SPACE_ILLEGAL_RE.test(space) || CONTROL_CHAR_RE.test(space) || space.startsWith('.')) {
    throw new Error('目标知识库空间无效')
  }
  const entryTypeRaw = String(targetRaw.entryType ?? 'reference').trim().toLowerCase()
  const entryType: KbEntryType = KB_ENTRY_TYPE_ID_RE.test(entryTypeRaw) ? entryTypeRaw : 'reference'
  const privacy: KbPrivacy = targetRaw.privacy === 'normal' ? 'normal' : 'private'
  const category = typeof targetRaw.category === 'string' ? targetRaw.category.trim().slice(0, 120) : ''

  const sync = normalizeSyncSettings(input.sync)
  if (
    typeof input.sync?.intervalMinutes === 'number' &&
    (input.sync.intervalMinutes < 5 || input.sync.intervalMinutes > 1440)
  ) {
    throw new Error('同步间隔必须在 5–1440 分钟之间')
  }
  if (sync.enabled) {
    if (input.provider === 'confluence' && spaceKeys.length === 0) throw new Error('启用自动同步前至少选择一个空间')
    if (input.provider === 'jira' && projectKeys.length === 0) throw new Error('启用自动同步前至少选择一个项目')
  }

  return {
    provider: input.provider,
    label,
    baseUrl,
    auth: authMode === 'basic' ? { mode: 'basic', username } : { mode: 'pat' },
    scope: {
      ...(spaceKeys.length ? { spaceKeys } : {}),
      ...(projectKeys.length ? { projectKeys } : {}),
      ...(labels.length ? { labels } : {}),
      ...(extraCql ? { extraCql } : {}),
      ...(extraJql ? { extraJql } : {})
    },
    target: {
      space,
      ...(category ? { category } : {}),
      entryType,
      privacy,
      mirrorPageTree: targetRaw.mirrorPageTree === true
    },
    sync
  }
}

function toView(stored: StoredConnector): KbConnectorView {
  const hasSecret = Boolean(stored.secretCipher)
  return {
    id: stored.id,
    provider: stored.provider,
    label: stored.label,
    baseUrl: stored.baseUrl,
    auth: {
      mode: stored.auth.mode,
      ...(stored.auth.username ? { username: stored.auth.username } : {}),
      hasSecret,
      ...(hasSecret ? { maskedSecret: '********' } : {})
    },
    scope: stored.scope,
    target: stored.target,
    sync: stored.sync,
    createdAt: stored.createdAt,
    updatedAt: stored.updatedAt
  }
}

function stripSecret(stored: StoredConnector): KbConnectorConfig {
  const { secretCipher: _drop, ...rest } = stored
  return rest
}

export class KbConnectorStore {
  private readonly deps: Required<Pick<KbConnectorStoreDeps, 'now' | 'makeId'>> & KbConnectorStoreDeps
  private connectors: StoredConnector[] = []
  private loaded = false

  constructor(deps: KbConnectorStoreDeps) {
    this.deps = {
      ...deps,
      now: deps.now ?? (() => new Date().toISOString()),
      makeId: deps.makeId ?? (() => randomUUID())
    }
  }

  public async init(): Promise<void> {
    this.connectors = []
    try {
      const text = await readFile(this.deps.configPath, 'utf8')
      const parsed = JSON.parse(text) as Partial<ConnectorFile>
      const list = Array.isArray(parsed.connectors) ? parsed.connectors : []
      for (const item of list) {
        const normalized = this.normalizeStored(item)
        if (normalized) this.connectors.push(normalized)
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code !== 'ENOENT') {
        try {
          await rename(this.deps.configPath, `${this.deps.configPath}.bak`)
        } catch {
          // ignore backup failure
        }
      }
    }
    this.loaded = true
  }

  private normalizeStored(raw: unknown): StoredConnector | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const r = raw as Record<string, unknown>
    const id = typeof r.id === 'string' ? r.id.trim() : ''
    const provider = r.provider === 'jira' ? 'jira' : r.provider === 'confluence' ? 'confluence' : null
    const label = typeof r.label === 'string' ? r.label.trim() : ''
    if (!id || !provider || !label) return null
    let baseUrl = ''
    try {
      baseUrl = normalizeBaseUrl(String(r.baseUrl ?? ''))
    } catch {
      return null
    }
    const authRaw = (r.auth && typeof r.auth === 'object' ? r.auth : {}) as Record<string, unknown>
    const auth: KbConnectorConfig['auth'] =
      authRaw.mode === 'basic'
        ? { mode: 'basic', username: typeof authRaw.username === 'string' ? authRaw.username : undefined }
        : { mode: 'pat' }
    const scopeRaw = (r.scope && typeof r.scope === 'object' ? r.scope : {}) as Record<string, unknown>
    const targetRaw = (r.target && typeof r.target === 'object' ? r.target : {}) as Record<string, unknown>
    const space = typeof targetRaw.space === 'string' ? targetRaw.space.trim() : ''
    if (!space) return null
    const createdAt = typeof r.createdAt === 'string' ? r.createdAt : this.deps.now()
    const updatedAt = typeof r.updatedAt === 'string' ? r.updatedAt : createdAt
    return {
      id,
      provider,
      label,
      baseUrl,
      auth,
      scope: {
        ...(Array.isArray(scopeRaw.spaceKeys) ? { spaceKeys: sanitizeStringList(scopeRaw.spaceKeys, 50, 64) } : {}),
        ...(Array.isArray(scopeRaw.projectKeys)
          ? { projectKeys: sanitizeStringList(scopeRaw.projectKeys, 50, 64) }
          : {}),
        ...(Array.isArray(scopeRaw.labels) ? { labels: sanitizeStringList(scopeRaw.labels, 20, 80) } : {}),
        ...(typeof scopeRaw.extraCql === 'string' && scopeRaw.extraCql.trim() ? { extraCql: scopeRaw.extraCql.trim() } : {}),
        ...(typeof scopeRaw.extraJql === 'string' && scopeRaw.extraJql.trim() ? { extraJql: scopeRaw.extraJql.trim() } : {})
      },
      target: {
        space,
        ...(typeof targetRaw.category === 'string' && targetRaw.category.trim()
          ? { category: targetRaw.category.trim() }
          : {}),
        entryType:
          typeof targetRaw.entryType === 'string' && KB_ENTRY_TYPE_ID_RE.test(targetRaw.entryType)
            ? targetRaw.entryType
            : 'reference',
        privacy: targetRaw.privacy === 'normal' ? 'normal' : 'private',
        mirrorPageTree: targetRaw.mirrorPageTree === true
      },
      sync: normalizeSyncSettings(r.sync),
      createdAt,
      updatedAt,
      ...(typeof r.secretCipher === 'string' && r.secretCipher ? { secretCipher: r.secretCipher } : {})
    }
  }

  private async persist(): Promise<void> {
    await mkdir(dirname(this.deps.configPath), { recursive: true })
    const payload: ConnectorFile = { version: 1, connectors: this.connectors }
    const tempPath = `${this.deps.configPath}.${randomUUID()}.tmp`
    const handle = await open(tempPath, 'wx', 0o600)
    try {
      await handle.writeFile(JSON.stringify(payload, null, 2), 'utf8')
      await handle.sync()
      await handle.close()
      await rename(tempPath, this.deps.configPath)
    } finally {
      await handle.close().catch(() => {})
      await unlink(tempPath).catch(() => {})
    }
  }

  private ensureLoaded(): void {
    if (!this.loaded) throw new Error('连接器配置尚未初始化')
  }

  public list(): KbConnectorConfig[] {
    this.ensureLoaded()
    return this.connectors.map(stripSecret)
  }

  public listViews(): KbConnectorView[] {
    this.ensureLoaded()
    return this.connectors.map(toView)
  }

  public getConfig(id: string): KbConnectorConfig | undefined {
    this.ensureLoaded()
    const found = this.connectors.find((c) => c.id === id)
    return found ? stripSecret(found) : undefined
  }

  /** Main-process only: decrypted credential. Never expose over IPC. */
  public getSecret(id: string): string | undefined {
    this.ensureLoaded()
    const found = this.connectors.find((c) => c.id === id)
    if (!found?.secretCipher) return undefined
    try {
      return this.deps.decrypt(found.secretCipher)
    } catch {
      return undefined
    }
  }

  public hasSecret(id: string): boolean {
    this.ensureLoaded()
    return Boolean(this.connectors.find((c) => c.id === id)?.secretCipher)
  }

  public async save(input: KbConnectorInput): Promise<KbConnectorView> {
    this.ensureLoaded()
    const fields = validateInput(input)
    const now = this.deps.now()
    const existingId = input.id?.trim() || ''
    const existingIdx = existingId ? this.connectors.findIndex((c) => c.id === existingId) : -1
    const secret = input.auth.secret?.trim() ?? ''

    let stored: StoredConnector
    if (existingIdx >= 0) {
      const existing = this.connectors[existingIdx]
      stored = {
        ...existing,
        ...fields,
        id: existing.id,
        createdAt: existing.createdAt,
        updatedAt: now,
        ...(secret ? { secretCipher: this.deps.encrypt(secret) } : {})
      }
      if (!secret && !stored.secretCipher) {
        throw new Error('首次保存连接器需要填写凭据（PAT 或密码）')
      }
      this.connectors[existingIdx] = stored
    } else {
      if (!secret) throw new Error('首次保存连接器需要填写凭据（PAT 或密码）')
      stored = {
        ...fields,
        id: this.deps.makeId(),
        createdAt: now,
        updatedAt: now,
        secretCipher: this.deps.encrypt(secret)
      }
      this.connectors.push(stored)
    }
    await this.persist()
    return toView(stored)
  }

  public async delete(id: string): Promise<boolean> {
    this.ensureLoaded()
    const idx = this.connectors.findIndex((c) => c.id === id)
    if (idx < 0) return false
    this.connectors.splice(idx, 1)
    await this.persist()
    return true
  }

  /** Configs only — credentials are intentionally excluded from backups. */
  public exportForBackup(): KbConnectorConfig[] {
    this.ensureLoaded()
    return this.list()
  }

  public async importFromBackup(configs: unknown): Promise<number> {
    this.ensureLoaded()
    if (!Array.isArray(configs)) return 0
    let count = 0
    for (const raw of configs) {
      const normalized = this.normalizeStored(raw)
      if (!normalized) continue
      // Backups must never carry credentials: drop any incoming secretCipher,
      // preserving only an already-stored local credential on merge.
      delete normalized.secretCipher
      const idx = this.connectors.findIndex((c) => c.id === normalized.id)
      const existingSecret = idx >= 0 ? this.connectors[idx].secretCipher : undefined
      const merged: StoredConnector = {
        ...normalized,
        ...(existingSecret ? { secretCipher: existingSecret } : {})
      }
      if (idx >= 0) this.connectors[idx] = merged
      else this.connectors.push(merged)
      count += 1
    }
    if (count > 0) await this.persist()
    return count
  }
}
