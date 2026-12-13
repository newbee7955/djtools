export type KbAgentKind = 'codex' | 'chatgpt' | 'zcode' | 'antigravity' | 'claude-code'
export type KbAgentState = 'new' | 'updated' | 'failed' | 'review' | 'done' | 'ignored' | 'unavailable'
export interface KbAgentRef { key: string; revision: number }
export interface KbAgentTask extends KbAgentRef {
  kind: KbAgentKind
  title: string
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
}
export interface KbAgentEvidence { id: string; role: 'user' | 'assistant' | 'tool'; text: string; at?: string }
export interface KbAgentClaim {
  id: string
  kind: 'decision' | 'fact' | 'unverified'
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
export interface KbAgentProgress { action: 'scan' | 'parse' | 'publish'; done: number; total: number }
export interface KbAgentPublish extends KbAgentRef { claimIds: string[] }
export interface KbAgentApi {
  list(): Promise<KbAgentSnapshot>
  scan(): Promise<KbAgentSnapshot>
  settings(input: KbAgentSettings): Promise<KbAgentSnapshot>
  chooseRoot(kind: KbAgentKind, mode: 'file' | 'directory' | 'reset'): Promise<KbAgentSnapshot>
  parse(refs: KbAgentRef[], mode: KbAgentMode, modelToken?: string): Promise<KbAgentSnapshot>
  review(ref: KbAgentRef): Promise<KbAgentReview>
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
  claimKind: 'decision' | 'fact'
  startedAt?: string
  lastActivityAt?: string
  occurredAt?: string
  reviewedAt: string
  evidenceIds: string[]
}
