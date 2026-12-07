export const KB_RESERVED_INBOX_SPACE = '收件箱'
export const DEFAULT_MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
export const MAX_PARSE_FILE_BYTES = 100 * 1024 * 1024
export const MAX_INGEST_BATCH_FILES = 50
export const DEFAULT_CLIPBOARD_SHORTCUT = 'CommandOrControl+Alt+K'
export const DEFAULT_SCREENSHOT_SHORTCUT = 'CommandOrControl+Alt+Shift+K'

export const KB_ENTRY_TYPES = ['problem', 'knowledge', 'reference', 'journal', 'idea'] as const
export type KbEntryType = (typeof KB_ENTRY_TYPES)[number]

export type KbPrivacy = 'normal' | 'private'
export type KbEntryStatus = 'active' | 'superseded'
export type KbAiStatus = 'done' | 'pending' | 'skipped'
export type KbSourceType = 'screenshot' | 'clipboard' | 'file' | 'mcp'

export interface KbSpaceConfig {
  name: string
  defaultPrivacy: KbPrivacy
}

export interface KbSourceMeta {
  type: KbSourceType
  name?: string
  path?: string
  size?: number
  sha256: string
}

export interface KbAiMeta {
  model?: string
  status: KbAiStatus
  reason?: string
}

export interface KbFrontMatter {
  title: string
  space: string
  category: string
  type: KbEntryType
  tags: string[]
  privacy: KbPrivacy
  status: KbEntryStatus
  supersedes: string[]
  supersededBy: string | null
  related: string[]
  source: KbSourceMeta
  attachment?: string
  capturedAt: string
  updatedAt: string
  ai: KbAiMeta
  contentHash: string
}

export interface KbConfig {
  rootDir: string
  spaces: KbSpaceConfig[]
  clipboardShortcut: string
  screenshotShortcut: string
  maxAttachmentBytes: number
  aiEnabled: boolean
  contextMenuEnabled: boolean
  consentedCloudModels: string[]
}

export interface KbMetaFile {
  version: 1
  kbId: string
  createdAt: string
  spaces: KbSpaceConfig[]
}

export interface KbClassifyResult {
  space: string
  category: string
  isNewCategory: boolean
  type: KbEntryType
  title: string
  tags: string[]
  summary: string
  fields: Record<string, string | string[]>
  content?: string
  ai: KbAiMeta
}

export type KbJobState =
  | 'captured'
  | 'extracted'
  | 'classified'
  | 'awaiting_confirm'
  | 'confirmed'
  | 'written'
  | 'indexed'
  | 'failed'
  | 'canceled'
  | 'reverted'

export interface KbJobRecord {
  id: string
  state: KbJobState
  sourceType: KbSourceType
  sourceName?: string
  sourcePath?: string
  sourceSize?: number
  isImage: boolean
  mimeType?: string
  contentSha256?: string
  inboxPayloadFile?: string
  extractedText?: string
  duplicateOf?: { path: string; title: string }
  sensitiveReasons?: string[]
  classification?: KbClassifyResult
  privacy: KbPrivacy
  writtenPath?: string
  attachmentPath?: string
  writtenAt?: number
  retryCount: number
  nextRetryAt?: number
  error?: string
  createdAt: number
  updatedAt: number
}

export interface KbCardPayload {
  jobId: string
  title: string
  space: string
  category: string
  isNewCategory: boolean
  type: KbEntryType
  tags: string[]
  privacy: KbPrivacy
  summaryFirstLine: string
  spaces: string[]
  categoryTree: Record<string, string[]>
  duplicateOf?: { path: string; title: string }
  sensitiveWarning?: string[]
  aiStatus: KbAiStatus
  aiReason?: string
  autoSaveMs: number
  queuedMoreCount: number
}

export interface KbCardDecision {
  jobId: string
  action: 'save' | 'cancel' | 'open-existing'
  overrides?: {
    title?: string
    space?: string
    category?: string
    type?: KbEntryType
    tags?: string[]
    privacy?: KbPrivacy
  }
}

export const DEFAULT_KB_SPACES: KbSpaceConfig[] = [
  { name: '开发', defaultPrivacy: 'normal' },
  { name: '工作', defaultPrivacy: 'normal' },
  { name: '生活', defaultPrivacy: 'normal' }
]

export interface KbSearchFilters {
  space?: string
  categoryPrefix?: string
  type?: KbEntryType
  tags?: string[]
  dateFrom?: string
  dateTo?: string
  sourceType?: KbSourceType
  privacy?: KbPrivacy
  excludePrivate?: boolean
}

export interface KbSearchRequest {
  query: string
  filters?: KbSearchFilters
  limit?: number
}

export interface KbSearchSnippet {
  chunkId: number
  ord: number
  heading: string
  text: string
  score: number
  vectorScore: number
  ftsRank: number | null
}

export interface KbSearchHit {
  docId: number
  path: string
  title: string
  space: string
  category: string
  type: KbEntryType
  tags: string[]
  privacy: KbPrivacy
  status: KbEntryStatus
  supersededBy: string | null
  sourceType: KbSourceType
  capturedAt: string
  updatedAt: string
  score: number
  maxVectorScore: number
  ftsHit: boolean
  snippets: KbSearchSnippet[]
}

export interface KbSearchResponse {
  mode: 'hybrid' | 'fts-only'
  hits: KbSearchHit[]
  tookMs: number
}

export type KbIndexState = 'idle' | 'scanning' | 'indexing' | 'paused' | 'error'

export interface KbIndexStatus {
  state: KbIndexState
  processed: number
  total: number
  queued: number
  modelReady: boolean
  needsRebuild: boolean
  docCount: number
  chunkCount: number
  vectorCount: number
  error?: string
}

export type KbModelState = 'idle' | 'downloading' | 'ready' | 'error'

export interface KbModelStatus {
  state: KbModelState
  progress: number
  downloadedBytes: number
  totalBytes: number
  currentFile?: string
  error?: string
}

export interface KbPendingEntry {
  relativePath: string
  title: string
  space: string
  category: string
  type: KbEntryType
  tags: string[]
  privacy: KbPrivacy
  sourceType: KbSourceType
  aiStatus: KbAiStatus
  aiReason?: string
  capturedAt: string
  updatedAt: string
  snippet?: string
}

export interface KbStatusResponse {
  config: KbConfig
  index: KbIndexStatus
  model: KbModelStatus
  embeddingMode: 'local' | 'remote'
  remoteEmbeddingConfigured: boolean
  aiConfigured: boolean
  visionConfigured: boolean
  shortcuts: {
    clipboardOk: boolean
    screenshotOk: boolean
  }
}

export type KbProgressEvent =
  | { type: 'index'; status: KbIndexStatus }
  | { type: 'model'; status: KbModelStatus }

export interface KbReprocessResult {
  updated: boolean
  relativePath: string
  previousPath: string
  classification: KbClassifyResult
}

export type KbConfigPatch = Partial<
  Pick<
    KbConfig,
    'spaces' | 'clipboardShortcut' | 'screenshotShortcut' | 'maxAttachmentBytes' | 'aiEnabled' | 'contextMenuEnabled'
  >
>

export interface KbDirectorySelectionResult {
  canceled: boolean
  rootDir?: string
  status?: KbStatusResponse
}

export interface KbModelImportOptions {
  mode?: 'zip' | 'directory'
  path?: string
}

export interface KbModelImportResult {
  canceled: boolean
  status?: KbModelStatus
}

export interface KbIngestResult {
  jobId: string
  state: string
  writtenPath?: string
}
