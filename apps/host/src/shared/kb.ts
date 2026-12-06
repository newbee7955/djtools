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
