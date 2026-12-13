import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { AgentClient } from '../src/main/kb/agents/client.ts'
import {
  KB_AGENT_SUMMARIZE_TIMEOUT_MS,
  mapAgentSummarizeError,
  summarizeAgentSessionPrompt
} from '../src/main/kb/agents/summarize.ts'

const workerPath = fileURLToPath(new URL('../src/main/kb/agents/agent-worker.ts', import.meta.url))

test('streaming progress counts output without exposing reasoning or model text', async () => {
  const counts = []
  await summarizeAgentSessionPrompt({
    chatStream: async (_, __, delta, options) => {
      options.onReasoning('hidden thinking')
      delta('hello')
      delta('world')
      return {content:'helloworld'}
    }
  }, 'fixture', undefined, count => counts.push(count))
  assert.deepEqual(counts,[5,10])
})

test('summarizeAgentSessionPrompt prefers streaming with at least 300s timeout', async () => {
  const calls = []
  const out = await summarizeAgentSessionPrompt(
    {
      resolveChatProvider: () => ({ timeoutMs: 60_000 }),
      chatStream: async (purpose, request, _onDelta, options) => {
        calls.push({ kind: 'stream', purpose, request, options })
        return {
          content: '{"claims":[]}',
          model: 'deepseek-v4.1-flash',
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 }
        }
      },
      chat: async () => {
        throw new Error('should not fall back when chatStream returns content')
      }
    },
    '请提炼以下内容'
  )

  assert.equal(out, '{"claims":[]}')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].kind, 'stream')
  assert.equal(calls[0].purpose, 'classify')
  assert.equal(calls[0].request.responseFormat, 'json_object')
  assert.equal(calls[0].request.temperature, 0)
  assert.equal(calls[0].options.timeoutMsOverride, KB_AGENT_SUMMARIZE_TIMEOUT_MS)
  assert.equal(typeof calls[0].options.onReasoning, 'function')
})

test('summarizeAgentSessionPrompt preserves larger provider timeout when > 300s', async () => {
  let seenTimeout
  await summarizeAgentSessionPrompt(
    {
      resolveChatProvider: () => ({ timeoutMs: 420_000 }),
      chatStream: async (_p, _r, _d, options) => {
        seenTimeout = options?.timeoutMsOverride
        return { content: '{"claims":[]}', model: 'm', usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } }
      },
      chat: async () => {
        throw new Error('unexpected fallback')
      }
    },
    'prompt'
  )
  assert.equal(seenTimeout, 420_000)
})

test('summarizeAgentSessionPrompt falls back to non-streaming chat on bad_request or empty content, but rethrows timeout', async () => {
  let chatCalls = 0
  const fallbackRes = await summarizeAgentSessionPrompt(
    {
      resolveChatProvider: () => ({ timeoutMs: 60_000 }),
      chatStream: async () => {
        throw Object.assign(new Error('stream not supported'), { kind: 'bad_request' })
      },
      chat: async (purpose, _request, options) => {
        chatCalls += 1
        assert.equal(purpose, 'classify')
        assert.equal(options?.timeoutMsOverride, 300_000)
        return { content: '{"claims":[{"ok":true}]}', model: 'm', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } }
      }
    },
    'prompt'
  )
  assert.equal(fallbackRes, '{"claims":[{"ok":true}]}')
  assert.equal(chatCalls, 1)

  const emptyFallbackRes = await summarizeAgentSessionPrompt(
    {
      resolveChatProvider: () => ({ timeoutMs: 60_000 }),
      chatStream: async () => ({ content: '   ', model: 'm', usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } }),
      chat: async () => ({ content: '{"reviews":[]}', model: 'm', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } })
    },
    'prompt'
  )
  assert.equal(emptyFallbackRes, '{"reviews":[]}')

  let timeoutFallbackCalled = false
  await assert.rejects(
    () =>
      summarizeAgentSessionPrompt(
        {
          resolveChatProvider: () => ({ timeoutMs: 60_000 }),
          chatStream: async () => {
            throw Object.assign(new Error('timed out'), { kind: 'timeout' })
          },
          chat: async () => {
            timeoutFallbackCalled = true
            return { content: '{}', model: 'm', usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } }
          }
        },
        'prompt'
      ),
    /timed out/
  )
  assert.equal(timeoutFallbackCalled, false)
})

test('mapAgentSummarizeError produces safe messages and surfaces timeout reason from real worker', async (t) => {
  for (const kind of ['timeout', 'rate_limit', 'auth', 'network']) {
    const msg = mapAgentSummarizeError({ kind })
    assert.ok(msg && /^会话摘要模型/.test(msg), `unexpected message for ${kind}: ${msg}`)
    assert.equal(/[\\/:]/.test(msg), false, `message must stay free of paths/urls: ${msg}`)
  }
  assert.equal(mapAgentSummarizeError({ kind: 'unknown' }), undefined)

  const root = await mkdtemp(join(tmpdir(), 'dj-agent-timeout-'))
  const file = join(root, 'conversations.json')
  await writeFile(
    file,
    JSON.stringify([
      {
        id: 't1',
        title: 'Timeout Chat',
        update_time: 1740000000,
        current_node: 'a',
        mapping: {
          u: { id: 'u', parent: null, message: { id: 'u', author: { role: 'user' }, create_time: 1740000000, content: { content_type: 'text', parts: ['把超时改为五分钟。'] }, status: 'finished_successfully' } },
          a: { id: 'a', parent: 'u', message: { id: 'a', author: { role: 'assistant' }, create_time: 1740000001, content: { content_type: 'text', parts: ['收到。'] }, status: 'finished_successfully' } }
        }
      }
    ])
  )

  const client = new AgentClient({
    rootDir: root,
    storageDir: join(root, 'data'),
    workerPath,
    progress: () => {},
    changed: () => {},
    model: () => 'Mock Model',
    modelIdentity: () => 'mock-id',
    authorizeModel: async () => true,
    summarize: async () => {
      throw Object.assign(new Error('请求超时（60s）'), { kind: 'timeout' })
    }
  })
  t.after(async () => {
    await client.close()
    await rm(root, { recursive: true, force: true })
  })

  const scan = await client.request('root', 'chatgpt', file)
  const result = await client.request(
    'parse',
    scan.tasks.map((task) => ({ key: task.key, revision: task.revision })),
    'ai',
    scan.modelToken
  )

  assert.equal(result.tasks[0].state, 'failed')
  assert.match(result.tasks[0].reason ?? '', /响应超时/)
  assert.ok(result.warnings.some((w) => /响应超时/.test(w)))
})
