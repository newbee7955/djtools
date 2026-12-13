import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { chatStreamWithTools, AiClientError } from '../src/main/ai/openai-compat.ts'
import { probeToolCalling } from '../src/main/assistant/kernel/capability-probe.ts'

async function withMockSseServer(handler, fn) {
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const rawBody = Buffer.concat(chunks).toString('utf8')
    const body = rawBody ? JSON.parse(rawBody) : null
    await handler(req, res, body)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}/v1`
  try {
    await fn(baseUrl)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

function writeSseChunks(res, payloads) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
  for (const item of payloads) {
    res.write(`data: ${typeof item === 'string' ? item : JSON.stringify(item)}\n\n`)
  }
  res.write('data: [DONE]\n\n')
  res.end()
}

test('chatStreamWithTools aggregates indexed tool_calls, <think> tags, and usage', async () => {
  let receivedHeaders = null
  let receivedBody = null
  await withMockSseServer(
    (req, res, body) => {
      receivedHeaders = req.headers
      receivedBody = body
      writeSseChunks(res, [
        { model: 'qwen-test', choices: [{ delta: { content: '<think>先检查时间' } }] },
        { choices: [{ delta: { content: '</think>好的，我来查一下。' } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'get_', arguments: '{"tz":' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'time', arguments: '"Asia/Shanghai"}' } }] } }] },
        { choices: [{ finish_reason: 'tool_calls', delta: {} }], usage: { prompt_tokens: 20, completion_tokens: 15, total_tokens: 35 } }
      ])
    },
    async (baseUrl) => {
      const events = []
      const result = await chatStreamWithTools(
        {
          baseUrl,
          apiKey: 'sk-123456',
          model: 'qwen-test',
          timeoutMs: 10000,
          presetId: 'opencode-go',
          sessionId: 'sess-opencode'
        },
        {
          messages: [{ role: 'user', content: '现在几点' }],
          tools: [
            {
              type: 'function',
              function: { name: 'get_time', description: 'get time', parameters: { type: 'object', properties: {} } }
            }
          ]
        },
        (ev) => events.push(ev)
      )

      assert.equal(receivedHeaders['x-opencode-session'], 'sess-opencode')
      assert.equal(receivedBody.tools.length, 1)
      assert.equal(result.reasoning, '先检查时间')
      assert.equal(result.content, '好的，我来查一下。')
      assert.equal(result.finishReason, 'tool_calls')
      assert.deepEqual(result.toolCalls, [
        { id: 'call_1', name: 'get_time', argumentsJson: '{"tz":"Asia/Shanghai"}' }
      ])
      assert.deepEqual(result.usage, { promptTokens: 20, completionTokens: 15, totalTokens: 35 })
      assert.ok(events.some((e) => e.type === 'reasoning-delta'))
      assert.ok(events.some((e) => e.type === 'text-delta'))
      assert.ok(events.some((e) => e.type === 'tool-call'))
    }
  )
})

test('chatStreamWithTools handles missing index by switching slots on new id and retries 5xx before emission', async () => {
  let attempt = 0
  await withMockSseServer(
    (_req, res) => {
      attempt += 1
      if (attempt === 1) {
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'busy' } }))
        return
      }
      writeSseChunks(res, [
        { choices: [{ delta: { tool_calls: [{ id: 'c_a', function: { name: 'tool_a', arguments: '{"a":' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ function: { arguments: '1}' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ id: 'c_b', function: { name: 'tool_b', arguments: '{"b":2}' } }] } }] },
        { choices: [{ finish_reason: 'tool_calls', delta: {} }] }
      ])
    },
    async (baseUrl) => {
      const result = await chatStreamWithTools(
        { baseUrl, apiKey: 'sk-retry', model: 'm1', timeoutMs: 5000 },
        { messages: [{ role: 'user', content: 'run' }] },
        () => {},
        { retryDelaysMs: [0, 0] }
      )
      assert.equal(attempt, 2)
      assert.deepEqual(result.toolCalls, [
        { id: 'c_a', name: 'tool_a', argumentsJson: '{"a":1}' },
        { id: 'c_b', name: 'tool_b', argumentsJson: '{"b":2}' }
      ])
    }
  )
})

test('chatStreamWithTools does not retry 400 bad_request errors', async () => {
  let attempt = 0
  await withMockSseServer(
    (_req, res) => {
      attempt += 1
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'invalid tools' } }))
    },
    async (baseUrl) => {
      await assert.rejects(
        () =>
          chatStreamWithTools(
            { baseUrl, apiKey: 'sk-bad', model: 'm1', timeoutMs: 5000 },
            { messages: [{ role: 'user', content: 'hi' }] },
            () => {},
            { retryDelaysMs: [0, 0] }
          ),
        (err) => err instanceof AiClientError && err.kind === 'bad_request'
      )
      assert.equal(attempt, 1)
    }
  )
})

test('probeToolCalling detects supported model and falls back to reasoningInToolLoop=true when needed', async () => {
  let step = 0
  const driver = {
    async *stream(req) {
      step += 1
      if (step === 1) {
        yield { type: 'reasoning-delta', text: 'thinking' }
        yield { type: 'tool-call', call: { id: 'tc1', name: 'get_time', argumentsJson: '{}' } }
        yield { type: 'finish', finishReason: 'tool_calls' }
        return
      }
      if (step === 2) {
        assert.equal(req.reasoningInToolLoop, false)
        throw new AiClientError('bad_request', 'missing reasoning_content', { retryable: false })
      }
      assert.equal(req.reasoningInToolLoop, true)
      yield { type: 'text-delta', text: '现在是 2026-12-13' }
      yield { type: 'finish', finishReason: 'stop' }
    }
  }

  const probe = await probeToolCalling({
    driver,
    providerKey: 'p1',
    model: 'deepseek-reasoner',
    nowIso: () => '2026-12-13T08:00:00.000Z'
  })
  assert.equal(probe.status, 'supported')
  assert.equal(probe.reasoningInToolLoop, true)
  assert.equal(step, 3)
})

test('probeToolCalling marks unsupported when model ignores tool_calls', async () => {
  const driver = {
    async *stream() {
      yield { type: 'text-delta', text: '我不知道时间' }
      yield { type: 'finish', finishReason: 'stop' }
    }
  }
  const probe = await probeToolCalling({
    driver,
    providerKey: 'p2',
    model: 'tiny-local'
  })
  assert.equal(probe.status, 'unsupported')
})
