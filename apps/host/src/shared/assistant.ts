/**
 * 豆角智能助手共享契约与领域类型
 * 纯类型定义，同时被宿主主进程、Preload 与沙箱插件引用。
 */

export type RunSource = 'chat' | 'scenario' | 'schedule'

export type RunStatus =
  | 'queued'
  | 'running'
  | 'awaiting_approval'
  | 'completed'
  | 'failed'
  | 'canceled'

export type StepKind = 'tool' | 'llm' | 'agent'

export type StepStatus =
  | 'pending'
  | 'running'
  | 'awaiting_approval'
  | 'completed'
  | 'failed'
  | 'skipped'
  | 'canceled'

export type RiskClass = 'read' | 'write' | 'exec'

export type TrustBoundary = 'trusted_meta' | 'untrusted_data'

export type CommandRiskLevel = 'normal' | 'high' | 'blocked'

export type ScenarioId =
  | 'weekly-report'
  | 'meeting-minutes'
  | 'folder-doc-summary'
  | 'excel-analyze'
  | 'ocr-extract'
  | 'folder-organize'
  | 'pc-health-check'

export type ArtifactKind = 'markdown' | 'xlsx' | 'clipboard' | 'notepad' | 'kb' | 'file' | 'image' | 'video' | 'archive'

export interface ArtifactRecord {
  id: string
  kind: ArtifactKind
  title: string
  /** 工作区相对路径或本机绝对路径（clipboard/kb 可省略） */
  path?: string
  /** 写入剪贴板或便签时的简短预览 */
  preview?: string
  /** 当产物为文件整理批次时关联的 batchId，支持一键撤销 */
  undoBatchId?: string
  createdAt: number
}

export interface KernelToolCall {
  id: string
  name: string
  argumentsJson: string
}

export interface KernelMessage {
  id: string
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  reasoning?: string
  toolCalls?: KernelToolCall[]
  toolCallId?: string
  toolName?: string
  /** 仅标记是否为截断/折叠后的结果，不改变原始内容语义 */
  truncated?: boolean
  createdAt: number
}

export interface ToolCallLogEntry {
  id: string
  stepId: string
  toolName: string
  riskClass: RiskClass
  trustBoundary: TrustBoundary
  argsSummary: string
  status: 'running' | 'awaiting_approval' | 'succeeded' | 'failed' | 'denied'
  outputSummary?: string
  fullLogPath?: string
  errorCode?: string
  errorMessage?: string
  startedAt: number
  finishedAt?: number
}

export interface StepRecord {
  id: string
  index: number
  kind: StepKind
  title: string
  status: StepStatus
  startedAt?: number
  finishedAt?: number
  summary?: string
  error?: string
  toolCalls: ToolCallLogEntry[]
}

export interface CommandAnalysisResult {
  shell: 'powershell' | 'cmd'
  riskLevel: CommandRiskLevel
  commands: string[]
  reasons: string[]
  parseErrors: string[]
  normalizedScript: string
}

export interface PendingApprovalRequest {
  id: string
  runId: string
  stepId: string
  toolName: string
  riskClass: RiskClass
  riskLevel: CommandRiskLevel
  title: string
  summary: string
  args: Record<string, unknown>
  editableCommand?: {
    shell: 'powershell' | 'cmd' | 'python'
    command: string
    cwd: string
  }
  reasons: string[]
  triggeredAfterUntrustedData: boolean
  allowSessionWriteTrust: boolean
  createdAt: number
  expiresAt: number
}

export interface ApprovalDecisionInput {
  runId: string
  approvalId: string
  decision: 'approve' | 'deny'
  editedCommand?: string
  reason?: string
  trustWriteInSession?: boolean
}

export interface ApprovalAuditRecord {
  approvalId: string
  toolName: string
  riskLevel: CommandRiskLevel
  decision: 'approved' | 'denied' | 'expired'
  editedCommand?: string
  reason?: string
  decidedAt: number
}

export interface RunRecord {
  id: string
  source: RunSource
  status: RunStatus
  title: string
  sessionId?: string
  scenarioId?: ScenarioId
  taskId?: string
  mode: 'interactive' | 'standard' | 'full-auto'
  createdAt: number
  startedAt?: number
  finishedAt?: number
  steps: StepRecord[]
  artifacts: ArtifactRecord[]
  pendingApproval?: PendingApprovalRequest
  approvals: ApprovalAuditRecord[]
  outputText?: string
  reasoningText?: string
  error?: string
  cancelReason?: string
}

export interface RunSummary {
  id: string
  source: RunSource
  status: RunStatus
  title: string
  sessionId?: string
  scenarioId?: ScenarioId
  taskId?: string
  mode: 'interactive' | 'standard' | 'full-auto'
  createdAt: number
  startedAt?: number
  finishedAt?: number
  artifactCount: number
  hasPendingApproval: boolean
  error?: string
}

export type SessionWorkspaceAccessMode = 'approval' | 'full-access'

export interface CreateSessionInput {
  title?: string
  workspaceDir?: string
  workspaceAccessMode?: SessionWorkspaceAccessMode
}

export interface UpdateSessionInput {
  sessionId: string
  title?: string
  workspaceDir?: string | null
  workspaceAccessMode?: SessionWorkspaceAccessMode
}

export interface SessionRecord {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  workspaceDir?: string
  workspaceAccessMode?: SessionWorkspaceAccessMode
  /** 本会话内勾选“允许此类写入”的工具名 */
  sessionTrustedWriteTools: string[]
  messages: KernelMessage[]
  runIds: string[]
}

export interface SessionSummary {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  workspaceDir?: string
  workspaceAccessMode?: SessionWorkspaceAccessMode
  messageCount: number
  lastRunId?: string
}

export type TriggerConfig =
  | { kind: 'once'; at: number }
  | { kind: 'daily'; hour: number; minute: number; weekdaysOnly: boolean }
  | { kind: 'weekly'; days: number[]; hour: number; minute: number }
  | { kind: 'monthly'; dayOfMonth: number; hour: number; minute: number }
  | { kind: 'interval'; everyMinutes: number }
  | { kind: 'startup'; delayMinutes: number }

export type PreApprovalRule =
  | {
      kind: 'write'
      tool: string
      targetDir: string
      filenameTemplate?: string
    }
  | {
      kind: 'exec'
      shell: 'powershell' | 'cmd'
      exactCommand: string
      cwd: string
    }

export interface ScheduledTask {
  id: string
  name: string
  enabled: boolean
  trigger: TriggerConfig
  target:
    | { type: 'scenario'; scenarioId: ScenarioId; params: Record<string, unknown> }
    | { type: 'prompt'; prompt: string }
  mode: 'standard' | 'full-auto'
  preApproved: PreApprovalRule[]
  missedPolicy: 'skip' | 'run-once'
  conditions: { acPowerOnly: boolean }
  notify: 'always' | 'on-failure' | 'never'
  nextRunAt: number | null
  lastRun?: {
    runId: string
    status: RunStatus | 'skipped'
    at: number
    summary?: string
  }
  consecutiveFailures: number
  createdAt: number
  updatedAt: number
}

export interface SaveScheduledTaskInput {
  id?: string
  name: string
  enabled: boolean
  trigger: TriggerConfig
  target:
    | { type: 'scenario'; scenarioId: ScenarioId; params: Record<string, unknown> }
    | { type: 'prompt'; prompt: string }
  mode: 'standard' | 'full-auto'
  preApproved: PreApprovalRule[]
  missedPolicy: 'skip' | 'run-once'
  conditions: { acPowerOnly: boolean }
  notify: 'always' | 'on-failure' | 'never'
}

export interface ToolCallingProbeStatus {
  status: 'supported' | 'unsupported' | 'unknown'
  providerKey: string
  model: string
  reasoningInToolLoop: boolean
  checkedAt: number
  reason?: string
}

export interface AssistantToolStatusItem {
  name: string
  title: string
  description: string
  pluginId: string
  riskClass: RiskClass
  trustBoundary: TrustBoundary
  available: boolean
  unavailableReason?: string
}

export interface ScenarioFieldDescriptor {
  key: string
  label: string
  type: 'text' | 'number' | 'boolean' | 'select' | 'authorized-dir' | 'file' | 'files' | 'multi-select'
  required?: boolean
  defaultValue?: unknown
  placeholder?: string
  options?: Array<{ value: string; label: string }>
}

export interface ScenarioDescriptor {
  id: ScenarioId
  name: string
  description: string
  category: 'office' | 'diag'
  supportsSchedule: boolean
  expectedWrites: Array<{
    tool: string
    description: string
    defaultTargetDirScope?: 'markdown' | 'authorized'
    filenameTemplate?: string
  }>
  fields: ScenarioFieldDescriptor[]
}

export interface OrganizePlanItem {
  sourcePath: string
  targetPath: string
  action: 'move' | 'duplicate-quarantine' | 'skip-conflict'
  reason: string
  size: number
  sha256?: string
}

export interface UndoBatchRecord {
  batchId: string
  rootDir: string
  createdAt: number
  undoneAt?: number
  entries: Array<{
    fromPath: string
    toPath: string
    action: 'move' | 'duplicate-quarantine'
  }>
}

export interface AssistantConfig {
  version: 1
  authorizedDirs: string[]
  schedulerPaused: boolean
  probeCache: Record<string, ToolCallingProbeStatus>
}

export interface AssistantStatus {
  authorizedDirs: string[]
  schedulerPaused: boolean
  autoStartEnabled: boolean
  activeProvider: {
    id: string
    name: string
    model: string
    supportsVision: boolean
  } | null
  toolCallingProbe: ToolCallingProbeStatus | null
  tools: AssistantToolStatusItem[]
  runningCount: number
  pendingApprovalCount: number
  whisperInstalled: boolean
}

export interface SendMessageInput {
  sessionId: string
  text: string
  attachments?: Array<{
    kind: 'image' | 'file'
    path?: string
    artifactId?: string
    name: string
  }>
}

export interface RunScenarioInput {
  scenarioId: ScenarioId
  params: Record<string, unknown>
}

export interface ListRunsFilter {
  source?: RunSource
  status?: RunStatus
  taskId?: string
  limit?: number
}

export type AssistantEvent =
  | { type: 'run-status'; runId: string; status: RunStatus; run: RunRecord }
  | { type: 'step-status'; runId: string; step: StepRecord }
  | { type: 'text-delta'; runId: string; sessionId?: string; delta: string }
  | { type: 'reasoning-delta'; runId: string; sessionId?: string; delta: string }
  | { type: 'tool-start'; runId: string; stepId: string; entry: ToolCallLogEntry }
  | { type: 'tool-output'; runId: string; stepId: string; toolCallId: string; chunk: string; stream: 'stdout' | 'stderr' }
  | { type: 'tool-finish'; runId: string; stepId: string; entry: ToolCallLogEntry }
  | { type: 'approval-required'; runId: string; approval: PendingApprovalRequest }
  | { type: 'artifact-created'; runId: string; artifact: ArtifactRecord }
  | { type: 'task-updated'; task?: ScheduledTask; deletedTaskId?: string; schedulerPaused?: boolean }
