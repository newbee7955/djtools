export const KB_RESERVED_INBOX_SPACE = '收件箱'
export const DEFAULT_MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
export const MAX_PARSE_FILE_BYTES = 100 * 1024 * 1024
export const MAX_INGEST_BATCH_FILES = 50
export const MAX_DIRECTORY_INGEST_FILES = 200
export const DEFAULT_CLIPBOARD_SHORTCUT = 'CommandOrControl+Alt+K'
export const DEFAULT_SCREENSHOT_SHORTCUT = 'CommandOrControl+Alt+Shift+K'

export const KB_ENTRY_TYPES = ['problem', 'knowledge', 'reference', 'journal', 'idea'] as const
export const KB_ENTRY_TYPE_ID_RE = /^[a-z][a-z0-9_-]{1,31}$/
export type KbBuiltinEntryType = (typeof KB_ENTRY_TYPES)[number]
export type KbEntryType = string

export interface KbEntryTypeFieldDef {
  key: string
  label: string
  kind: 'text' | 'list'
}

export interface KbEntryTypeConfig {
  id: string
  label: string
  description?: string
  builtin?: boolean
  fields: KbEntryTypeFieldDef[]
}

export interface KbSuggestedEntryType {
  id: string
  label: string
  description?: string
  fields: KbEntryTypeFieldDef[]
}

export const DEFAULT_KB_ENTRY_TYPES: KbEntryTypeConfig[] = [
  {
    id: 'problem',
    label: '问题解决',
    description: '排查故障、报错现象、原因与解决方案记录',
    builtin: true,
    fields: [
      { key: 'phenomenon', label: '现象', kind: 'text' },
      { key: 'environment', label: '环境', kind: 'text' },
      { key: 'cause', label: '原因', kind: 'text' },
      { key: 'solution', label: '解决方案', kind: 'text' },
      { key: 'references', label: '参考', kind: 'list' }
    ]
  },
  {
    id: 'knowledge',
    label: '知识笔记',
    description: '概念梳理、技术要点与结构化知识沉淀',
    builtin: true,
    fields: [
      { key: 'keyPoints', label: '要点', kind: 'list' },
      { key: 'details', label: '详细内容', kind: 'text' }
    ]
  },
  {
    id: 'reference',
    label: '参考资料',
    description: '命令速查、规范手册与工具参考资料',
    builtin: true,
    fields: [{ key: 'useCase', label: '适用场景', kind: 'text' }]
  },
  {
    id: 'journal',
    label: '日志总结',
    description: '日记、周报、复盘与阶段性进展总结',
    builtin: true,
    fields: [
      { key: 'date', label: '日期', kind: 'text' },
      { key: 'items', label: '事项', kind: 'list' },
      { key: 'reflection', label: '结论或感想', kind: 'text' },
      { key: 'followUps', label: '待跟进', kind: 'list' }
    ]
  },
  {
    id: 'idea',
    label: '想法待办',
    description: '灵感记录、方案构想与下一步行动清单',
    builtin: true,
    fields: [
      { key: 'content', label: '内容', kind: 'text' },
      { key: 'nextSteps', label: '下一步', kind: 'list' }
    ]
  }
]

export type KbPrivacy = 'normal' | 'private'
export type KbEntryStatus = 'active' | 'superseded'
export type KbAiStatus = 'done' | 'pending' | 'skipped'
export const KB_SOURCE_TYPES = ['screenshot', 'clipboard', 'file', 'mcp', 'confluence', 'jira', 'agent'] as const
export const KB_AGENT_KINDS = ['codex', 'chatgpt', 'zcode', 'antigravity', 'claude-code'] as const
export type KbAgentKind = (typeof KB_AGENT_KINDS)[number]
export function isKbAgentKind(input: unknown): input is KbAgentKind {
  return typeof input === 'string' && (KB_AGENT_KINDS as readonly string[]).includes(input)
}
export type KbSourceType = (typeof KB_SOURCE_TYPES)[number]
export type KbFileIngestMode = 'link' | 'copy'
export const DEFAULT_FILE_INGEST_MODE: KbFileIngestMode = 'link'

export type KbConnectorProvider = 'confluence' | 'jira'

export interface KbRemoteSourceRef {
  connectorId: string
  provider: KbConnectorProvider
  externalId: string
  externalKey?: string
  version?: string
  updatedAt?: string
  url?: string
  rawSha256?: string
  deletedAt?: string
  detachedAt?: string
}

export interface KbSpaceConfig {
  name: string
  defaultPrivacy: KbPrivacy
}

export interface KbSourceMeta {
  type: KbSourceType
  name?: string
  path?: string
  size?: number
  mtime?: number
  mode?: KbFileIngestMode
  sha256: string
  remote?: KbRemoteSourceRef
  agent?: import('@doujiao/plugin-sdk').KbAgentSource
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
  entryTypes: KbEntryTypeConfig[]
  clipboardShortcut: string
  screenshotShortcut: string
  maxAttachmentBytes: number
  fileIngestMode: KbFileIngestMode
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
  suggestedNewType?: KbSuggestedEntryType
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
  indexedStatus?: KbEntryStatus
  id: string
  state: KbJobState
  sourceType: KbSourceType
  sourceName?: string
  sourcePath?: string
  sourceSize?: number
  sourceMtime?: number
  fileIngestMode?: KbFileIngestMode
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
  mergedIntoPath?: string
  attachmentPath?: string
  relationSnapshots?: KbRelationUndoSnapshot[]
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
  entryTypes?: Array<{ id: string; label: string }>
  suggestedNewType?: KbSuggestedEntryType
  sourceType?: KbSourceType
  sourcePath?: string
  fileIngestMode?: KbFileIngestMode
  duplicateOf?: { path: string; title: string }
  relations?: KbRelationAssessment[]
  sensitiveWarning?: string[]
  aiStatus: KbAiStatus
  aiReason?: string
  /** True while the card is visible for feedback but AI classification is still running. */
  processing?: boolean
  autoSaveMs: number
  queuedMoreCount: number
}

export interface KbCardDecision {
  jobId: string
  action: 'save' | 'cancel' | 'open-existing' | 'merge-existing'
  mergeTargetPath?: string
  adoptSuggestedType?: boolean
  overrides?: {
    title?: string
    space?: string
    category?: string
    type?: KbEntryType
    tags?: string[]
    privacy?: KbPrivacy
    fileIngestMode?: KbFileIngestMode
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
  agentKind?: KbAgentKind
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
  supersededByTitle?: string
  sourceType: KbSourceType
  agentKind?: KbAgentKind
  agentOccurredAt?: string
  sourcePath?: string
  sourceMode?: KbFileIngestMode
  sourceSyncState?: KbSourceSyncState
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
  /** Active embedding dims (0 when FTS-only). */
  dims: number
  /** Estimated in-memory vector bytes (vectorCount * dims, int8). */
  vectorBytes: number
  error?: string
}

export type KbModelState = 'idle' | 'downloading' | 'ready' | 'error'

export interface KbModelStatus {
  state: KbModelState
  progress: number
  downloadedBytes: number
  totalBytes: number
  modelId?: string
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

export interface KbOllamaEmbeddingStatus {
  configured: boolean
  online: boolean
  baseUrl: string
  model: string
  gpu?: {
    loaded: boolean
    sizeBytes: number
    sizeVramBytes: number
    accelerator: 'gpu' | 'hybrid' | 'cpu' | 'unknown'
  }
  error?: string
}

export interface KbStatusResponse {
  config: KbConfig
  index: KbIndexStatus
  model: KbModelStatus
  embeddingMode: 'local' | 'remote'
  embeddingBackend?: 'onnx' | 'ollama' | 'cloud'
  embeddingModelId?: string
  embeddingModelLabel?: string
  embeddingDims?: number
  ollamaEmbedding?: KbOllamaEmbeddingStatus
  systemTotalMemoryBytes?: number
  remoteEmbeddingConfigured: boolean
  aiConfigured: boolean
  visionConfigured: boolean
  shortcuts: {
    clipboardOk: boolean
    screenshotOk: boolean
  }
  cloudSyncWarning?: string
}

export type KbProgressEvent =
  | { type: 'index'; status: KbIndexStatus }
  | { type: 'model'; status: KbModelStatus }
  | { type: 'rag'; event: KbRagStreamEvent }
  | { type: 'batch-ingest'; progress: KbBatchIngestProgress }

export interface KbReprocessResult {
  updated: boolean
  relativePath: string
  previousPath: string
  classification: KbClassifyResult
}

export type KbConfigPatch = Partial<
  Pick<
    KbConfig,
    | 'spaces'
    | 'entryTypes'
    | 'clipboardShortcut'
    | 'screenshotShortcut'
    | 'maxAttachmentBytes'
    | 'fileIngestMode'
    | 'aiEnabled'
    | 'contextMenuEnabled'
  >
>

export interface KbDirectorySelectionResult {
  canceled: boolean
  rootDir?: string
  status?: KbStatusResponse
  brokenSourceCount?: number
  cloudSyncWarning?: string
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

// ============================================================================
// M5: Knowledge Relations
// ============================================================================

export type KbRelationKind = 'duplicate' | 'supplement' | 'update' | 'conflict' | 'unrelated'

export interface KbRelationAssessment {
  targetPath: string
  targetTitle: string
  relation: KbRelationKind
  reason: string
  similarity?: number
}

export interface KbRelationUndoSnapshot {
  relativePath: string
  previousStatus: KbEntryStatus
  previousSupersededBy: string | null
  previousRelated: string[]
  previousSupersedes: string[]
  previousUpdatedAt: string
  previousBody?: string
  previousContentHash?: string
  /** Content hash written by the mutation; used to detect later user edits during undo. */
  nextContentHash?: string
}

export interface KbSupersedeResult {
  oldPath: string
  newPath: string
  updated: boolean
}

// ============================================================================
// M5: Source-File Sync
// ============================================================================

export type KbSourceSyncState = 'synced' | 'modified' | 'missing'

export interface KbSourceEntryStatus {
  relativePath: string
  title: string
  space: string
  category: string
  sourcePath: string
  sourceName: string
  sourceMode: KbFileIngestMode
  state: KbSourceSyncState
  recordedMtime?: number
  currentMtime?: number
  recordedSize?: number
  currentSize?: number
  privacy: KbPrivacy
  updatedAt: string
}

export interface KbSourceSyncOptions {
  reprocessAi?: boolean
}

export interface KbSourceSyncResult {
  relativePath: string
  updated: boolean
  state: KbSourceSyncState
  aiReprocessed?: boolean
  error?: string
}

// ============================================================================
// M6: Broken Source-Link Batch Remap
// ============================================================================

export interface KbSourceRemapMatch {
  relativePath: string
  title: string
  oldSourcePath: string
  newSourcePath: string
  size: number
  sha256: string
}

export interface KbSourceRemapUnmatched {
  relativePath: string
  title: string
  oldSourcePath: string
  reason: string
}

export interface KbSourceRemapPreview {
  searchRoot: string
  scannedFiles: number
  truncated: boolean
  matched: KbSourceRemapMatch[]
  unmatched: KbSourceRemapUnmatched[]
}

export interface KbSourceRemapMapping {
  relativePath: string
  newSourcePath: string
}

export interface KbSourceRemapApplyItem {
  relativePath: string
  updated: boolean
  newSourcePath?: string
  error?: string
}

export interface KbSourceRemapApplyResult {
  updatedCount: number
  failedCount: number
  items: KbSourceRemapApplyItem[]
}

export interface KbRemapRootSelectionResult {
  canceled: boolean
  preview?: KbSourceRemapPreview
}

// ============================================================================
// M5: Multi-Turn RAG Q&A & Search Result AI Summary
// ============================================================================

export interface KbChatScope {
  space?: string
  categoryPrefix?: string
}

export interface KbChatCitation {
  index: number
  path: string
  title: string
  space: string
  category: string
  heading?: string
  status: KbEntryStatus
  capturedAt: string
  updatedAt: string
  agentOccurredAt?: string | null
  isImage?: boolean
  imageDataUrl?: string
  snippet?: string
}

export interface KbChatConflictHint {
  olderPath: string
  olderTitle: string
  olderDate: string
  newerPath: string
  newerTitle: string
  newerDate: string
  reason: string
}

export interface KbChatTokenUsage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

export interface KbChatMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  createdAt: string
  citations?: KbChatCitation[]
  conflictHints?: KbChatConflictHint[]
  usage?: KbChatTokenUsage
  model?: string
  rewrittenQuery?: string
  noMatch?: boolean
}

export interface KbChatSession {
  id: string
  title: string
  scope?: KbChatScope
  createdAt: string
  updatedAt: string
  messages: KbChatMessage[]
}

export interface KbChatSessionSummary {
  id: string
  title: string
  scope?: KbChatScope
  messageCount: number
  createdAt: string
  updatedAt: string
}

export interface KbAskRequest {
  requestId?: string
  sessionId?: string
  question: string
  scope?: KbChatScope
}

export interface KbSummarizeSearchRequest {
  requestId?: string
  query: string
  hitPaths?: string[]
  filters?: KbSearchFilters
}

export interface KbAskResult {
  requestId: string
  sessionId?: string
  message: KbChatMessage
  session?: KbChatSession
}

export interface KbCancelAskResult {
  canceled: boolean
}

export interface KbSummarizeSearchResult {
  requestId: string
  answer: string
  citations: KbChatCitation[]
  conflictHints: KbChatConflictHint[]
  usage?: KbChatTokenUsage
  model?: string
}

export interface KbPromoteSummaryInput {
  query: string
  answer: string
  citations: KbChatCitation[]
  conflictHints?: KbChatConflictHint[]
  usage?: KbChatTokenUsage
  model?: string
  scope?: KbChatScope
}

export type KbRagStreamEvent =
  | {
      kind: 'start'
      requestId: string
      sessionId?: string
      mode: 'ask' | 'summarize'
      rewrittenQuery?: string
    }
  | {
      kind: 'delta'
      requestId: string
      sessionId?: string
      delta: string
    }
  | {
      kind: 'done'
      requestId: string
      sessionId?: string
      message: KbChatMessage
    }
  | {
      kind: 'error'
      requestId: string
      sessionId?: string
      error: string
      aborted?: boolean
    }

// ============================================================================
// M5: Global Timeline & Topic Evolution
// ============================================================================

export type KbTimelineEventKind = 'captured' | 'updated' | 'superseded' | 'agent-evidence'

export interface KbTimelineEvent {
  sourceType?: KbSourceType
  id: string
  kind: KbTimelineEventKind
  timestamp: string
  date: string
  path: string
  title: string
  space: string
  category: string
  type: KbEntryType
  privacy: KbPrivacy
  status: KbEntryStatus
  relatedPath?: string
  relatedTitle?: string
  summary?: string
}

export interface KbTimelineDayGroup {
  date: string
  events: KbTimelineEvent[]
}

export interface KbTimelineRequest {
  sourceType?: KbSourceType
  space?: string
  type?: KbEntryType
  dateFrom?: string
  dateTo?: string
  excludePrivate?: boolean
  limit?: number
  offset?: number
}

export interface KbTimelineResponse {
  groups: KbTimelineDayGroup[]
  total: number
  hasMore: boolean
}

export interface KbTopicEvolutionNode {
  path: string
  title: string
  space: string
  category: string
  type: KbEntryType
  status: KbEntryStatus
  privacy: KbPrivacy
  capturedAt: string
  updatedAt: string
  isAnchor: boolean
}

export interface KbTopicEvolutionEdge {
  from: string
  to: string
  relation: 'supersedes' | 'related'
}

export interface KbTopicEvolutionResponse {
  anchorPath: string
  nodes: KbTopicEvolutionNode[]
  edges: KbTopicEvolutionEdge[]
}

// ============================================================================
// Directory Scan & Silent Batch Ingest
// ============================================================================

export interface KbDirectoryScanItem {
  path: string
  relativePath: string
  name: string
  ext: string
  size: number
  isImage: boolean
  alreadyIngested: boolean
  existingPath?: string
}

export interface KbDirectoryScanResult {
  dirPath: string
  dirName: string
  files: KbDirectoryScanItem[]
  skippedUnsupported: number
  skippedTooLarge: number
  duplicateCount: number
  truncated: boolean
}

export interface KbDirectorySelectScanResult {
  canceled: boolean
  scan?: KbDirectoryScanResult
}

export interface KbDirectoryBatchIngestRequest {
  dirPath: string
  filePaths: string[]
  preferredSpace?: string
  fileIngestMode?: KbFileIngestMode
  skipDuplicates?: boolean
}

export interface KbBatchIngestProgress {
  batchId: string
  dirPath: string
  processed: number
  total: number
  succeeded: number
  skipped: number
  failed: number
  currentFile?: string
  done: boolean
}

export interface KbDirectoryBatchIngestItemResult {
  path: string
  status: 'written' | 'skipped' | 'failed'
  writtenPath?: string
  error?: string
}

export interface KbDirectoryBatchIngestResult {
  batchId: string
  dirPath: string
  total: number
  succeeded: number
  skipped: number
  failed: number
  items: KbDirectoryBatchIngestItemResult[]
}

// ============================================================================
// Taxonomy Browse & Organize (Spaces / Categories / Tags / Entry Types)
// ============================================================================

export interface KbCategoryTreeNode {
  name: string
  path: string
  directCount: number
  totalCount: number
  children: KbCategoryTreeNode[]
}

export interface KbSpaceTreeNode {
  name: string
  defaultPrivacy: KbPrivacy
  isInbox?: boolean
  directCount: number
  totalCount: number
  categories: KbCategoryTreeNode[]
}

export interface KbTagStat {
  tag: string
  count: number
}

export interface KbTypeStat {
  id: string
  label: string
  builtin: boolean
  count: number
}

export interface KbTaxonomyResponse {
  totalDocs: number
  spaces: KbSpaceTreeNode[]
  tags: KbTagStat[]
  types: KbTypeStat[]
}

export interface KbRenameCategoryRequest {
  space: string
  fromCategory: string
  toCategory: string
}

export interface KbCategoryOrganizeResult {
  movedCount: number
  updatedRefCount: number
  items: Array<{ oldPath: string; newPath: string }>
  failedItems?: Array<{ oldPath: string; error: string }>
}

export interface KbRenameTagRequest {
  fromTag: string
  toTag: string
}

export interface KbTagOrganizeResult {
  updatedCount: number
  updatedPaths: string[]
}

// ============================================================================
// Connectors: Confluence / Jira read-only sync
// ============================================================================

export interface KbConnectorScope {
  spaceKeys?: string[]
  pageIds?: string[]
  projectKeys?: string[]
  labels?: string[]
  extraCql?: string
  extraJql?: string
}

export interface KbConnectorTarget {
  space: string
  category?: string
  entryType: KbEntryType
  privacy: KbPrivacy
  mirrorPageTree?: boolean
}

export interface KbConnectorSyncSettings {
  enabled: boolean
  intervalMinutes: number
  includeComments: boolean
  reprocessAiOnSync: boolean
  directConnection: boolean
  allowSelfSignedCert: boolean
  maxItems: number
  requestIntervalMs: number
}

export const DEFAULT_KB_CONNECTOR_SYNC: KbConnectorSyncSettings = {
  enabled: false,
  intervalMinutes: 60,
  includeComments: true,
  reprocessAiOnSync: false,
  directConnection: false,
  allowSelfSignedCert: false,
  maxItems: 5000,
  requestIntervalMs: 150
}

export interface KbConnectorAuth {
  mode: 'pat' | 'basic'
  username?: string
}

export interface KbConnectorConfig {
  id: string
  provider: KbConnectorProvider
  label: string
  baseUrl: string
  auth: KbConnectorAuth
  scope: KbConnectorScope
  target: KbConnectorTarget
  sync: KbConnectorSyncSettings
  createdAt: string
  updatedAt: string
}

export interface KbConnectorInput {
  id?: string
  provider: KbConnectorProvider
  label: string
  baseUrl: string
  auth: { mode: 'pat' | 'basic'; username?: string; secret?: string }
  scope: KbConnectorScope
  target: KbConnectorTarget
  sync: KbConnectorSyncSettings
}

export interface KbConnectorView {
  id: string
  provider: KbConnectorProvider
  label: string
  baseUrl: string
  auth: { mode: 'pat' | 'basic'; username?: string; hasSecret: boolean; maskedSecret?: string }
  scope: KbConnectorScope
  target: KbConnectorTarget
  sync: KbConnectorSyncSettings
  createdAt: string
  updatedAt: string
}

export type KbConnectorStatus = 'ok' | 'syncing' | 'auth-failed' | 'unreachable' | 'paused' | 'error'

export interface KbConnectorSyncResultSummary {
  startedAt: string
  finishedAt: string
  created: number
  updated: number
  unchanged: number
  missing: number
  failed: number
  errors: Array<{ externalId?: string; message: string }>
}

export interface KbConnectorSyncState {
  connectorId: string
  cursor?: string
  lastFullReconcileAt?: string
  status: KbConnectorStatus
  lastResult?: KbConnectorSyncResultSummary
}

export interface KbConnectorProgressEvent {
  connectorId: string
  phase: 'listing' | 'fetching' | 'writing' | 'reconciling' | 'done' | 'error'
  processed: number
  total: number
  created: number
  updated: number
  unchanged: number
  missing: number
  failed: number
  message?: string
}

export interface KbConnectorTestResult {
  ok: boolean
  serverVersion?: string
  user?: string
  error?: string
}

export interface KbConnectorRemoteItem {
  key: string
  name: string
}

export interface KbConnectorPreviewItem {
  externalId: string
  title: string
  updatedAt?: string
  version?: string
  existingPath?: string
}

export interface KbConnectorPreviewResult {
  items: KbConnectorPreviewItem[]
  truncated: boolean
}

export type KbConnectorPlanAction = 'create' | 'update' | 'unchanged' | 'missing'

export interface KbConnectorPlanItem {
  externalId: string
  title: string
  action: KbConnectorPlanAction
  version?: string
  updatedAt?: string
  existingPath?: string
}

export interface KbConnectorPlanResult {
  items: KbConnectorPlanItem[]
  truncated: boolean
  generatedAt: string
}
