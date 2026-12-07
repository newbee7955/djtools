import { mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  DEFAULT_CLIPBOARD_SHORTCUT,
  DEFAULT_FILE_INGEST_MODE,
  DEFAULT_KB_SPACES,
  DEFAULT_MAX_ATTACHMENT_BYTES,
  DEFAULT_SCREENSHOT_SHORTCUT,
  KB_RESERVED_INBOX_SPACE,
  type KbConfig,
  type KbFileIngestMode,
  type KbMetaFile,
  type KbSpaceConfig
} from '../../shared/kb.ts'

const INVALID_SPACE_RE = /[\\/:*?"<>|\u0000-\u001f]|^[. ]|[. ]$|^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i
const MAX_BACKUP_ATTACHMENT_BYTES = 1024 * 1024 * 1024
const MAX_SHORTCUT_LENGTH = 100

export interface KbBackupPayload {
  rootDir?: string
  spaces?: KbSpaceConfig[]
  clipboardShortcut?: string
  screenshotShortcut?: string
  maxAttachmentBytes?: number
  fileIngestMode?: KbFileIngestMode
  aiEnabled?: boolean
  contextMenuEnabled?: boolean
  consentedCloudModels?: string[]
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
        try {
          const raw = await readFile(this.deps.configPath, 'utf8')
          const parsed = JSON.parse(raw) as unknown
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const candidate = parsed as Partial<KbConfig>
            const next = this.getConfig()
            if (typeof candidate.rootDir === 'string' && candidate.rootDir.trim()) {
              next.rootDir = candidate.rootDir.trim()
            }
            if (Array.isArray(candidate.spaces) && candidate.spaces.length > 0) {
              next.spaces = validateSpaces(candidate.spaces)
            }
            if (typeof candidate.clipboardShortcut === 'string') {
              next.clipboardShortcut = candidate.clipboardShortcut
            }
            if (typeof candidate.screenshotShortcut === 'string') {
              next.screenshotShortcut = candidate.screenshotShortcut
            }
            if (
              typeof candidate.maxAttachmentBytes === 'number' &&
              Number.isFinite(candidate.maxAttachmentBytes) &&
              candidate.maxAttachmentBytes >= 0
            ) {
              next.maxAttachmentBytes = Math.round(candidate.maxAttachmentBytes)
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
              next.consentedCloudModels = Array.from(
                new Set(
                  candidate.consentedCloudModels
                    .filter((m): m is string => typeof m === 'string')
                    .map((m) => m.trim())
                    .filter(Boolean)
                )
              )
            }
            this.config = next
          }
        } catch (err: unknown) {
          if ((err as { code?: string })?.code !== 'ENOENT') {
            // Keep safe defaults on corrupt config
          }
        }
        this.initialized = true
      })().finally(() => {
        this.initPromise = null
      })
    }
    await this.initPromise
  }

  public getConfig(): KbConfig {
    return {
      ...this.config,
      spaces: this.config.spaces.map((s) => ({ ...s })),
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
