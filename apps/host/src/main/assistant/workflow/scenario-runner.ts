import { randomUUID } from 'node:crypto'
import type {
  ArtifactRecord,
  KernelMessage,
  RunRecord,
  ScenarioId,
  StepRecord,
  ToolCallLogEntry
} from '../../../shared/assistant.ts'
import type { ModelDriver } from '../kernel/types.ts'
import { runAgentLoop } from '../kernel/agent-loop.ts'
import type { AssistantToolRegistry } from '../tools/registry.ts'
import { redactSensitiveText } from '../safety/redact.ts'

export interface WorkflowContext {
  run: RunRecord
  params: Record<string, unknown>
  vars: Record<string, any>
  artifacts: ArtifactRecord[]
  driver: ModelDriver
  supportsTools: boolean
  reasoningInToolLoop: boolean
  registry: AssistantToolRegistry
  signal: AbortSignal
  executeToolWithApproval: (input: {
    stepId: string
    toolName: string
    args: Record<string, unknown>
    triggeredAfterUntrustedData?: boolean
  }) => Promise<{ status: 'succeeded' | 'failed' | 'denied'; output: unknown; errorCode?: string; errorMessage?: string; fullLogPath?: string }>
  addArtifact: (artifact: Omit<ArtifactRecord, 'id' | 'createdAt'>) => ArtifactRecord
  emitTextDelta: (delta: string) => void
  emitReasoningDelta: (delta: string) => void
  emitStepUpdate: (step: StepRecord) => void
  emitToolStart: (stepId: string, entry: ToolCallLogEntry) => void
  emitToolFinish: (stepId: string, entry: ToolCallLogEntry) => void
}

export interface WorkflowStepDef {
  id: string
  kind: 'tool' | 'llm' | 'agent'
  title: string
  /** 可选跳过条件；返回 false 则标记 skipped 并跳过 */
  when?: (ctx: WorkflowContext) => boolean
  /** kind='tool' 时使用 */
  runTool?: (ctx: WorkflowContext, step: StepRecord) => Promise<{ summary?: string; saveAs?: string; output?: unknown }>
  /** kind='llm' 时使用：构建单轮无工具消息 */
  buildLlmMessages?: (ctx: WorkflowContext) => KernelMessage[]
  responseFormat?: 'text' | 'json'
  onLlmResult?: (ctx: WorkflowContext, text: string) => Promise<{ summary?: string }> | { summary?: string }
  /** kind='agent' 时使用 */
  buildAgentMessages?: (ctx: WorkflowContext) => KernelMessage[]
  allowedToolNames?: string[]
  maxAgentSteps?: number
  onAgentResult?: (ctx: WorkflowContext, text: string) => Promise<{ summary?: string }> | { summary?: string }
}

export interface ScenarioDefinition {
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
  fields: Array<{
    key: string
    label: string
    type: 'text' | 'number' | 'boolean' | 'select' | 'authorized-dir' | 'file' | 'files' | 'multi-select'
    required?: boolean
    defaultValue?: unknown
    placeholder?: string
    options?: Array<{ value: string; label: string }>
  }>
  buildSteps: (params: Record<string, unknown>) => WorkflowStepDef[]
}

export async function runScenarioWorkflow(
  scenario: ScenarioDefinition,
  ctx: WorkflowContext
): Promise<{ outputText: string; reasoningText: string }> {
  const stepDefs = scenario.buildSteps(ctx.params)
  ctx.run.steps = stepDefs.map((d, index) => ({
    id: d.id,
    index,
    kind: d.kind,
    title: d.title,
    status: 'pending',
    toolCalls: []
  }))

  let lastOutputText = ''
  let combinedReasoning = ''

  for (let i = 0; i < stepDefs.length; i++) {
    if (ctx.signal.aborted) {
      throw ctx.signal.reason ?? new Error('运行已取消')
    }
    const def = stepDefs[i]
    const step = ctx.run.steps[i]

    if (def.when && !def.when(ctx)) {
      step.status = 'skipped'
      step.summary = '按当前条件跳过'
      ctx.emitStepUpdate({ ...step })
      continue
    }

    step.status = 'running'
    step.startedAt = Date.now()
    ctx.emitStepUpdate({ ...step })

    try {
      if (def.kind === 'tool') {
        if (!def.runTool) throw new Error(`步骤 ${def.title} 缺少 runTool 实现`)
        const res = await def.runTool(ctx, step)
        if (res.saveAs) ctx.vars[res.saveAs] = res.output
        step.summary = res.summary ?? '完成'
      } else if (def.kind === 'llm') {
        if (!def.buildLlmMessages) throw new Error(`步骤 ${def.title} 缺少 buildLlmMessages 实现`)
        const messages = def.buildLlmMessages(ctx)
        let text = ''
        let reasoning = ''
        for await (const ev of ctx.driver.stream({
          messages,
          signal: ctx.signal
        })) {
          if (ev.type === 'text-delta') {
            text += ev.text
            ctx.emitTextDelta(ev.text)
          } else if (ev.type === 'reasoning-delta') {
            reasoning += ev.text
            ctx.emitReasoningDelta(ev.text)
          }
        }
        lastOutputText = text
        if (reasoning) combinedReasoning += (combinedReasoning ? '\n' : '') + reasoning
        const handled = await def.onLlmResult?.(ctx, text)
        step.summary = handled?.summary ?? `生成 ${text.length} 字`
      } else {
        if (!ctx.supportsTools) {
          step.status = 'skipped'
          step.finishedAt = Date.now()
          step.summary = '当前模型不支持工具调用，已跳过自主深挖步骤'
          ctx.emitStepUpdate({ ...step })
          continue
        }
        if (!def.buildAgentMessages) throw new Error(`步骤 ${def.title} 缺少 buildAgentMessages 实现`)
        const allowedSet = def.allowedToolNames ? new Set(def.allowedToolNames) : null
        const allDefs = ctx.registry.listAvailableForKernel({ includeHiddenNames: def.allowedToolNames })
        const filteredDefs = allowedSet ? allDefs.filter((d) => allowedSet.has(d.name)) : allDefs
        const res = await runAgentLoop({
          runId: ctx.run.id,
          stepId: step.id,
          driver: ctx.driver,
          messages: def.buildAgentMessages(ctx),
          maxSteps: def.maxAgentSteps ?? 4,
          reasoningInToolLoop: ctx.reasoningInToolLoop,
          redact: redactSensitiveText,
          onTextDelta: ctx.emitTextDelta,
          onReasoningDelta: ctx.emitReasoningDelta,
          onToolStart: (entry) => {
            step.toolCalls.push(entry)
            ctx.emitToolStart(step.id, entry)
          },
          onToolFinish: (entry) => {
            const idx = step.toolCalls.findIndex((t) => t.id === entry.id)
            if (idx >= 0) step.toolCalls[idx] = entry
            ctx.emitToolFinish(step.id, entry)
          },
          toolHandler: {
            listDefinitions: () => filteredDefs,
            validateArgs: (name, args) => ctx.registry.validateArgs(name, args),
            executeTool: (input) =>
              ctx.executeToolWithApproval({
                stepId: input.stepId,
                toolName: input.toolName,
                args: input.args,
                triggeredAfterUntrustedData: input.triggeredAfterUntrustedData
              })
          },
          signal: ctx.signal
        })
        lastOutputText = res.finalText || lastOutputText
        if (res.finalReasoning) combinedReasoning += (combinedReasoning ? '\n' : '') + res.finalReasoning
        const handled = await def.onAgentResult?.(ctx, res.finalText)
        step.summary = handled?.summary ?? `自主执行 ${res.stepsExecuted} 步`
      }

      step.status = 'completed'
      step.finishedAt = Date.now()
      ctx.emitStepUpdate({ ...step })
    } catch (err: unknown) {
      step.status = ctx.signal.aborted ? 'canceled' : 'failed'
      step.finishedAt = Date.now()
      step.error = err instanceof Error ? err.message : '步骤执行失败'
      ctx.emitStepUpdate({ ...step })
      throw err
    }
  }

  return {
    outputText: lastOutputText,
    reasoningText: combinedReasoning
  }
}
