export type KbAgentKind = 'codex' | 'chatgpt' | 'zcode' | 'antigravity' | 'claude-code'
export type KbAgentState = 'new' | 'updated' | 'failed' | 'review' | 'done' | 'ignored' | 'unavailable'
export interface KbAgentRef { key: string; revision: number }
export type KbAgentIngestion = 'auto' | 'manual' | 'summary'
export interface KbAgentParseRef extends KbAgentRef {
  reanalyze?: true
  includeDesignDocs?: true
  /** Omitted by older clients, which must retain their manual workflow. */
  ingestion?: KbAgentIngestion
}
export interface KbAgentTask extends KbAgentRef {
  kind: KbAgentKind
  title: string
  /** Antigravity's native UUID, for local display and lookup only. */
  conversationId?: string
  project?: string
  /** Local workspace labels for the task picker only. */
  projectPath?: string
  projectPaths?: string[]
  parentId?: string
  startedAt?: string
  updatedAt?: string
  archived?: boolean
  state: KbAgentState
  reason?: string
  publishedCount?: number
  autoPublishedCount?: number
  summaryOnly?: boolean
  outcome?: 'published' | 'summary' | 'empty' | 'skipped'
}
export interface KbAgentEvidence { id: string; role: 'user' | 'assistant' | 'tool' | 'document'; text: string; at?: string }
export interface KbAgentClaim {
  id: string
  kind: 'decision' | 'fact' | 'proposal' | 'experience' | 'unverified'
  modelReviewed?: boolean
  autoPublished?: boolean
  implementation?: 'implemented' | 'planned' | 'unknown'
  text: string
  at?: string
  evidence: KbAgentEvidence[]
  blockedReason?: string
  reviewNotes?: string[]
}
export interface KbAgentReview extends KbAgentRef {
  claims: KbAgentClaim[]
  warnings: string[]
  privateOnly?: boolean
}
export type KbAgentIgnore = 'revision' | 'always' | 'restore'
export type KbAgentMode = 'local' | 'ai'
export interface KbAgentSettings { enabled: KbAgentKind[]; autoScan: boolean }
export interface KbAgentSnapshot extends KbAgentSettings {
  tasks: KbAgentTask[]
  roots: Array<{ kind: KbAgentKind; name: string }>
  warnings: string[]
  lastScan?: string
  model?: string
  modelToken?: string
}
export interface KbAgentProgressDetail {
  stage: 'prepare' | 'filter' | 'extract' | 'synthesize' | 'verify' | 'save' | 'complete'
  part?: number
  parts?: number
  request?: number
  receivedChars?: number
}
export interface KbAgentProgress extends Partial<KbAgentProgressDetail> {
  action: 'scan' | 'parse' | 'publish'
  done: number
  total: number
  key?: string
}
export interface KbAgentPublish extends KbAgentRef { claimIds: string[] }
export interface KbAgentApi {
  list(): Promise<KbAgentSnapshot>
  scan(): Promise<KbAgentSnapshot>
  settings(input: KbAgentSettings): Promise<KbAgentSnapshot>
  chooseRoot(kind: KbAgentKind, mode: 'file' | 'directory' | 'reset'): Promise<KbAgentSnapshot>
  parse(refs: KbAgentParseRef[], mode: KbAgentMode, modelToken?: string): Promise<KbAgentSnapshot>
  review(ref: KbAgentRef): Promise<KbAgentReview>
  undo(ref: KbAgentRef): Promise<KbAgentSnapshot>
  publish(items: KbAgentPublish[], privacy: 'private' | 'normal'): Promise<KbAgentSnapshot>
  ignore(refs: KbAgentRef[], mode: KbAgentIgnore): Promise<KbAgentSnapshot>
  cancel(): Promise<void>
  onProgress(fn: (event: KbAgentProgress) => void): () => void
}
export interface KbAgentSource {
  kind: KbAgentKind
  key: string
  revision: number
  claimId: string
  claimKind: 'decision' | 'fact' | 'proposal' | 'experience'
  reviewMode?: 'model' | 'manual'
  implementation?: 'implemented' | 'planned' | 'unknown'
  startedAt?: string
  lastActivityAt?: string
  occurredAt?: string
  reviewedAt: string
  evidenceIds: string[]
}
