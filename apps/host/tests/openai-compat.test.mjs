import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import {
  chatComplete,
  chatStream,
  createEmbeddings,
  testChatConnection,
  testVisionConnection,
  AiClientError
} from '../src/main/ai/openai-compat.ts'

async function withMockServer(handler, fn) {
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

test('chatComplete sends JSON mode, Authorization header, and parses usage', async () => {
  let received = null
  await withMockServer(
    (req, res, body) => {
      received = { url: req.url, auth: req.headers.authorization, body }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          model: 'deepseek-flash',
          choices: [{ message: { role: 'assistant', content: '{"ok":true}' } }],
          usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 }
        })
      )
    },
    async (baseUrl) => {
      const result = await chatComplete(
        { baseUrl, apiKey: 'sk-test-key', model: 'deepseek-flash', timeoutMs: 10000 },
        {
          messages: [{ role: 'user', content: 'hello' }],
          responseFormat: 'json_object',
          temperature: 0.2
        }
      )
      assert.equal(received.url, '/v1/chat/completions')
      assert.equal(received.auth, 'Bearer sk-test-key')
      assert.deepEqual(received.body.response_format, { type: 'json_object' })
      assert.equal(result.content, '{"ok":true}')
      assert.deepEqual(result.usage, { promptTokens: 12, completionTokens: 5, totalTokens: 17 })
    }
  )
})

test('chatComplete enforces image_url only inside user messages and defaults detail to original', async () => {
  await assert.rejects(
    chatComplete(
      { baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'sk-x', model: 'deepseek-flash', timeoutMs: 5000 },
      {
        messages: [
          {
            role: 'system',
            content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }]
          }
        ]
      }
    ),
    (err) => err instanceof AiClientError && err.kind === 'bad_request' && err.retryable === false
  )

  let sentBody = null
  await withMockServer(
    (_req, res, body) => {
      sentBody = body
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          model: 'deepseek-flash',
          choices: [{ message: { role: 'assistant', content: 'red' } }],
          usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 }
        })
      )
    },
    async (baseUrl) => {
      await chatComplete(
        { baseUrl, apiKey: 'sk-x', model: 'deepseek-flash', timeoutMs: 5000 },
        {
          messages: [
            {
              role: 'user',
              content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }]
            }
          ]
        }
      )
      assert.equal(sentBody.messages[0].content[0].image_url.detail, 'original')
    }
  )
})

test('chatStream parses split SSE frames and collects final usage', async () => {
  await withMockServer(
    (_req, res, body) => {
      assert.equal(body.stream, true)
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write('data: {"choices":[{"delta":{"content":"你"}}]}\n\n')
      setTimeout(() => {
        res.write('data: {"choices":[{"delta":{"con')
        setTimeout(() => {
          res.write('tent":"好"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":8,"completion_tokens":2,"total_tokens":10}}\n\ndata: [DONE]\n\n')
          res.end()
        }, 10)
      }, 10)
    },
    async (baseUrl) => {
      const deltas = []
      const result = await chatStream(
        { baseUrl, apiKey: 'sk-stream', model: 'deepseek-flash', timeoutMs: 10000 },
        { messages: [{ role: 'user', content: 'hi' }] },
        (delta) => deltas.push(delta)
      )
      assert.deepEqual(deltas, ['你', '好'])
      assert.equal(result.content, '你好')
      assert.equal(result.usage.totalTokens, 10)
    }
  )
})

test('createEmbeddings returns ordered Float32Array vectors', async () => {
  await withMockServer(
    (_req, res, body) => {
      assert.deepEqual(body.input, ['a', 'b'])
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          data: [
            { index: 1, embedding: [0.3, 0.4] },
            { index: 0, embedding: [0.1, 0.2] }
          ],
          usage: { prompt_tokens: 4, total_tokens: 4 }
        })
      )
    },
    async (baseUrl) => {
      const res = await createEmbeddings(
        { baseUrl, apiKey: 'sk-emb', model: 'text-embedding-3-small', timeoutMs: 10000 },
        ['a', 'b']
      )
      assert.equal(res.vectors.length, 2)
      assert.ok(Math.abs(res.vectors[0][0] - 0.1) < 1e-6)
      assert.ok(Math.abs(res.vectors[1][1] - 0.4) < 1e-6)
      assert.equal(res.usage.promptTokens, 4)
    }
  )
})

test('HTTP errors map to typed AiClientError without leaking API key', async () => {
  await withMockServer(
    (req, res) => {
      const code = req.url.includes('429') ? 429 : 401
      res.writeHead(code, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'bad auth sk-secret-do-not-leak' } }))
    },
    async (baseUrl) => {
      await assert.rejects(
        chatComplete(
          { baseUrl, apiKey: 'sk-secret-do-not-leak', model: 'deepseek-flash', timeoutMs: 5000 },
          { messages: [{ role: 'user', content: 'hi' }] }
        ),
        (err) => {
          assert.ok(err instanceof AiClientError)
          assert.equal(err.kind, 'auth')
          assert.equal(err.retryable, false)
          assert.equal(err.message.includes('sk-secret-do-not-leak'), false)
          return true
        }
      )

      await assert.rejects(
        chatComplete(
          { baseUrl: `${baseUrl}/429`, apiKey: 'sk-secret', model: 'deepseek-flash', timeoutMs: 5000 },
          { messages: [{ role: 'user', content: 'hi' }] }
        ),
        (err) => err instanceof AiClientError && err.kind === 'rate_limit' && err.retryable === true
      )
    }
  )
})

test('testChatConnection and testVisionConnection verify text and image_url requests', async () => {
  const seen = []
  await withMockServer(
    (_req, res, body) => {
      seen.push(body)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          model: body.model,
          choices: [{ message: { role: 'assistant', content: 'OK' } }],
          usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 }
        })
      )
    },
    async (baseUrl) => {
      const cfg = { baseUrl, apiKey: 'sk-test', model: 'deepseek-flash', timeoutMs: 10000 }
      const chatRes = await testChatConnection(cfg)
      assert.equal(chatRes.ok, true)
      assert.equal(chatRes.replyPreview, 'OK')

      const visionRes = await testVisionConnection(cfg)
      assert.equal(visionRes.ok, true)
      const imagePart = seen[1].messages[0].content.find((p) => p.type === 'image_url')
      assert.ok(imagePart)
      assert.match(imagePart.image_url.url, /^data:image\/png;base64,/)
      assert.equal(imagePart.image_url.detail, 'original')
    }
  )
})

test('chatComplete supports custom fetchImpl, timeout mapping, and non-HTTPS rejection', async () => {
  await assert.rejects(
    chatComplete(
      { baseUrl: 'https://example.com/v1', apiKey: 'sk-custom', model: 'deepseek-flash', timeoutMs: 25 },
      { messages: [{ role: 'user', content: 'hi' }] },
      {
        fetchImpl: (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => reject(init.signal.reason || new Error('aborted')))
          })
      }
    ),
    (err) => err instanceof AiClientError && err.kind === 'timeout' && err.retryable === true
  )

  await assert.rejects(
    chatComplete(
      { baseUrl: 'http://remote.example.com/v1', apiKey: 'sk-remote', model: 'deepseek-flash', timeoutMs: 5000 },
      { messages: [{ role: 'user', content: 'hi' }] }
    ),
    /HTTPS/
  )

  const failRes = await testChatConnection(
    { baseUrl: 'https://example.com/v1', apiKey: 'sk-hidden-key', model: 'deepseek-flash', timeoutMs: 5000 },
    {
      fetchImpl: async () =>
        new Response(JSON.stringify({ error: { message: 'denied sk-hidden-key' } }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' }
        })
    }
  )
  assert.equal(failRes.ok, false)
  assert.equal(failRes.errorKind, 'auth')
  assert.equal(failRes.error.includes('sk-hidden-key'), false)
})

test('image_url rejects non-data and malformed URLs with bad_request', async () => {
  const invalidUrls = [
    'https://example.com/pic.png',
    'file:///C:/temp/pic.png',
    'data:image/png;base64,',
    'data:text/plain;base64,AA==',
    'not-a-url'
  ]
  for (const badUrl of invalidUrls) {
    await assert.rejects(
      chatComplete(
        { baseUrl: 'https://example.com/v1', apiKey: 'sk-x', model: 'deepseek-flash', timeoutMs: 5000 },
        {
          messages: [
            {
              role: 'user',
              content: [{ type: 'image_url', image_url: { url: badUrl } }]
            }
          ]
        }
      ),
      (err) => err instanceof AiClientError && err.kind === 'bad_request' && err.retryable === false
    )
  }

  await assert.rejects(
    chatComplete(
      { baseUrl: 'https://example.com/v1', apiKey: 'sk-x', model: 'deepseek-flash', timeoutMs: 5000 },
      {
        messages: [
          {
            role: 'user',
            content: [{ type: 'image_url', image_url: null }]
          }
        ]
      }
    ),
    (err) => err instanceof AiClientError && err.kind === 'bad_request' && err.retryable === false
  )
})

test('chatStream handles mid-stream abort, cancels reader, and parses trailing SSE frame without newline', async () => {
  const abortController = new AbortController()
  let canceled = false
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'))
    },
    cancel() {
      canceled = true
    }
  })

  const deltas = []
  await assert.rejects(
    chatStream(
      { baseUrl: 'https://example.com/v1', apiKey: 'sk-stream', model: 'deepseek-flash', timeoutMs: 5000 },
      { messages: [{ role: 'user', content: 'hello' }] },
      (d) => {
        deltas.push(d)
        abortController.abort(new Error('user-cancel'))
      },
      {
        signal: abortController.signal,
        fetchImpl: async () => new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      }
    ),
    (err) => err instanceof AiClientError && err.kind === 'network' && err.retryable === false && err.message === '请求已取消'
  )
  assert.deepEqual(deltas, ['hi'])
  assert.equal(canceled, true)

  const trailingDeltas = []
  const trailingRes = await chatStream(
    { baseUrl: 'https://example.com/v1', apiKey: 'sk-stream', model: 'deepseek-flash', timeoutMs: 5000 },
    { messages: [{ role: 'user', content: 'hello' }] },
    (d) => trailingDeltas.push(d),
    {
      fetchImpl: async () =>
        new Response('data: {"choices":[{"delta":{"content":"tail"}}],"usage":{"prompt_tokens":3,"completion_tokens":1,"total_tokens":4}}', {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' }
        })
    }
  )
  assert.deepEqual(trailingDeltas, ['tail'])
  assert.equal(trailingRes.content, 'tail')
  assert.equal(trailingRes.usage.totalTokens, 4)
})

test('chatComplete maps body-read timeout to timeout and invalid JSON to invalid_response', async () => {
  let bodyCanceled = false
  const hangingBody = new ReadableStream({
    cancel() {
      bodyCanceled = true
    }
  })
  await assert.rejects(
    chatComplete(
      { baseUrl: 'https://example.com/v1', apiKey: 'sk-timeout', model: 'deepseek-flash', timeoutMs: 25 },
      { messages: [{ role: 'user', content: 'hi' }] },
      {
        fetchImpl: async () => new Response(hangingBody, { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
    ),
    (err) => err instanceof AiClientError && err.kind === 'timeout' && err.retryable === true
  )
  assert.equal(bodyCanceled, true)

  await assert.rejects(
    chatComplete(
      { baseUrl: 'https://example.com/v1', apiKey: 'sk-badjson', model: 'deepseek-flash', timeoutMs: 5000 },
      { messages: [{ role: 'user', content: 'hi' }] },
      {
        fetchImpl: async () => new Response('{not-json', { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
    ),
    (err) => err instanceof AiClientError && err.kind === 'invalid_response' && err.retryable === false
  )
})

test('mapHttpError scrubs API key straddling char 300 before slicing', async () => {
  const apiKey = 'sk-straddle-300-secret'
  const straddlingMsg = `${'x'.repeat(295)}${apiKey}-tail`
  await withMockServer(
    (_req, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: straddlingMsg } }))
    },
    async (baseUrl) => {
      await assert.rejects(
        chatComplete(
          { baseUrl, apiKey, model: 'deepseek-flash', timeoutMs: 5000 },
          { messages: [{ role: 'user', content: 'hi' }] }
        ),
        (err) => {
          assert.ok(err instanceof AiClientError)
          assert.equal(err.kind, 'auth')
          assert.equal(err.message.includes('sk-str'), false)
          assert.equal(err.message.includes(apiKey), false)
          return true
        }
      )
    }
  )
})

test('chatStream stops mid-chunk on abort when ReadableStream errors on signal without unhandled rejections', async () => {
  const abortController = new AbortController()
  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)

  try {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            'data: {"choices":[{"delta":{"content":"first"}}]}\n\ndata: {"choices":[{"delta":{"content":"second"}}]}\n\n'
          )
        )
        abortController.signal.addEventListener(
          'abort',
          () => {
            controller.error(new Error('stream aborted by signal'))
          },
          { once: true }
        )
      }
    })

    const deltas = []
    await assert.rejects(
      chatStream(
        { baseUrl: 'https://example.com/v1', apiKey: 'sk-stream', model: 'deepseek-flash', timeoutMs: 5000 },
        { messages: [{ role: 'user', content: 'hello' }] },
        (d) => {
          deltas.push(d)
          abortController.abort(new Error('abort-on-first-line'))
        },
        {
          signal: abortController.signal,
          fetchImpl: async () => new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
        }
      ),
      (err) => err instanceof AiClientError && err.kind === 'network' && err.retryable === false && err.message === '请求已取消'
    )

    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.deepEqual(deltas, ['first'])
    assert.equal(unhandled.length, 0)
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

test('mapHttpError falls back to raw JSON body when error.message and message are absent', async () => {
  await assert.rejects(
    chatComplete(
      { baseUrl: 'https://example.com/v1', apiKey: 'sk-fallback-secret', model: 'deepseek-flash', timeoutMs: 5000 },
      { messages: [{ role: 'user', content: 'hi' }] },
      {
        fetchImpl: async () =>
          new Response(JSON.stringify({ detail: 'bad model sk-fallback-secret' }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' }
          })
      }
    ),
    (err) => {
      assert.ok(err instanceof AiClientError)
      assert.equal(err.kind, 'bad_request')
      assert.equal(err.retryable, false)
      assert.equal(err.message.includes('bad model'), true)
      assert.equal(err.message.includes('sk-fallback-secret'), false)
      return true
    }
  )
})

test('chatStream throws AiClientError on in-stream SSE error payload and scrubs API key', async () => {
  await assert.rejects(
    chatStream(
      { baseUrl: 'https://example.com/v1', apiKey: 'sk-sse-secret', model: 'deepseek-flash', timeoutMs: 5000 },
      { messages: [{ role: 'user', content: 'hi' }] },
      () => {},
      {
        fetchImpl: async () =>
          new Response('data: {"error":{"message":"overloaded sk-sse-secret"}}\n\n', {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' }
          })
      }
    ),
    (err) => {
      assert.ok(err instanceof AiClientError)
      assert.equal(err.kind, 'server')
      assert.equal(err.retryable, true)
      assert.equal(err.message.includes('overloaded'), true)
      assert.equal(err.message.includes('sk-sse-secret'), false)
      return true
    }
  )

  await assert.rejects(
    chatStream(
      { baseUrl: 'https://example.com/v1', apiKey: 'sk-sse-secret', model: 'deepseek-flash', timeoutMs: 5000 },
      { messages: [{ role: 'user', content: 'hi' }] },
      () => {},
      {
        fetchImpl: async () =>
          new Response('data: {"error":{"message":"bad prompt","type":"invalid_request_error","code":400}}\n\n', {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' }
          })
      }
    ),
    (err) => err instanceof AiClientError && err.kind === 'bad_request' && err.retryable === false
  )
})

test('chatStream extracts reasoning_content and reasoning without duplicating fields', async () => {
  const sse = [
    'data: {"choices":[{"delta":{"reasoning_content":"先分析转写"}}]}\n\n',
    'data: {"choices":[{"delta":{"reasoning":"；再看画面"}}]}\n\n',
    'data: {"choices":[{"delta":{"reasoning_content":"主字段","reasoning":"重复字段"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"报告正文"}}]}\n\n',
    'data: [DONE]\n\n'
  ].join('')

  const reasoningDeltas = []
  const contentDeltas = []
  const res = await chatStream(
    { baseUrl: 'https://example.com/v1', apiKey: 'sk-stream', model: 'deepseek-reasoner', timeoutMs: 5000 },
    { messages: [{ role: 'user', content: 'analyze' }] },
    (d) => contentDeltas.push(d),
    {
      onReasoning: (r) => reasoningDeltas.push(r),
      fetchImpl: async () =>
        new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    }
  )

  assert.deepEqual(reasoningDeltas, ['先分析转写', '；再看画面', '主字段'])
  assert.deepEqual(contentDeltas, ['报告正文'])
  assert.equal(res.reasoning, '先分析转写；再看画面主字段')
  assert.equal(res.content, '报告正文')
})

test('chatStream splits leading <think>...</think> across chunks when onReasoning is provided', async () => {
  const chunks = [
    'data: {"choices":[{"delta":{"content":"  <thi"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"nk>第一步思考"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"；第二步</th"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"ink>\\n\\n最终结论"}}]}\n\n',
    'data: [DONE]\n\n'
  ]
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      for (const line of chunks) controller.enqueue(encoder.encode(line))
      controller.close()
    }
  })

  const reasoningDeltas = []
  const contentDeltas = []
  const res = await chatStream(
    { baseUrl: 'https://example.com/v1', apiKey: 'sk-stream', model: 'qwen3', timeoutMs: 5000 },
    { messages: [{ role: 'user', content: 'analyze' }] },
    (d) => contentDeltas.push(d),
    {
      onReasoning: (r) => reasoningDeltas.push(r),
      fetchImpl: async () => new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
    }
  )

  assert.equal(reasoningDeltas.join(''), '第一步思考；第二步')
  assert.equal(contentDeltas.join(''), '\n最终结论')
  assert.equal(res.reasoning, '第一步思考；第二步')
  assert.equal(res.content, '\n最终结论')

  // Unclosed <think> flushes to onReasoning; normal content passes straight through; omitted onReasoning leaves <think> untouched
  const normalContent = []
  const normalRes = await chatStream(
    { baseUrl: 'https://example.com/v1', apiKey: 'sk-stream', model: 'gpt-4o', timeoutMs: 5000 },
    { messages: [{ role: 'user', content: 'hi' }] },
    (d) => normalContent.push(d),
    {
      onReasoning: () => {},
      fetchImpl: async () =>
        new Response('data: {"choices":[{"delta":{"content":"普通正文"}}]}\n\ndata: [DONE]\n\n', {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' }
        })
    }
  )
  assert.equal(normalRes.content, '普通正文')
  assert.equal(normalRes.reasoning, undefined)

  const unclosedReasoning = []
  const unclosedContent = []
  const unclosedRes = await chatStream(
    { baseUrl: 'https://example.com/v1', apiKey: 'sk-stream', model: 'qwen3', timeoutMs: 5000 },
    { messages: [{ role: 'user', content: 'hi' }] },
    (d) => unclosedContent.push(d),
    {
      onReasoning: (r) => unclosedReasoning.push(r),
      fetchImpl: async () =>
        new Response('data: {"choices":[{"delta":{"content":"<think>未闭合思考"}}]}\n\ndata: [DONE]\n\n', {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' }
        })
    }
  )
  assert.equal(unclosedReasoning.join(''), '未闭合思考')
  assert.equal(unclosedContent.length, 0)
  assert.equal(unclosedRes.content, '')
  assert.equal(unclosedRes.reasoning, '未闭合思考')

  const rawRes = await chatStream(
    { baseUrl: 'https://example.com/v1', apiKey: 'sk-stream', model: 'qwen3', timeoutMs: 5000 },
    { messages: [{ role: 'user', content: 'hi' }] },
    () => {},
    {
      fetchImpl: async () =>
        new Response('data: {"choices":[{"delta":{"content":"<think>保持原样</think>答案"}}]}\n\ndata: [DONE]\n\n', {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' }
        })
    }
  )
  assert.equal(rawRes.content, '<think>保持原样</think>答案')
})
