import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv'
import type { JsonSchemaType, JsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/types.js'
import type { ArtifactRecord, RiskClass, TrustBoundary } from '../../../shared/assistant.ts'
import type { RegisteredTool } from '../../../shared/ai-tools.ts'
import type { KernelToolDefinition } from '../kernel/types.ts'

export interface AssistantToolContext {
  runId: string
  stepId: string
  workspaceDir?: string
  signal?: AbortSignal
  onShellOutput?: (stream: 'stdout' | 'stderr', chunk: string) => void
}

export interface AssistantToolOutcome {
  output: unknown
  fullLogPath?: string
  artifacts?: Array<Omit<ArtifactRecord, 'id' | 'createdAt'>>
}

export interface AssistantToolDefinition {
  name: string
  title: string
  description: string
  pluginId: string
  inputSchema: Record<string, unknown>
  riskClass: RiskClass
  trustBoundary: TrustBoundary
  /** 是否向大模型对话工具列表和 UI 可用工具状态面板暴露；默认 true，设 false 仅限预制场景内部调用 */
  exposeToModel?: boolean
  execute: (args: Record<string, unknown>, context: AssistantToolContext) => Promise<AssistantToolOutcome | unknown>
}

interface InternalEntry {
  definition: AssistantToolDefinition
  validate: JsonSchemaValidator<Record<string, unknown>>
}

export class AssistantToolError extends Error {
  public readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'AssistantToolError'
    this.code = code
  }
}

/**
 * 智能助手专用工具注册表：
 * 与对外 LocalMcpServer 的 ToolRegistry 完全隔离，确保诊断/命令/办公工具不向外部 MCP 暴露；
 * 支持返回结构化脱敏可读错误供模型自纠正，并按插件启用状态动态过滤可用工具。
 */
export class AssistantToolRegistry {
  private readonly entries = new Map<string, InternalEntry>()
  private readonly isPluginEnabled: (pluginId: string) => boolean

  constructor(options?: { isPluginEnabled?: (pluginId: string) => boolean }) {
    this.isPluginEnabled = options?.isPluginEnabled ?? (() => true)
  }

  public register(tool: AssistantToolDefinition): void {
    if (!/^[a-zA-Z0-9_.-]{1,128}$/.test(tool.name) || this.entries.has(tool.name)) {
      throw new Error(`无效或重复的助手工具名：${tool.name}`)
    }
    const validate = new AjvJsonSchemaValidator().getValidator<Record<string, unknown>>(
      tool.inputSchema as JsonSchemaType
    )
    this.entries.set(tool.name, {
      definition: { ...tool, inputSchema: structuredClone(tool.inputSchema) },
      validate
    })
  }

  /**
   * 将 host-tools.ts 中的已有工具桥接为内部助手工具，调用时注入 source: 'agent'。
   */
  public registerSharedHostTool(
    tool: RegisteredTool,
    overrides?: { riskClass?: RiskClass; trustBoundary?: TrustBoundary; exposeToModel?: boolean }
  ): void {
    const inferredRisk: RiskClass = overrides?.riskClass ?? (tool.requiresApproval || !tool.readOnly ? 'write' : 'read')
    const inferredTrust: TrustBoundary =
      overrides?.trustBoundary ??
      (tool.name === 'ocr_recognize' ||
      tool.name.startsWith('clipboard_') ||
      tool.name.startsWith('markdown_') ||
      tool.name.startsWith('notepad_') ||
      tool.name.startsWith('kb_')
        ? 'untrusted_data'
        : 'trusted_meta')

    this.register({
      name: tool.name,
      title: tool.title,
      description: tool.description,
      pluginId: tool.pluginId,
      inputSchema: tool.inputSchema,
      riskClass: inferredRisk,
      trustBoundary: inferredTrust,
      exposeToModel: overrides?.exposeToModel,
      execute: async (args, context) => {
        const result = await tool.execute(args, {
          source: 'agent',
          clientId: `assistant:${context.runId}`,
          signal: context.signal
        })
        return { output: result }
      }
    })
  }

  public isToolAvailable(name: string): { available: boolean; reason?: string } {
    const entry = this.entries.get(name)
    if (!entry) return { available: false, reason: '工具未注册' }
    try {
      if (!this.isPluginEnabled(entry.definition.pluginId)) {
        return { available: false, reason: `所属插件 ${entry.definition.pluginId} 未安装或未启用` }
      }
      return { available: true }
    } catch {
      return { available: false, reason: '插件状态不可用' }
    }
  }

  public getDefinition(name: string): AssistantToolDefinition | undefined {
    return this.entries.get(name)?.definition
  }

  public listAllStatus(): Array<{
    name: string
    title: string
    description: string
    pluginId: string
    riskClass: RiskClass
    trustBoundary: TrustBoundary
    available: boolean
    unavailableReason?: string
  }> {
    return Array.from(this.entries.values())
      .filter((entry) => entry.definition.exposeToModel !== false)
      .map((entry) => {
        const avail = this.isToolAvailable(entry.definition.name)
        return {
          name: entry.definition.name,
          title: entry.definition.title,
          description: entry.definition.description,
          pluginId: entry.definition.pluginId,
          riskClass: entry.definition.riskClass,
          trustBoundary: entry.definition.trustBoundary,
          available: avail.available,
          unavailableReason: avail.reason
        }
      })
  }

  public listAvailableForKernel(options?: { includeHiddenNames?: readonly string[] }): KernelToolDefinition[] {
    const includeSet = options?.includeHiddenNames ? new Set(options.includeHiddenNames) : null
    const list: KernelToolDefinition[] = []
    for (const entry of this.entries.values()) {
      if (entry.definition.exposeToModel === false && !includeSet?.has(entry.definition.name)) continue
      if (!this.isToolAvailable(entry.definition.name).available) continue
      list.push({
        name: entry.definition.name,
        title: entry.definition.title,
        description: entry.definition.description,
        inputSchema: structuredClone(entry.definition.inputSchema),
        riskClass: entry.definition.riskClass,
        trustBoundary: entry.definition.trustBoundary
      })
    }
    return list
  }

  public validateArgs(
    name: string,
    args: unknown
  ): { valid: true; normalized: Record<string, unknown> } | { valid: false; error: string } {
    const entry = this.entries.get(name)
    if (!entry) return { valid: false, error: `工具 ${name} 不存在` }
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      return { valid: false, error: '工具参数必须是 JSON 对象' }
    }
    const snapshot = structuredClone(args) as Record<string, unknown>
    const result = entry.validate(snapshot)
    if (!result.valid) {
      return { valid: false, error: result.errorMessage || '参数不符合 Schema 规范' }
    }
    return { valid: true, normalized: snapshot }
  }

  public async executeDirect(
    name: string,
    args: Record<string, unknown>,
    context: AssistantToolContext
  ): Promise<AssistantToolOutcome> {
    const entry = this.entries.get(name)
    if (!entry) {
      throw new AssistantToolError('UNKNOWN_TOOL', `工具 ${name} 不存在`)
    }
    const avail = this.isToolAvailable(name)
    if (!avail.available) {
      throw new AssistantToolError('PLUGIN_DISABLED', avail.reason || '所属插件未启用')
    }
    const valid = this.validateArgs(name, args)
    if (!valid.valid) {
      throw new AssistantToolError('INVALID_ARGS', valid.error)
    }
    try {
      const raw = await entry.definition.execute(valid.normalized, context)
      if (raw && typeof raw === 'object' && 'output' in raw) {
        return raw as AssistantToolOutcome
      }
      return { output: raw }
    } catch (err: unknown) {
      if (err instanceof AssistantToolError) throw err
      const msg = err instanceof Error ? err.message : '工具执行异常'
      throw new AssistantToolError('EXEC_FAILED', msg.slice(0, 400))
    }
  }
}
