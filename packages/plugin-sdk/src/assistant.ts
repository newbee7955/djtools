/**
 * 豆角智能助手官方插件 SDK 类型定义
 */

export type AssistantRunSource = 'chat' | 'scenario' | 'schedule';

export type AssistantRunStatus =
  | 'queued'
  | 'running'
  | 'awaiting_approval'
  | 'completed'
  | 'failed'
  | 'canceled';

export type AssistantStepKind = 'tool' | 'llm' | 'agent';

export type AssistantStepStatus =
  | 'pending'
  | 'running'
  | 'awaiting_approval'
  | 'completed'
  | 'failed'
  | 'skipped'
  | 'canceled';

export type AssistantRiskClass = 'read' | 'write' | 'exec';

export type AssistantTrustBoundary = 'trusted_meta' | 'untrusted_data';

export type AssistantCommandRiskLevel = 'normal' | 'high' | 'blocked';

export type AssistantScenarioId =
  | 'weekly-report'
  | 'meeting-minutes'
  | 'folder-doc-summary'
  | 'excel-analyze'
  | 'ocr-extract'
  | 'folder-organize'
  | 'pc-health-check';

export type AssistantArtifactKind = 'markdown' | 'xlsx' | 'clipboard' | 'notepad' | 'kb' | 'file' | 'image' | 'video' | 'archive';

export interface AssistantArtifactRecord {
  id: string;
  kind: AssistantArtifactKind;
  title: string;
  path?: string;
  preview?: string;
  undoBatchId?: string;
  createdAt: number;
}

export interface AssistantKernelToolCall {
  id: string;
  name: string;
  argumentsJson: string;
}

export interface AssistantKernelMessage {
  id: string;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  reasoning?: string;
  toolCalls?: AssistantKernelToolCall[];
  toolCallId?: string;
  toolName?: string;
  truncated?: boolean;
  createdAt: number;
}

export interface AssistantToolCallLogEntry {
  id: string;
  stepId: string;
  toolName: string;
  riskClass: AssistantRiskClass;
  trustBoundary: AssistantTrustBoundary;
  argsSummary: string;
  status: 'running' | 'awaiting_approval' | 'succeeded' | 'failed' | 'denied';
  outputSummary?: string;
  fullLogPath?: string;
  errorCode?: string;
  errorMessage?: string;
  startedAt: number;
  finishedAt?: number;
}

export interface AssistantStepRecord {
  id: string;
  index: number;
  kind: AssistantStepKind;
  title: string;
  status: AssistantStepStatus;
  startedAt?: number;
  finishedAt?: number;
  summary?: string;
  error?: string;
  toolCalls: AssistantToolCallLogEntry[];
}

export interface AssistantPendingApprovalRequest {
  id: string;
  runId: string;
  stepId: string;
  toolName: string;
  riskClass: AssistantRiskClass;
  riskLevel: AssistantCommandRiskLevel;
  title: string;
  summary: string;
  args: Record<string, unknown>;
  editableCommand?: {
    shell: 'powershell' | 'cmd' | 'python';
    command: string;
    cwd: string;
  };
  reasons: string[];
  triggeredAfterUntrustedData: boolean;
  allowSessionWriteTrust: boolean;
  createdAt: number;
  expiresAt: number;
}

export interface AssistantApprovalDecisionInput {
  runId: string;
  approvalId: string;
  decision: 'approve' | 'deny';
  editedCommand?: string;
  reason?: string;
  trustWriteInSession?: boolean;
}

export interface AssistantApprovalAuditRecord {
  approvalId: string;
  toolName: string;
  riskLevel: AssistantCommandRiskLevel;
  decision: 'approved' | 'denied' | 'expired';
  editedCommand?: string;
  reason?: string;
  decidedAt: number;
}

export interface AssistantRunRecord {
  id: string;
  source: AssistantRunSource;
  status: AssistantRunStatus;
  title: string;
  sessionId?: string;
  scenarioId?: AssistantScenarioId;
  taskId?: string;
  mode: 'interactive' | 'standard' | 'full-auto';
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  steps: AssistantStepRecord[];
  artifacts: AssistantArtifactRecord[];
  pendingApproval?: AssistantPendingApprovalRequest;
  approvals: AssistantApprovalAuditRecord[];
  outputText?: string;
  reasoningText?: string;
  error?: string;
  cancelReason?: string;
}

export interface AssistantRunSummary {
  id: string;
  source: AssistantRunSource;
  status: AssistantRunStatus;
  title: string;
  sessionId?: string;
  scenarioId?: AssistantScenarioId;
  taskId?: string;
  mode: 'interactive' | 'standard' | 'full-auto';
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  artifactCount: number;
  hasPendingApproval: boolean;
  error?: string;
}

export type AssistantSessionWorkspaceAccessMode = 'approval' | 'full-access';

export interface AssistantCreateSessionInput {
  title?: string;
  workspaceDir?: string;
  workspaceAccessMode?: AssistantSessionWorkspaceAccessMode;
}

export interface AssistantUpdateSessionInput {
  sessionId: string;
  title?: string;
  workspaceDir?: string | null;
  workspaceAccessMode?: AssistantSessionWorkspaceAccessMode;
}

export interface AssistantSessionRecord {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  workspaceDir?: string;
  workspaceAccessMode?: AssistantSessionWorkspaceAccessMode;
  sessionTrustedWriteTools: string[];
  messages: AssistantKernelMessage[];
  runIds: string[];
}

export interface AssistantSessionSummary {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  workspaceDir?: string;
  workspaceAccessMode?: AssistantSessionWorkspaceAccessMode;
  messageCount: number;
  lastRunId?: string;
}

export type AssistantTriggerConfig =
  | { kind: 'once'; at: number }
  | { kind: 'daily'; hour: number; minute: number; weekdaysOnly: boolean }
  | { kind: 'weekly'; days: number[]; hour: number; minute: number }
  | { kind: 'monthly'; dayOfMonth: number; hour: number; minute: number }
  | { kind: 'interval'; everyMinutes: number }
  | { kind: 'startup'; delayMinutes: number };

export type AssistantPreApprovalRule =
  | {
      kind: 'write';
      tool: string;
      targetDir: string;
      filenameTemplate?: string;
    }
  | {
      kind: 'exec';
      shell: 'powershell' | 'cmd';
      exactCommand: string;
      cwd: string;
    };

export interface AssistantScheduledTask {
  id: string;
  name: string;
  enabled: boolean;
  trigger: AssistantTriggerConfig;
  target:
    | { type: 'scenario'; scenarioId: AssistantScenarioId; params: Record<string, unknown> }
    | { type: 'prompt'; prompt: string };
  mode: 'standard' | 'full-auto';
  preApproved: AssistantPreApprovalRule[];
  missedPolicy: 'skip' | 'run-once';
  conditions: { acPowerOnly: boolean };
  notify: 'always' | 'on-failure' | 'never';
  nextRunAt: number | null;
  lastRun?: {
    runId: string;
    status: AssistantRunStatus | 'skipped';
    at: number;
    summary?: string;
  };
  consecutiveFailures: number;
  createdAt: number;
  updatedAt: number;
}

export interface AssistantSaveScheduledTaskInput {
  id?: string;
  name: string;
  enabled: boolean;
  trigger: AssistantTriggerConfig;
  target:
    | { type: 'scenario'; scenarioId: AssistantScenarioId; params: Record<string, unknown> }
    | { type: 'prompt'; prompt: string };
  mode: 'standard' | 'full-auto';
  preApproved: AssistantPreApprovalRule[];
  missedPolicy: 'skip' | 'run-once';
  conditions: { acPowerOnly: boolean };
  notify: 'always' | 'on-failure' | 'never';
}

export interface AssistantToolCallingProbeStatus {
  status: 'supported' | 'unsupported' | 'unknown';
  providerKey: string;
  model: string;
  reasoningInToolLoop: boolean;
  checkedAt: number;
  reason?: string;
}

export interface AssistantToolStatusItem {
  name: string;
  title: string;
  description: string;
  pluginId: string;
  riskClass: AssistantRiskClass;
  trustBoundary: AssistantTrustBoundary;
  available: boolean;
  unavailableReason?: string;
}

export interface AssistantScenarioFieldDescriptor {
  key: string;
  label: string;
  type: 'text' | 'number' | 'boolean' | 'select' | 'authorized-dir' | 'file' | 'files' | 'multi-select';
  required?: boolean;
  defaultValue?: unknown;
  placeholder?: string;
  options?: Array<{ value: string; label: string }>;
}

export interface AssistantScenarioDescriptor {
  id: AssistantScenarioId;
  name: string;
  description: string;
  category: 'office' | 'diag';
  supportsSchedule: boolean;
  expectedWrites: Array<{
    tool: string;
    description: string;
    defaultTargetDirScope?: 'markdown' | 'authorized';
    filenameTemplate?: string;
  }>;
  fields: AssistantScenarioFieldDescriptor[];
}

export interface AssistantStatus {
  authorizedDirs: string[];
  schedulerPaused: boolean;
  autoStartEnabled: boolean;
  activeProvider: {
    id: string;
    name: string;
    model: string;
    supportsVision: boolean;
  } | null;
  toolCallingProbe: AssistantToolCallingProbeStatus | null;
  tools: AssistantToolStatusItem[];
  runningCount: number;
  pendingApprovalCount: number;
  whisperInstalled: boolean;
}

export interface AssistantSendMessageInput {
  sessionId: string;
  text: string;
  attachments?: Array<{
    kind: 'image' | 'file';
    path?: string;
    artifactId?: string;
    name: string;
  }>;
}

export interface AssistantRunScenarioInput {
  scenarioId: AssistantScenarioId;
  params: Record<string, unknown>;
}

export interface AssistantListRunsFilter {
  source?: AssistantRunSource;
  status?: AssistantRunStatus;
  taskId?: string;
  limit?: number;
}

export type AssistantEvent =
  | { type: 'run-status'; runId: string; status: AssistantRunStatus; run: AssistantRunRecord }
  | { type: 'step-status'; runId: string; step: AssistantStepRecord }
  | { type: 'text-delta'; runId: string; sessionId?: string; delta: string }
  | { type: 'reasoning-delta'; runId: string; sessionId?: string; delta: string }
  | { type: 'tool-start'; runId: string; stepId: string; entry: AssistantToolCallLogEntry }
  | { type: 'tool-output'; runId: string; stepId: string; toolCallId: string; chunk: string; stream: 'stdout' | 'stderr' }
  | { type: 'tool-finish'; runId: string; stepId: string; entry: AssistantToolCallLogEntry }
  | { type: 'approval-required'; runId: string; approval: AssistantPendingApprovalRequest }
  | { type: 'artifact-created'; runId: string; artifact: AssistantArtifactRecord }
  | { type: 'task-updated'; task?: AssistantScheduledTask; deletedTaskId?: string; schedulerPaused?: boolean };

export interface AssistantPluginApi {
  getStatus(): Promise<AssistantStatus>;
  probeToolCalling(providerId?: string): Promise<AssistantToolCallingProbeStatus>;
  addAuthorizedDir(): Promise<{ canceled: boolean; dirPath?: string; authorizedDirs: string[]; error?: string }>;
  removeAuthorizedDir(dirPath: string): Promise<{ authorizedDirs: string[] }>;
  pickWorkspaceDir(): Promise<{ canceled: boolean; dirPath?: string; error?: string }>;
  listSessions(): Promise<AssistantSessionSummary[]>;
  createSession(input?: AssistantCreateSessionInput): Promise<AssistantSessionRecord>;
  updateSession(input: AssistantUpdateSessionInput): Promise<AssistantSessionRecord>;
  getSession(sessionId: string): Promise<AssistantSessionRecord | null>;
  deleteSession(sessionId: string): Promise<boolean>;
  sendMessage(input: AssistantSendMessageInput): Promise<AssistantRunRecord>;
  promoteRunToSession(runId: string): Promise<AssistantSessionRecord>;
  listScenarios(): Promise<AssistantScenarioDescriptor[]>;
  runScenario(input: AssistantRunScenarioInput): Promise<AssistantRunRecord>;
  getRun(runId: string): Promise<AssistantRunRecord | null>;
  listRuns(filter?: AssistantListRunsFilter): Promise<AssistantRunSummary[]>;
  approveAction(input: AssistantApprovalDecisionInput): Promise<{ accepted: boolean }>;
  cancelRun(runId: string): Promise<{ canceled: boolean }>;
  undoOrganize(batchId: string): Promise<{ restoredCount: number; skippedCount: number; errors: string[] }>;
  listTasks(): Promise<AssistantScheduledTask[]>;
  saveTask(input: AssistantSaveScheduledTaskInput): Promise<AssistantScheduledTask>;
  deleteTask(taskId: string): Promise<boolean>;
  toggleTask(taskId: string, enabled: boolean): Promise<AssistantScheduledTask>;
  runTaskNow(taskId: string): Promise<AssistantRunRecord>;
  setSchedulerPaused(paused: boolean): Promise<{ schedulerPaused: boolean }>;
  enableAutoStart(): Promise<{ enabled: boolean }>;
  openArtifact(input: { runId: string; artifactId: string; mode?: 'open' | 'reveal' }): Promise<{ opened: boolean }>;
  onEvent(callback: (event: AssistantEvent) => void): () => void;
}
