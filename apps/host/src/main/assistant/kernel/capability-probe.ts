import { randomUUID } from 'node:crypto'
import type { KernelMessage, ToolCallingProbeStatus } from '../../../shared/assistant.ts'
import type { ModelDriver, ModelToolSchema } from './types.ts'

const PROBE_TOOL: ModelToolSchema = {
  name: 'get_time',
  description: '获取当前系统时间（ISO 8601 格式）',
  parameters: {
    type: 'object',
    properties: {},
    additionalProperties: false
  }
}

async function runSingleRound(
  driver: ModelDriver,
  messages: KernelMessage[],
  tools: ModelToolSchema[],
  reasoningInToolLoop: boolean,
  signal: AbortSignal
): Promise<{
  text: string
  reasoning: string
  toolCalls: Array<{ id: string; name: string; argumentsJson: string }>
}> {
  let text = ''
  let reasoning = ''
  const toolCalls: Array<{ id: string; name: string; argumentsJson: string }> = []
  for await (const ev of driver.stream({
    messages,
    tools,
    toolChoice: 'auto',
    temperature: 0,
    maxTokens: 256,
    reasoningInToolLoop,
    signal
  })) {
    if (ev.type === 'text-delta') text += ev.text
    else if (ev.type === 'reasoning-delta') reasoning += ev.text
    else if (ev.type === 'tool-call') toolCalls.push(ev.call)
  }
  return { text, reasoning, toolCalls }
}

export async function probeToolCalling(input: {
  driver: ModelDriver
  providerKey: string
  model: string
  nowIso?: () => string
  signal?: AbortSignal
}): Promise<ToolCallingProbeStatus> {
  const signal = input.signal ?? new AbortController().signal
  const checkedAt = Date.now()
  const nowStr = input.nowIso ? input.nowIso() : new Date(checkedAt).toISOString()

  const userMsg: KernelMessage = {
    id: randomUUID(),
    role: 'user',
    content: '请立即调用 get_time 工具查询当前时间，不要自己编造。',
    createdAt: checkedAt
  }

  try {
    const round1 = await runSingleRound(input.driver, [userMsg], [PROBE_TOOL], false, signal)
    const call = round1.toolCalls.find((c) => c.name === 'get_time')
    if (!call) {
      return {
        status: 'unsupported',
        providerKey: input.providerKey,
        model: input.model,
        reasoningInToolLoop: false,
        checkedAt,
        reason: '模型首轮未按要求发起工具调用'
      }
    }

    const assistantMsg: KernelMessage = {
      id: randomUUID(),
      role: 'assistant',
      content: round1.text,
      reasoning: round1.reasoning || undefined,
      toolCalls: [call],
      createdAt: Date.now()
    }
    const toolMsg: KernelMessage = {
      id: randomUUID(),
      role: 'tool',
      toolCallId: call.id,
      toolName: 'get_time',
      content: JSON.stringify({ isoTime: nowStr }),
      createdAt: Date.now()
    }

    // 先按不回传思考内容测试第二轮；若请求被拒绝且首轮有思考内容，切换为回传思考内容再试一次。
    try {
      const round2 = await runSingleRound(
        input.driver,
        [userMsg, assistantMsg, toolMsg],
        [PROBE_TOOL],
        false,
        signal
      )
      if (!round2.text.trim() && round2.toolCalls.length === 0) {
        return {
          status: 'unsupported',
          providerKey: input.providerKey,
          model: input.model,
          reasoningInToolLoop: false,
          checkedAt,
          reason: '模型第二轮未返回有效答复'
        }
      }
      return {
        status: 'supported',
        providerKey: input.providerKey,
        model: input.model,
        reasoningInToolLoop: false,
        checkedAt
      }
    } catch (err) {
      if (!round1.reasoning) {
        throw err
      }
      const round2WithReasoning = await runSingleRound(
        input.driver,
        [userMsg, assistantMsg, toolMsg],
        [PROBE_TOOL],
        true,
        signal
      )
      if (!round2WithReasoning.text.trim() && round2WithReasoning.toolCalls.length === 0) {
        return {
          status: 'unsupported',
          providerKey: input.providerKey,
          model: input.model,
          reasoningInToolLoop: true,
          checkedAt,
          reason: '模型回传思考内容后仍未返回有效答复'
        }
      }
      return {
        status: 'supported',
        providerKey: input.providerKey,
        model: input.model,
        reasoningInToolLoop: true,
        checkedAt
      }
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    return {
      status: 'unsupported',
      providerKey: input.providerKey,
      model: input.model,
      reasoningInToolLoop: false,
      checkedAt,
      reason: msg
    }
  }
}
