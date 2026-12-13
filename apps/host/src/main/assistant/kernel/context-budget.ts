import type { KernelMessage } from '../../../shared/assistant.ts'
import type { ModelToolSchema } from './types.ts'

export const DEFAULT_CONTEXT_LIMIT_TOKENS = 32_768
export const RESERVED_OUTPUT_TOKENS = 4_096
export const MAX_TOOL_RESULT_CHARS = 8_000

const CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/g

/**
 * 轻量 token 估算：中文按 1 字≈1 token，其余按 4 字符≈1 token，加上每条消息结构开销。
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0
  const cjkMatches = text.match(CJK_RE)
  const cjkCount = cjkMatches ? cjkMatches.length : 0
  const otherCount = Math.max(0, text.length - cjkCount)
  return cjkCount + Math.ceil(otherCount / 4)
}

export function estimateMessageTokens(msg: KernelMessage): number {
  let tokens = 12 + estimateTextTokens(msg.content)
  if (msg.toolCalls) {
    for (const call of msg.toolCalls) {
      tokens += 16 + estimateTextTokens(call.name) + estimateTextTokens(call.argumentsJson)
    }
  }
  return tokens
}

export function estimateToolsTokens(tools: readonly ModelToolSchema[] | undefined): number {
  if (!tools || tools.length === 0) return 0
  let sum = 32
  for (const t of tools) {
    sum += 24 + estimateTextTokens(t.name) + estimateTextTokens(t.description) + estimateTextTokens(JSON.stringify(t.parameters))
  }
  return sum
}

export function truncateToolText(text: string, fullLogPath?: string, maxChars = MAX_TOOL_RESULT_CHARS): {
  text: string
  truncated: boolean
} {
  if (text.length <= maxChars) {
    return { text, truncated: false }
  }
  const headLen = Math.floor(maxChars * 0.35)
  const tailLen = Math.max(200, maxChars - headLen - 160)
  const note = fullLogPath
    ? `\n\n...[已截断：原始共 ${text.length} 字符，完整日志见 ${fullLogPath}]...\n\n`
    : `\n\n...[已截断：原始共 ${text.length} 字符，已省略中间部分]...\n\n`
  return {
    text: text.slice(0, headLen) + note + text.slice(text.length - tailLen),
    truncated: true
  }
}

interface TurnGroup {
  messages: KernelMessage[]
}

function groupIntoTurns(nonSystemMessages: KernelMessage[]): TurnGroup[] {
  const groups: TurnGroup[] = []
  let current: KernelMessage[] = []
  for (const msg of nonSystemMessages) {
    if (msg.role === 'user' && current.length > 0) {
      groups.push({ messages: current })
      current = [msg]
    } else {
      current.push(msg)
    }
  }
  if (current.length > 0) {
    groups.push({ messages: current })
  }
  return groups
}

/**
 * 确定性上下文裁剪：
 * 1. 始终保留 system 消息、工具定义以及最后一个交互轮次（含最近 user 及进行中工具链）；
 * 2. 超出预算时先折叠较早轮次中的 tool 返回正文；
 * 3. 若仍超预算，按完整轮次从最旧开始丢弃，绝不遗留孤立 tool 消息。
 */
export function fitMessagesToBudget(input: {
  messages: KernelMessage[]
  tools?: ModelToolSchema[]
  contextLimitTokens?: number
  reservedOutputTokens?: number
  runId?: string
}): KernelMessage[] {
  const limit = input.contextLimitTokens ?? DEFAULT_CONTEXT_LIMIT_TOKENS
  const reserved = input.reservedOutputTokens ?? RESERVED_OUTPUT_TOKENS
  const budget = Math.max(2_048, limit - reserved - estimateToolsTokens(input.tools))

  const systemMessages = input.messages.filter((m) => m.role === 'system')
  const nonSystem = input.messages.filter((m) => m.role !== 'system')
  if (nonSystem.length === 0) return [...systemMessages]

  const turns = groupIntoTurns(nonSystem)
  const systemTokens = systemMessages.reduce((acc, m) => acc + estimateMessageTokens(m), 0)

  const totalTokens = () =>
    systemTokens +
    turns.reduce((acc, g) => acc + g.messages.reduce((s, m) => s + estimateMessageTokens(m), 0), 0)

  if (totalTokens() <= budget) {
    return [...systemMessages, ...turns.flatMap((g) => g.messages)]
  }

  // 第一级：把非最后一轮的较长 tool 返回正文折叠为占位引用
  const clonedTurns: TurnGroup[] = turns.map((g) => ({
    messages: g.messages.map((m) => ({ ...m }))
  }))
  const lastTurnIndex = clonedTurns.length - 1
  for (let i = 0; i < lastTurnIndex && totalTokensIn(systemTokens, clonedTurns) > budget; i++) {
    for (const msg of clonedTurns[i].messages) {
      if (msg.role === 'tool' && msg.content.length > 160) {
        const ref = input.runId ? `，见运行记录 #${input.runId}` : ''
        msg.content = `[已折叠：工具 ${msg.toolName ?? ''} 结果约 ${msg.content.length} 字符${ref}]`
        msg.truncated = true
      }
      if (totalTokensIn(systemTokens, clonedTurns) <= budget) break
    }
  }

  // 第二级：整轮丢弃最旧轮次，但始终保留最后一个轮次
  while (clonedTurns.length > 1 && totalTokensIn(systemTokens, clonedTurns) > budget) {
    clonedTurns.shift()
  }

  return [...systemMessages, ...clonedTurns.flatMap((g) => g.messages)]
}

function totalTokensIn(systemTokens: number, turns: TurnGroup[]): number {
  let sum = systemTokens
  for (const g of turns) {
    for (const m of g.messages) {
      sum += estimateMessageTokens(m)
    }
  }
  return sum
}
