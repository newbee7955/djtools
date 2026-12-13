import type { AiTokenUsage } from '../../ai/openai-compat.ts'
import type {
  KernelMessage,
  KernelToolCall,
  RiskClass,
  ToolCallLogEntry,
  TrustBoundary
} from '../../../shared/assistant.ts'

export interface ModelToolSchema {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export interface ModelStreamRequest {
  messages: KernelMessage[]
  tools?: ModelToolSchema[]
  toolChoice?: 'auto' | 'none'
  temperature?: number
  maxTokens?: number
  reasoningInToolLoop?: boolean
  signal: AbortSignal
}

export type ModelEvent =
  | { type: 'text-delta'; text: string }
  | { type: 'reasoning-delta'; text: string }
  | { type: 'tool-call'; call: KernelToolCall }
  | { type: 'usage'; usage: AiTokenUsage }
  | { type: 'finish'; finishReason: 'stop' | 'tool_calls' | 'length' | 'unknown' }

export interface ModelDriver {
  stream(request: ModelStreamRequest): AsyncIterable<ModelEvent>
}

export interface KernelToolDefinition {
  name: string
  title: string
  description: string
  inputSchema: Record<string, unknown>
  riskClass: RiskClass
  trustBoundary: TrustBoundary
}

export interface KernelToolExecutionResult {
  status: 'succeeded' | 'failed' | 'denied'
  output: unknown
  errorCode?: string
  errorMessage?: string
  fullLogPath?: string
}

export interface KernelToolHandler {
  listDefinitions(): KernelToolDefinition[]
  validateArgs(toolName: string, args: unknown): { valid: true; normalized: Record<string, unknown> } | { valid: false; error: string }
  executeTool(input: {
    callId: string
    stepId: string
    toolName: string
    args: Record<string, unknown>
    triggeredAfterUntrustedData: boolean
    signal: AbortSignal
  }): Promise<KernelToolExecutionResult>
}

export interface AgentLoopOptions {
  runId: string
  stepId: string
  driver: ModelDriver
  messages: KernelMessage[]
  toolHandler: KernelToolHandler
  allowTools?: boolean
  maxSteps?: number
  contextLimitTokens?: number
  reasoningInToolLoop?: boolean
  redact?: (text: string) => string
  onTextDelta?: (delta: string) => void
  onReasoningDelta?: (delta: string) => void
  onToolStart?: (entry: ToolCallLogEntry) => void
  onToolFinish?: (entry: ToolCallLogEntry) => void
  onMessageAppended?: (message: KernelMessage) => void
  signal: AbortSignal
}

export interface AgentLoopResult {
  messages: KernelMessage[]
  finalText: string
  finalReasoning: string
  stepsExecuted: number
  hitMaxSteps: boolean
  toolCallsCount: number
  toolLogs: ToolCallLogEntry[]
  usage: AiTokenUsage
}
