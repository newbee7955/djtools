import type { AiServiceCore } from '../../ai/ai-service-core.ts'
import type { AiToolChatMessage, AiToolDefinition, AiToolStreamEvent } from '../../ai/openai-compat.ts'
import type { KernelMessage } from '../../../shared/assistant.ts'
import type { ModelDriver, ModelEvent, ModelStreamRequest } from './types.ts'

function toOpenAiMessages(messages: KernelMessage[], reasoningInToolLoop: boolean): AiToolChatMessage[] {
  return messages.map((msg): AiToolChatMessage => {
    if (msg.role === 'system' || msg.role === 'user') {
      return { role: msg.role, content: msg.content }
    }
    if (msg.role === 'tool') {
      return {
        role: 'tool',
        tool_call_id: msg.toolCallId ?? '',
        content: msg.content
      }
    }
    const base: Extract<AiToolChatMessage, { role: 'assistant' }> = {
      role: 'assistant',
      content: msg.content ? msg.content : msg.toolCalls && msg.toolCalls.length > 0 ? null : ''
    }
    if (msg.toolCalls && msg.toolCalls.length > 0) {
      base.tool_calls = msg.toolCalls.map((call) => ({
        id: call.id,
        type: 'function',
        function: {
          name: call.name,
          arguments: call.argumentsJson
        }
      }))
      if (reasoningInToolLoop && msg.reasoning) {
        base.reasoning_content = msg.reasoning
      }
    }
    return base
  })
}

export class OpenAiCompatDriver implements ModelDriver {
  private readonly aiCore: AiServiceCore
  private readonly providerId?: string
  private readonly timeoutMsOverride?: number
  private readonly retryDelaysMs?: number[]

  constructor(
    aiCore: AiServiceCore,
    options?: {
      providerId?: string
      timeoutMsOverride?: number
      retryDelaysMs?: number[]
    }
  ) {
    this.aiCore = aiCore
    this.providerId = options?.providerId
    this.timeoutMsOverride = options?.timeoutMsOverride
    this.retryDelaysMs = options?.retryDelaysMs
  }

  public async *stream(request: ModelStreamRequest): AsyncIterable<ModelEvent> {
    const queue: ModelEvent[] = []
    let notify: (() => void) | null = null
    let done = false
    let streamError: unknown = null

    const push = (ev: AiToolStreamEvent) => {
      queue.push(ev)
      if (notify) {
        const wake = notify
        notify = null
        wake()
      }
    }

    const tools: AiToolDefinition[] | undefined =
      request.tools && request.tools.length > 0
        ? request.tools.map((t) => ({
            type: 'function',
            function: {
              name: t.name,
              description: t.description,
              parameters: t.parameters
            }
          }))
        : undefined

    const task = this.aiCore
      .chatStreamWithTools(
        'assistant',
        {
          messages: toOpenAiMessages(request.messages, request.reasoningInToolLoop === true),
          tools,
          toolChoice: tools ? (request.toolChoice ?? 'auto') : undefined,
          temperature: request.temperature,
          maxTokens: request.maxTokens
        },
        push,
        {
          providerId: this.providerId,
          signal: request.signal,
          timeoutMsOverride: this.timeoutMsOverride,
          retryDelaysMs: this.retryDelaysMs
        }
      )
      .catch((err) => {
        streamError = err
      })
      .finally(() => {
        done = true
        if (notify) {
          const wake = notify
          notify = null
          wake()
        }
      })

    try {
      while (true) {
        while (queue.length > 0) {
          yield queue.shift()!
        }
        if (streamError) {
          throw streamError
        }
        if (done) {
          break
        }
        await new Promise<void>((resolve) => {
          notify = resolve
        })
      }
    } finally {
      await task.catch(() => {})
    }
  }
}
