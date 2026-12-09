import { mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  DEFAULT_CLIPBOARD_SHORTCUT,
  DEFAULT_FILE_INGEST_MODE,
  DEFAULT_KB_ENTRY_TYPES,
  DEFAULT_KB_SPACES,
  DEFAULT_MAX_ATTACHMENT_BYTES,
  DEFAULT_SCREENSHOT_SHORTCUT,
  KB_ENTRY_TYPES,
  KB_ENTRY_TYPE_ID_RE,
  KB_RESERVED_INBOX_SPACE,
  type KbConfig,
  type KbConnectorConfig,
  type KbEntryTypeConfig,
  type KbEntryTypeFieldDef,
  type KbFileIngestMode,
  type KbMetaFile,
  type KbSpaceConfig
} from '../../shared/kb.ts'

const INVALID_SPACE_RE = /[\\/:*?"<>|\u0000-\u001f]|^[. ]|[. ]$|^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const FIELD_KEY_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,31}$/
const BUILTIN_ENTRY_TYPE_SET = new Set<string>(KB_ENTRY_TYPES)
const MAX_ENTRY_TYPES = 30
const MAX_ENTRY_TYPE_FIELDS = 8
const MAX_BACKUP_ATTACHMENT_BYTES = 1024 * 1024 * 1024
const MAX_SHORTCUT_LENGTH = 100

export interface KbBackupPayload {
  rootDir?: string
  spaces?: KbSpaceConfig[]
  entryTypes?: KbEntryTypeConfig[]
  clipboardShortcut?: string
  screenshotShortcut?: string
  maxAttachmentBytes?: number
  fileIngestMode?: KbFileIngestMode
  aiEnabled?: boolean
  contextMenuEnabled?: boolean
  consentedCloudModels?: string[]
  /** Connector configs only — credentials are never included in backups. */
  kbConnectors?: KbConnectorConfig[]
}

function cloneEntryTypes(entryTypes: KbEntryTypeConfig[]): KbEntryTypeConfig[] {
  return entryTypes.map((item) => ({
    id: item.id,
    label: item.label,
    ...(item.description !== undefined ? { description: item.description } : {}),
    ...(item.builtin !== undefined ? { builtin: item.builtin } : {}),
    fields: item.fields.map((f) => ({ key: f.key, label: f.label, kind: f.kind }))
  }))
}

function getDefaultKnowledgeType(): KbEntryTypeConfig {
  const def = DEFAULT_KB_ENTRY_TYPES.find((t) => t.id === 'knowledge') ?? DEFAULT_KB_ENTRY_TYPES[0]
  return cloneEntryTypes([def])[0]
}

function sanitizeBackupEntryTypes(rawTypes: unknown): KbEntryTypeConfig[] {
  if (!Array.isArray(rawTypes)) return []
  const seenIds = new Set<string>()
  const valid: KbEntryTypeConfig[] = []
  for (const item of rawTypes) {
    if (valid.length >= MAX_ENTRY_TYPES) break
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const candidate = item as Partial<KbEntryTypeConfig>
    const id = typeof candidate.id === 'string' ? candidate.id.trim() : ''
    if (!KB_ENTRY_TYPE_ID_RE.test(id) || seenIds.has(id)) continue
    if (typeof candidate.label !== 'string' || CONTROL_CHAR_RE.test(candidate.label)) continue
    const label = candidate.label.trim()
    if (!label || label.length > 24) continue
    let description: string | undefined
    if (candidate.description !== undefined) {
      if (typeof candidate.description !== 'string' || CONTROL_CHAR_RE.test(candidate.description)) continue
      const trimmedDesc = candidate.description.trim()
      if (trimmedDesc.length > 120) continue
      if (trimmedDesc) description = trimmedDesc
    }
    if (!Array.isArray(candidate.fields) || candidate.fields.length < 1 || candidate.fields.length > MAX_ENTRY_TYPE_FIELDS) {
      continue
    }
    const seenKeys = new Set<string>()
    const cleanFields: KbEntryTypeFieldDef[] = []
    let fieldsValid = true
    for (const rawField of candidate.fields) {
      if (!rawField || typeof rawField !== 'object' || Array.isArray(rawField)) {
        fieldsValid = false
        break
      }
      const f = rawField as Partial<KbEntryTypeFieldDef>
      const key = typeof f.key === 'string' ? f.key.trim() : ''
      if (typeof f.label !== 'string' || CONTROL_CHAR_RE.test(f.label)) {
        fieldsValid = false
        break
      }
      const fieldLabel = f.label.trim()
      if (!FIELD_KEY_RE.test(key) || seenKeys.has(key) || !fieldLabel || fieldLabel.length > 24) {
        fieldsValid = false
        break
      }
      if (f.kind !== 'text' && f.kind !== 'list') {
        fieldsValid = false
        break
      }
      seenKeys.add(key)
      cleanFields.push({ key, label: fieldLabel, kind: f.kind })
    }
    if (!fieldsValid || cleanFields.length === 0) continue
    seenIds.add(id)
    valid.push({
      id,
      label,
      ...(description ? { description } : {}),
      builtin: BUILTIN_ENTRY_TYPE_SET.has(id),
      fields: cleanFields
    })
  }
  return valid
}

/** Validate and normalize knowledge base entry types, ensuring unique slugs, valid fields, and fallback `knowledge`. */
export function validateEntryTypes(entryTypes: KbEntryTypeConfig[]): KbEntryTypeConfig[] {
  if (!Array.isArray(entryTypes) || entryTypes.length === 0) {
    throw new Error('至少需要保留一个条目类型')
  }
  if (entryTypes.length > MAX_ENTRY_TYPES) {
    throw new Error(`条目类型数量不能超过 ${MAX_ENTRY_TYPES} 个`)
  }
  const seenIds = new Set<string>()
  const normalized: KbEntryTypeConfig[] = []

  for (const item of entryTypes) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('条目类型配置格式无效')
    }
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    if (!KB_ENTRY_TYPE_ID_RE.test(id)) {
      throw new Error(`条目类型 ID 无效：${id || '(空)'}`)
    }
    if (seenIds.has(id)) {
      throw new Error(`条目类型 ID 重复：${id}`)
    }
    if (typeof item.label !== 'string' || CONTROL_CHAR_RE.test(item.label)) {
      throw new Error(`条目类型「${id}」的名称无效`)
    }
    const label = item.label.trim()
    if (!label || label.length > 24) {
      throw new Error(`条目类型「${id}」的名称无效`)
    }
    let description: string | undefined
    if (item.description !== undefined) {
      if (typeof item.description !== 'string' || CONTROL_CHAR_RE.test(item.description)) {
        throw new Error(`条目类型「${id}」的描述格式无效`)
      }
      const trimmedDesc = item.description.trim()
      if (trimmedDesc.length > 120) {
        throw new Error(`条目类型「${id}」的描述不能超过 120 字`)
      }
      if (trimmedDesc) {
        description = trimmedDesc
      }
    }
    if (!Array.isArray(item.fields) || item.fields.length < 1 || item.fields.length > MAX_ENTRY_TYPE_FIELDS) {
      throw new Error(`条目类型「${id}」必须包含 1 到 ${MAX_ENTRY_TYPE_FIELDS} 个字段`)
    }
    const seenKeys = new Set<string>()
    const normalizedFields: KbEntryTypeFieldDef[] = []
    for (const field of item.fields) {
      if (!field || typeof field !== 'object' || Array.isArray(field)) {
        throw new Error(`条目类型「${id}」的字段格式无效`)
      }
      const key = typeof field.key === 'string' ? field.key.trim() : ''
      if (!FIELD_KEY_RE.test(key)) {
        throw new Error(`条目类型「${id}」的字段 key 无效：${key || '(空)'}`)
      }
      if (seenKeys.has(key)) {
        throw new Error(`条目类型「${id}」的字段 key 重复：${key}`)
      }
      if (typeof field.label !== 'string' || CONTROL_CHAR_RE.test(field.label)) {
        throw new Error(`条目类型「${id}」的字段「${key}」名称无效`)
      }
      const fieldLabel = field.label.trim()
      if (!fieldLabel || fieldLabel.length > 24) {
        throw new Error(`条目类型「${id}」的字段「${key}」名称无效`)
      }
      if (field.kind !== 'text' && field.kind !== 'list') {
        throw new Error(`条目类型「${id}」的字段「${key}」类型无效`)
      }
      seenKeys.add(key)
      normalizedFields.push({ key, label: fieldLabel, kind: field.kind })
    }
    seenIds.add(id)
    normalized.push({
      id,
      label,
      ...(description ? { description } : {}),
      builtin: BUILTIN_ENTRY_TYPE_SET.has(id),
      fields: normalizedFields
    })
  }

  if (!seenIds.has('knowledge')) {
    if (normalized.length >= MAX_ENTRY_TYPES) {
      throw new Error(`条目类型数量不能超过 ${MAX_ENTRY_TYPES} 个（需保留默认知识笔记类型）`)
    }
    normalized.push(getDefaultKnowledgeType())
  }

  return normalized
}

function normalizeFileIngestMode(value: unknown): KbFileIngestMode {
  return value === 'copy' ? 'copy' : DEFAULT_FILE_INGEST_MODE
}

function sanitizeConsentedCloudModels(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return Array.from(
    new Set(
      value
        .filter((m): m is string => typeof m === 'string')
        .map((m) => m.trim())
        .filter((m) => m.length > 0 && m.length <= 512)
    )
  )
}

function sanitizeBackupSpaces(rawSpaces: unknown): KbSpaceConfig[] {
  if (!Array.isArray(rawSpaces)) return []
  const seen = new Set<string>()
  const valid: KbSpaceConfig[] = []
  for (const item of rawSpaces) {
    if (!item || typeof item !== 'object') continue
    const candidate = item as Partial<KbSpaceConfig>
    const name = typeof candidate.name === 'string' ? candidate.name.trim() : ''
    if (!name || name.length > 40 || INVALID_SPACE_RE.test(name)) continue
    if (name === KB_RESERVED_INBOX_SPACE) continue
    if (/^assets$/i.test(name)) continue
    if (seen.has(name)) continue
    seen.add(name)
    valid.push({
      name,
      defaultPrivacy: candidate.defaultPrivacy === 'private' ? 'private' : 'normal'
    })
  }
  return valid
}

/** Validate and normalize user-defined knowledge base spaces, rejecting reserved names and invalid path segments. */
export function validateSpaces(spaces: KbSpaceConfig[]): KbSpaceConfig[] {
  if (!Array.isArray(spaces) || spaces.length === 0) {
    throw new Error('至少需要保留一个知识库空间')
  }
  const seen = new Set<string>()
  const normalized: KbSpaceConfig[] = []
  for (const item of spaces) {
    const name = typeof item?.name === 'string' ? item.name.trim() : ''
    if (!name || name.length > 40 || INVALID_SPACE_RE.test(name)) {
      throw new Error(`空间名称无效：${name || '(空)'}`)
    }
    if (name === KB_RESERVED_INBOX_SPACE) {
      throw new Error(`「${KB_RESERVED_INBOX_SPACE}」是保留空间，不能添加为用户空间`)
    }
    if (/^assets$/i.test(name)) {
      throw new Error(`「${name}」是保留目录，不能添加为用户空间`)
    }
    if (seen.has(name)) {
      throw new Error(`空间名称重复：${name}`)
    }
    seen.add(name)
    normalized.push({
      name,
      defaultPrivacy: item.defaultPrivacy === 'private' ? 'private' : 'normal'
    })
  }
  return normalized
}

async function atomicWriteJson(targetPath: string, data: unknown): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true })
  const tempPath = `${targetPath}.${randomUUID()}.tmp`
  const handle = await open(tempPath, 'wx', 0o600)
  try {
    await handle.writeFile(JSON.stringify(data, null, 2), 'utf8')
    await handle.sync()
    await handle.close()
    await rename(tempPath, targetPath)
  } finally {
    await handle.close().catch(() => {})
    await unlink(tempPath).catch(() => {})
  }
}

/** Initialize the knowledge base directory structure, metadata file, and .gitignore rule idempotently. */
export async function initKbDirectory(rootDir: string, spaces: KbSpaceConfig[]): Promise<KbMetaFile> {
  const trimmedRoot = typeof rootDir === 'string' ? rootDir.trim() : ''
  if (!trimmedRoot) {
    throw new Error('知识库目录不能为空')
  }
  const validSpaces = validateSpaces(spaces)
  await mkdir(trimmedRoot, { recursive: true })
  for (const sp of validSpaces) {
    await mkdir(join(trimmedRoot, sp.name), { recursive: true })
  }
  await mkdir(join(trimmedRoot, KB_RESERVED_INBOX_SPACE), { recursive: true })
  await mkdir(join(trimmedRoot, 'assets'), { recursive: true })
  await mkdir(join(trimmedRoot, '.kb', 'jobs'), { recursive: true })
  await mkdir(join(trimmedRoot, '.kb', 'inbox'), { recursive: true })
  await mkdir(join(trimmedRoot, '.kb', 'chats'), { recursive: true })

  // Ensure .kb/ is ignored by Git
  const gitignorePath = join(trimmedRoot, '.gitignore')
  let gitignoreContent = ''
  try {
    gitignoreContent = await readFile(gitignorePath, 'utf8')
  } catch (err: unknown) {
    if ((err as { code?: string })?.code !== 'ENOENT') throw err
  }
  const hasKbIgnore = gitignoreContent.split(/\r?\n/).some((line) => line.trim() === '.kb/')
  if (!hasKbIgnore) {
    const suffix = gitignoreContent.length > 0 && !gitignoreContent.endsWith('\n') ? '\n' : ''
    await writeFile(gitignorePath, `${gitignoreContent}${suffix}.kb/\n`, 'utf8')
  }

  const metaPath = join(trimmedRoot, '.kb', 'kb.json')
  let existingMeta: Partial<KbMetaFile> | null = null
  try {
    existingMeta = JSON.parse(await readFile(metaPath, 'utf8')) as Partial<KbMetaFile>
  } catch {
    existingMeta = null
  }
  const meta: KbMetaFile = {
    version: 1,
    kbId: typeof existingMeta?.kbId === 'string' && existingMeta.kbId ? existingMeta.kbId : randomUUID(),
    createdAt:
      typeof existingMeta?.createdAt === 'string' && existingMeta.createdAt
        ? existingMeta.createdAt
        : new Date().toISOString(),
    spaces: validSpaces
  }
  await atomicWriteJson(metaPath, meta)
  return meta
}

export interface KbConfigStoreDeps {
  configPath: string
  defaultRootDir: string
}

/** Persistent, serialized store for knowledge base configuration and cloud model consent state. */
export class KbConfigStore {
  private readonly deps: KbConfigStoreDeps
  private config: KbConfig
  private initialized = false
  private initPromise: Promise<void> | null = null
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(deps: KbConfigStoreDeps) {
    this.deps = deps
    this.config = {
      rootDir: deps.defaultRootDir,
      spaces: DEFAULT_KB_SPACES.map((s) => ({ ...s })),
      entryTypes: cloneEntryTypes(DEFAULT_KB_ENTRY_TYPES),
      clipboardShortcut: DEFAULT_CLIPBOARD_SHORTCUT,
      screenshotShortcut: DEFAULT_SCREENSHOT_SHORTCUT,
      maxAttachmentBytes: DEFAULT_MAX_ATTACHMENT_BYTES,
      fileIngestMode: DEFAULT_FILE_INGEST_MODE,
      aiEnabled: true,
      contextMenuEnabled: false,
      consentedCloudModels: []
    }
  }

  private serializeWrite<T>(task: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(task, task)
    this.writeQueue = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  public async init(): Promise<void> {
    if (this.initialized) return
    if (!this.initPromise) {
      this.initPromise = (async () => {
        let raw: string | null = null
        try {
          raw = await readFile(this.deps.configPath, 'utf8')
        } catch (err: unknown) {
          if ((err as { code?: string })?.code !== 'ENOENT') {
            console.warn('[KbConfig] 读取知识库配置失败，将使用默认配置:', err)
          }
          this.initialized = true
          return
        }

        let parsed: unknown
        try {
          parsed = JSON.parse(raw)
        } catch {
          await this.quarantineCorruptConfig()
          this.initialized = true
          return
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          await this.quarantineCorruptConfig()
          this.initialized = true
          return
        }

        const candidate = parsed as Partial<KbConfig>
        const next = this.getConfig()
        let corrupted = false

        if (typeof candidate.rootDir === 'string' && candidate.rootDir.trim()) {
          next.rootDir = candidate.rootDir.trim()
        } else if (candidate.rootDir !== undefined) {
          corrupted = true
        }

        if (Array.isArray(candidate.spaces) && candidate.spaces.length > 0) {
          try {
            next.spaces = validateSpaces(candidate.spaces)
          } catch (err) {
            corrupted = true
            const salvaged = sanitizeBackupSpaces(candidate.spaces)
            if (salvaged.length > 0) {
              next.spaces = salvaged
            }
            console.warn('[KbConfig] 部分空间配置无效，已保留可用项:', err)
          }
        } else if (candidate.spaces !== undefined) {
          corrupted = true
        }

        if (Array.isArray(candidate.entryTypes) && candidate.entryTypes.length > 0) {
          try {
            next.entryTypes = validateEntryTypes(candidate.entryTypes)
          } catch (err) {
            corrupted = true
            const salvaged = sanitizeBackupEntryTypes(candidate.entryTypes)
            try {
              if (salvaged.length > 0) next.entryTypes = validateEntryTypes(salvaged)
            } catch {
              // Keep the default types rather than losing the whole config.
            }
            console.warn('[KbConfig] 部分条目类型配置无效，已保留可用项:', err)
          }
        } else if (candidate.entryTypes !== undefined) {
          corrupted = true
        }

        if (typeof candidate.clipboardShortcut === 'string') {
          if (candidate.clipboardShortcut.length <= MAX_SHORTCUT_LENGTH) {
            next.clipboardShortcut = candidate.clipboardShortcut
          } else {
            corrupted = true
          }
        }
        if (typeof candidate.screenshotShortcut === 'string') {
          if (candidate.screenshotShortcut.length <= MAX_SHORTCUT_LENGTH) {
            next.screenshotShortcut = candidate.screenshotShortcut
          } else {
            corrupted = true
          }
        }
        if (
          typeof candidate.maxAttachmentBytes === 'number' &&
          Number.isFinite(candidate.maxAttachmentBytes) &&
          candidate.maxAttachmentBytes >= 0 &&
          candidate.maxAttachmentBytes <= MAX_BACKUP_ATTACHMENT_BYTES
        ) {
          next.maxAttachmentBytes = Math.round(candidate.maxAttachmentBytes)
        } else if (candidate.maxAttachmentBytes !== undefined) {
          corrupted = true
        }
        if (candidate.fileIngestMode !== undefined) {
          next.fileIngestMode = normalizeFileIngestMode(candidate.fileIngestMode)
        }
        if (typeof candidate.aiEnabled === 'boolean') {
          next.aiEnabled = candidate.aiEnabled
        }
        if (typeof candidate.contextMenuEnabled === 'boolean') {
          next.contextMenuEnabled = candidate.contextMenuEnabled
        }
        if (Array.isArray(candidate.consentedCloudModels)) {
          next.consentedCloudModels = sanitizeConsentedCloudModels(candidate.consentedCloudModels)
        }

        this.config = next
        if (corrupted) {
          await this.quarantineCorruptConfig()
        }
        this.initialized = true
      })().finally(() => {
        this.initPromise = null
      })
    }
    await this.initPromise
  }

  private async quarantineCorruptConfig(): Promise<void> {
    try {
      const backup = `${this.deps.configPath}.corrupt.${Date.now()}`
      await rename(this.deps.configPath, backup)
      console.warn(`[KbConfig] 配置文件损坏，已备份到 ${backup}`)
    } catch {
      // Best effort: a failed backup must not prevent the app from starting.
    }
  }

  public getConfig(): KbConfig {
    return {
      ...this.config,
      spaces: this.config.spaces.map((s) => ({ ...s })),
      entryTypes: cloneEntryTypes(this.config.entryTypes),
      consentedCloudModels: [...this.config.consentedCloudModels]
    }
  }

  private buildNextConfig(patch: Partial<KbConfig>): KbConfig {
    const definedPatch: Partial<KbConfig> = {}
    for (const [key, value] of Object.entries(patch) as [keyof KbConfig, KbConfig[keyof KbConfig]][]) {
      if (value !== undefined) {
        ;(definedPatch as Record<string, unknown>)[key] = value
      }
    }
    const next: KbConfig = {
      ...this.getConfig(),
      ...definedPatch
    }
    if (definedPatch.spaces !== undefined) {
      next.spaces = validateSpaces(definedPatch.spaces)
    }
    if (definedPatch.entryTypes !== undefined) {
      next.entryTypes = validateEntryTypes(definedPatch.entryTypes)
    }
    if (definedPatch.rootDir !== undefined) {
      const trimmed = typeof definedPatch.rootDir === 'string' ? definedPatch.rootDir.trim() : ''
      if (!trimmed) throw new Error('知识库目录不能为空')
      next.rootDir = trimmed
    }
    if (definedPatch.maxAttachmentBytes !== undefined) {
      if (!Number.isFinite(definedPatch.maxAttachmentBytes) || definedPatch.maxAttachmentBytes < 0) {
        throw new Error('大文件阈值无效')
      }
      next.maxAttachmentBytes = Math.round(definedPatch.maxAttachmentBytes)
    }
    if (definedPatch.fileIngestMode !== undefined) {
      next.fileIngestMode = normalizeFileIngestMode(definedPatch.fileIngestMode)
    }
    if (definedPatch.consentedCloudModels !== undefined) {
      next.consentedCloudModels = Array.from(
        new Set(
          definedPatch.consentedCloudModels
            .filter((m): m is string => typeof m === 'string')
            .map((m) => m.trim())
            .filter(Boolean)
        )
      )
    }
    return next
  }

  private async persistAndApply(next: KbConfig): Promise<KbConfig> {
    await atomicWriteJson(this.deps.configPath, next)
    this.config = next
    return this.getConfig()
  }

  public async updateConfig(patch: Partial<KbConfig>): Promise<KbConfig> {
    return this.serializeWrite(async () => {
      await this.init()
      const next = this.buildNextConfig(patch)
      return this.persistAndApply(next)
    })
  }

  /**
   * Atomically validate and append a custom entry type if it does not already exist and the
   * 30-type cap has not been reached. Serialized through the store's write queue to prevent
   * lost updates across concurrent ingest confirmations.
   */
  public async addEntryTypeIfRoom(
    newType: KbEntryTypeConfig
  ): Promise<{ added: boolean; entryTypes: KbEntryTypeConfig[] }> {
    return this.serializeWrite(async () => {
      await this.init()
      const validatedSingle = validateEntryTypes([newType])
      const targetId = typeof newType?.id === 'string' ? newType.id.trim() : ''
      const normalizedNew = validatedSingle.find((t) => t.id === targetId)
      if (!normalizedNew) {
        throw new Error('条目类型配置格式无效')
      }
      const current = this.getConfig()
      if (current.entryTypes.some((t) => t.id === normalizedNew.id)) {
        return { added: false, entryTypes: cloneEntryTypes(current.entryTypes) }
      }
      if (current.entryTypes.length >= MAX_ENTRY_TYPES) {
        return { added: false, entryTypes: cloneEntryTypes(current.entryTypes) }
      }
      const next = this.buildNextConfig({
        entryTypes: [...current.entryTypes, normalizedNew]
      })
      const applied = await this.persistAndApply(next)
      return { added: true, entryTypes: applied.entryTypes }
    })
  }

  public async setRootDirectory(rootDir: string, spacesOverride?: KbSpaceConfig[]): Promise<KbConfig> {
    return this.serializeWrite(async () => {
      await this.init()
      const next = this.buildNextConfig({
        rootDir,
        ...(spacesOverride !== undefined ? { spaces: spacesOverride } : {})
      })
      await initKbDirectory(next.rootDir, next.spaces)
      return this.persistAndApply(next)
    })
  }

  public hasCloudConsent(modelKey: string): boolean {
    const trimmed = typeof modelKey === 'string' ? modelKey.trim() : ''
    if (!trimmed) return false
    return this.config.consentedCloudModels.includes(trimmed)
  }

  public async recordCloudConsent(modelKey: string): Promise<void> {
    const trimmed = typeof modelKey === 'string' ? modelKey.trim() : ''
    if (!trimmed) return
    await this.serializeWrite(async () => {
      await this.init()
      if (this.hasCloudConsent(trimmed)) return
      const next = this.buildNextConfig({
        consentedCloudModels: [...this.config.consentedCloudModels, trimmed]
      })
      await this.persistAndApply(next)
    })
  }

  public exportForBackup(): KbBackupPayload {
    const cfg = this.getConfig()
    return {
      rootDir: cfg.rootDir,
      spaces: cfg.spaces.map((s) => ({ name: s.name, defaultPrivacy: s.defaultPrivacy })),
      entryTypes: cloneEntryTypes(cfg.entryTypes),
      clipboardShortcut: cfg.clipboardShortcut,
      screenshotShortcut: cfg.screenshotShortcut,
      maxAttachmentBytes: cfg.maxAttachmentBytes,
      fileIngestMode: cfg.fileIngestMode,
      aiEnabled: cfg.aiEnabled,
      contextMenuEnabled: cfg.contextMenuEnabled,
      consentedCloudModels: [...cfg.consentedCloudModels]
    }
  }

  public async importFromBackup(payload: KbBackupPayload, mode: 'merge' | 'overwrite'): Promise<KbConfig> {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('知识库备份数据无效')
    }
    return this.serializeWrite(async () => {
      await this.init()
      const current = this.getConfig()
      const next: KbConfig = {
        ...current,
        spaces: current.spaces.map((s) => ({ ...s })),
        entryTypes: cloneEntryTypes(current.entryTypes),
        consentedCloudModels: [...current.consentedCloudModels]
      }

      // rootDir: update only if provided as a safe local absolute path (rejecting UNC, control chars, and drive-less Windows paths)
      if (typeof payload.rootDir === 'string') {
        const trimmedRoot = payload.rootDir.trim()
        const isSafeRoot =
          trimmedRoot.length > 0 &&
          !/[\u0000-\u001f\u007f]/.test(trimmedRoot) &&
          !/^(?:\\\\|\/\/)/.test(trimmedRoot) &&
          isAbsolute(trimmedRoot) &&
          (process.platform !== 'win32' || /^[a-zA-Z]:[\\/]/.test(trimmedRoot))
        if (isSafeRoot) {
          next.rootDir = trimmedRoot
        }
      }

      // spaces: sanitize incoming spaces, rejecting reserved/invalid names
      const incomingSpaces = sanitizeBackupSpaces(payload.spaces)
      if (incomingSpaces.length > 0) {
        if (mode === 'overwrite') {
          next.spaces = validateSpaces(incomingSpaces)
        } else {
          const existingNames = new Set(current.spaces.map((s) => s.name))
          const mergedSpaces = [...current.spaces.map((s) => ({ ...s }))]
          for (const sp of incomingSpaces) {
            if (!existingNames.has(sp.name)) {
              existingNames.add(sp.name)
              mergedSpaces.push({ ...sp })
            }
          }
          next.spaces = validateSpaces(mergedSpaces)
        }
      }

      // entryTypes: sanitize incoming entry types, ensuring fallback `knowledge` always exists
      const incomingTypes = sanitizeBackupEntryTypes(payload.entryTypes)
      if (incomingTypes.length > 0) {
        if (mode === 'overwrite') {
          const bounded =
            incomingTypes.length >= MAX_ENTRY_TYPES && !incomingTypes.some((t) => t.id === 'knowledge')
              ? incomingTypes.slice(0, MAX_ENTRY_TYPES - 1)
              : incomingTypes
          next.entryTypes = validateEntryTypes(bounded)
        } else {
          const existingIds = new Set(current.entryTypes.map((t) => t.id))
          const mergedTypes = cloneEntryTypes(current.entryTypes)
          for (const item of incomingTypes) {
            if (mergedTypes.length >= MAX_ENTRY_TYPES) break
            if (!existingIds.has(item.id)) {
              existingIds.add(item.id)
              mergedTypes.push(cloneEntryTypes([item])[0])
            }
          }
          next.entryTypes = validateEntryTypes(mergedTypes)
        }
      }

      // shortcuts
      if (typeof payload.clipboardShortcut === 'string' && payload.clipboardShortcut.length <= MAX_SHORTCUT_LENGTH) {
        const trimmed = payload.clipboardShortcut.trim()
        if (mode === 'overwrite' || trimmed.length > 0) {
          next.clipboardShortcut = trimmed
        }
      }
      if (typeof payload.screenshotShortcut === 'string' && payload.screenshotShortcut.length <= MAX_SHORTCUT_LENGTH) {
        const trimmed = payload.screenshotShortcut.trim()
        if (mode === 'overwrite' || trimmed.length > 0) {
          next.screenshotShortcut = trimmed
        }
      }

      // maxAttachmentBytes: clamp safely
      if (typeof payload.maxAttachmentBytes === 'number' && Number.isFinite(payload.maxAttachmentBytes)) {
        next.maxAttachmentBytes = Math.min(
          MAX_BACKUP_ATTACHMENT_BYTES,
          Math.max(0, Math.round(payload.maxAttachmentBytes))
        )
      }

      // fileIngestMode: accept only explicit valid values
      if (payload.fileIngestMode === 'link' || payload.fileIngestMode === 'copy') {
        next.fileIngestMode = payload.fileIngestMode
      }

      // booleans
      if (typeof payload.aiEnabled === 'boolean') {
        next.aiEnabled = payload.aiEnabled
      }
      if (typeof payload.contextMenuEnabled === 'boolean') {
        next.contextMenuEnabled = payload.contextMenuEnabled
      }

      // consentedCloudModels
      if (Array.isArray(payload.consentedCloudModels)) {
        const sanitizedModels = sanitizeConsentedCloudModels(payload.consentedCloudModels)
        if (mode === 'overwrite') {
          next.consentedCloudModels = sanitizedModels
        } else {
          next.consentedCloudModels = Array.from(new Set([...current.consentedCloudModels, ...sanitizedModels]))
        }
      }

      return this.persistAndApply(next)
    })
  }
}
