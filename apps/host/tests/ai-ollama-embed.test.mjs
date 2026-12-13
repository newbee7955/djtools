import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEFAULT_OLLAMA_BASE_URL,
  formatEmbeddingQueryForModel,
  validateOllamaBaseUrl
} from '../src/shared/ai-service.ts'
import {
  classifyOllamaGpu,
  createOllamaEmbeddings,
  getOllamaModelDigest,
  getOllamaModelRuntime,
  probeOllama,
  testOllamaEmbedding
} from '../src/main/ai/ollama-embed.ts'
import { AiServiceCore } from '../src/main/ai/ai-service-core.ts'

test('validateOllamaBaseUrl accepts loopback hosts, strips /v1, and rejects non-loopback hosts', () => {
  assert.equal(validateOllamaBaseUrl('http://127.0.0.1:11434/'), 'http://127.0.0.1:11434')
  assert.equal(validateOllamaBaseUrl('http://localhost:11434/v1/'), 'http://localhost:11434')
  assert.equal(validateOllamaBaseUrl('http://[::1]:11434/v1'), 'http://[::1]:11434')

  assert.throws(() => validateOllamaBaseUrl('http://192.168.1.20:11434'), /127\.0\.0\.1|localhost/)
  assert.throws(() => validateOllamaBaseUrl('https://ollama.example.com'), /127\.0\.0\.1|localhost/)
  assert.throws(() => validateOllamaBaseUrl('http://user:pass@127.0.0.1:11434'), /凭据/)
  assert.throws(() => validateOllamaBaseUrl('ftp://127.0.0.1:11434'), /HTTP/)
})

test('probeOllama classifies embedding models via /api/show capabilities and GPU status via /api/ps', async () => {
  const fetchImpl = async (url, init) => {
    const u = String(url)
    if (u === 'http://127.0.0.1:11434/api/tags') {
      return new Response(
        JSON.stringify({
          models: [
            { name: 'qwen2.5:7b', size: 4_700_000_000, digest: 'sha256:chat111', details: { parameter_size: '7.6B' } },
            { name: 'custom-vec:latest', size: 600_000_000, digest: 'sha256:vec222' },
            { name: 'bge-m3:latest', size: 1_200_000_000, digest: 'sha256:bgem333' },
            { name: 'qwen3-embedding:0.6b', size: 640_000_000, digest: 'sha256:qwen3444' }
          ]
        }),
        { status: 200 }
      )
    }
    if (u === 'http://127.0.0.1:11434/api/ps') {
      return new Response(
        JSON.stringify({
          models: [
            { name: 'bge-m3:latest', size: 1_200_000_000, size_vram: 1_200_000_000 },
            { name: 'qwen3-embedding:0.6b', size: 640_000_000, size_vram: 320_000_000 },
            { name: 'custom-vec:latest', size: 600_000_000, size_vram: 0 }
          ]
        }),
        { status: 200 }
      )
    }
    if (u === 'http://127.0.0.1:11434/api/show') {
      const body = JSON.parse(String(init?.body ?? '{}'))
      if (body.name === 'qwen2.5:7b') {
        return new Response(JSON.stringify({ capabilities: ['completion', 'tools'] }), { status: 200 })
      }
      if (body.name === 'custom-vec:latest') {
        return new Response(JSON.stringify({ capabilities: ['embedding'] }), { status: 200 })
      }
      if (body.name === 'bge-m3:latest') {
        return new Response(JSON.stringify({ capabilities: ['embedding'] }), { status: 200 })
      }
      // Older Ollama without capabilities field -> falls back to name heuristic
      return new Response(JSON.stringify({}), { status: 200 })
    }
    return new Response('not found', { status: 404 })
  }

  const probe = await probeOllama('http://127.0.0.1:11434/v1', { fetchImpl })
  assert.equal(probe.online, true)
  assert.equal(probe.baseUrl, 'http://127.0.0.1:11434')
  // Recommended models sorted first, then other embedding models, then chat models
  assert.equal(probe.models[0].name, 'bge-m3:latest')
  assert.equal(probe.models[1].name, 'qwen3-embedding:0.6b')
  assert.equal(probe.models[2].name, 'custom-vec:latest')
  assert.equal(probe.models[2].isEmbedding, true)
  assert.equal(probe.models[3].name, 'qwen2.5:7b')
  assert.equal(probe.models[3].isEmbedding, false)

  assert.equal(probe.running?.['bge-m3:latest']?.accelerator, 'gpu')
  assert.equal(probe.running?.['qwen3-embedding:0.6b']?.accelerator, 'hybrid')
  assert.equal(probe.running?.['custom-vec:latest']?.accelerator, 'cpu')
  assert.equal(classifyOllamaGpu(1000, 950), 'gpu')
  assert.equal(classifyOllamaGpu(1000, 400), 'hybrid')
  assert.equal(classifyOllamaGpu(1000, 0), 'cpu')

  const offline = await probeOllama(DEFAULT_OLLAMA_BASE_URL, {
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED')
    }
  })
  assert.equal(offline.online, false)
  assert.match(offline.error ?? '', /ECONNREFUSED/)

  const nonLoopback = await probeOllama('http://10.0.0.8:11434', {
    fetchImpl: async () => {
      throw new Error('should not be called')
    }
  })
  assert.equal(nonLoopback.online, false)
  assert.match(nonLoopback.error ?? '', /127\.0\.0\.1/)
})

test('getOllamaModelDigest and getOllamaModelRuntime handle empty model name and canonical matching', async () => {
  const fetchImpl = async (url) => {
    const u = String(url)
    if (u.endsWith('/api/tags')) {
      return new Response(
        JSON.stringify({
          models: [{ name: 'bge-m3:latest', digest: 'sha256:abcdef1234567890' }]
        }),
        { status: 200 }
      )
    }
    if (u.endsWith('/api/ps')) {
      return new Response(
        JSON.stringify({
          models: [{ name: 'bge-m3:latest', size: 1000, size_vram: 1000 }]
        }),
        { status: 200 }
      )
    }
    return new Response('not found', { status: 404 })
  }

  const emptyOnline = await getOllamaModelDigest(DEFAULT_OLLAMA_BASE_URL, '', { fetchImpl })
  assert.equal(emptyOnline.online, true)
  assert.equal(emptyOnline.installed, false)

  const runtime = await getOllamaModelRuntime(DEFAULT_OLLAMA_BASE_URL, 'bge-m3', { fetchImpl })
  assert.equal(runtime.online, true)
  assert.equal(runtime.installed, true)
  assert.equal(runtime.canonicalName, 'bge-m3:latest')
  assert.equal(runtime.digest, 'sha256:abcdef1234567890')
  assert.equal(runtime.gpu?.accelerator, 'gpu')
})

test('createOllamaEmbeddings batches by 16, formats query prefix per model, and falls back to /v1/embeddings on 404', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}'))
    calls.push({ url: String(url), body })
    return new Response(
      JSON.stringify({
        model: body.model,
        embeddings: body.input.map((_, idx) => [idx + 1, 2, 3, 4]),
        prompt_eval_count: body.input.length * 5
      }),
      { status: 200 }
    )
  }

  // 40 texts -> 3 batches (16 + 16 + 8)
  const inputs = Array.from({ length: 40 }, (_, i) => `doc-${i}`)
  const docRes = await createOllamaEmbeddings(
    { baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3-embedding:0.6b' },
    inputs,
    { kind: 'documents', fetchImpl }
  )
  assert.equal(calls.length, 3)
  assert.equal(calls[0].url, 'http://127.0.0.1:11434/api/embed')
  assert.equal(calls[0].body.input.length, 16)
  assert.equal(calls[2].body.input.length, 8)
  assert.equal(calls[0].body.truncate, true)
  assert.equal(calls[0].body.keep_alive, '5m')
  assert.equal(calls[0].body.input[0], 'doc-0')
  assert.equal(docRes.vectors.length, 40)
  assert.equal(docRes.usage.promptTokens, 200)

  // Query kind adds Instruct prefix for qwen3-embedding, but NOT for bge-m3
  calls.length = 0
  await createOllamaEmbeddings(
    { baseUrl: DEFAULT_OLLAMA_BASE_URL, model: 'qwen3-embedding:0.6b' },
    ['如何排查 OOM'],
    { kind: 'query', fetchImpl }
  )
  assert.equal(
    calls[0].body.input[0],
    formatEmbeddingQueryForModel('qwen3-embedding:0.6b', '如何排查 OOM')
  )
  assert.match(calls[0].body.input[0], /^Instruct:/)

  calls.length = 0
  await createOllamaEmbeddings(
    { baseUrl: DEFAULT_OLLAMA_BASE_URL, model: 'bge-m3' },
    ['如何排查 OOM'],
    { kind: 'query', fetchImpl }
  )
  assert.equal(calls[0].body.input[0], '如何排查 OOM')

  // 404 fallback to /v1/embeddings
  const fallbackUrls = []
  const legacyFetch = async (url, init) => {
    fallbackUrls.push(String(url))
    if (String(url).endsWith('/api/embed')) {
      return new Response('not found', { status: 404 })
    }
    const body = JSON.parse(String(init?.body ?? '{}'))
    return new Response(
      JSON.stringify({
        model: body.model,
        data: body.input.map((_, idx) => ({ index: idx, embedding: [0.5, 0.5, 0.5] })),
        usage: { prompt_tokens: 7 }
      }),
      { status: 200 }
    )
  }
  const v1Res = await createOllamaEmbeddings(
    { baseUrl: DEFAULT_OLLAMA_BASE_URL, model: 'bge-m3' },
    ['hello'],
    { kind: 'query', fetchImpl: legacyFetch }
  )
  assert.deepEqual(fallbackUrls, [
    'http://127.0.0.1:11434/api/embed',
    'http://127.0.0.1:11434/v1/embeddings'
  ])
  assert.equal(v1Res.vectors[0].length, 3)

  // testOllamaEmbedding reports dims + GPU status
  const testRes = await testOllamaEmbedding(DEFAULT_OLLAMA_BASE_URL, 'bge-m3', {
    fetchImpl: async (url) => {
      if (String(url).endsWith('/api/embed')) {
        return new Response(
          JSON.stringify({ model: 'bge-m3:latest', embeddings: [new Array(1024).fill(0.1)] }),
          { status: 200 }
        )
      }
      return new Response(
        JSON.stringify({ models: [{ name: 'bge-m3:latest', size: 1200, size_vram: 1200 }] }),
        { status: 200 }
      )
    }
  })
  assert.equal(testRes.ok, true)
  assert.equal(testRes.dims, 1024)
  assert.equal(testRes.gpu?.accelerator, 'gpu')
})

test('AiServiceCore integrates ollama embedding mode, probeOllama, testEmbedding, memory info, and backup round-trip', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-ai-ollama-'))
  try {
    const fetchCalls = []
    const core = new AiServiceCore({
      configPath: join(dir, 'ai-config.json'),
      usageLogPath: join(dir, 'ai-usage.jsonl'),
      isEncryptionAvailable: () => true,
      encrypt: (p) => `ENC:${Buffer.from(p, 'utf8').toString('base64')}`,
      decrypt: (c) => Buffer.from(c.slice(4), 'base64').toString('utf8'),
      getTotalMemoryBytes: () => 16 * 1024 * 1024 * 1024,
      fetchImpl: async (url, init) => {
        const u = String(url)
        fetchCalls.push({ u, body: init?.body ? JSON.parse(String(init.body)) : undefined })
        if (u.endsWith('/api/tags')) {
          return new Response(JSON.stringify({ models: [{ name: 'bge-m3:latest', size: 1000, digest: 'sha256:123' }] }), { status: 200 })
        }
        if (u.endsWith('/api/show')) {
          return new Response(JSON.stringify({ capabilities: ['embedding'] }), { status: 200 })
        }
        if (u.endsWith('/api/ps')) {
          return new Response(JSON.stringify({ models: [{ name: 'bge-m3:latest', size: 1000, size_vram: 1000 }] }), { status: 200 })
        }
        if (u.endsWith('/api/embed')) {
          const body = JSON.parse(String(init?.body ?? '{}'))
          return new Response(
            JSON.stringify({
              model: body.model,
              embeddings: body.input.map(() => new Array(1024).fill(0.2)),
              prompt_eval_count: 11
            }),
            { status: 200 }
          )
        }
        return new Response('not found', { status: 404 })
      }
    })
    await core.init()

    const initialStatus = await core.getStatus()
    assert.equal(initialStatus.roles.localEmbeddingModelId, 'bge-base-zh-v1.5')
    assert.equal(initialStatus.systemTotalMemoryBytes, 16 * 1024 * 1024 * 1024)

    // Reject non-loopback Ollama URL on setRoleAssignments
    await assert.rejects(
      () => core.setRoleAssignments({ embeddingMode: 'ollama', ollamaEmbeddingBaseUrl: 'http://192.168.1.2:11434' }),
      /127\.0\.0\.1/
    )

    const updated = await core.setRoleAssignments({
      embeddingMode: 'ollama',
      localEmbeddingModelId: 'qwen3-embedding-0.6b',
      ollamaEmbeddingBaseUrl: 'http://localhost:11434/v1',
      ollamaEmbeddingModel: 'qwen3-embedding:0.6b'
    })
    assert.equal(updated.roles.embeddingMode, 'ollama')
    assert.equal(updated.roles.localEmbeddingModelId, 'qwen3-embedding-0.6b')
    assert.equal(updated.roles.ollamaEmbeddingBaseUrl, 'http://localhost:11434')
    assert.equal(updated.roles.ollamaEmbeddingModel, 'qwen3-embedding:0.6b')

    const embedRes = await core.embed(['查询语句'], { kind: 'query' })
    assert.equal(embedRes.vectors[0].length, 1024)
    const embedCall = fetchCalls.find((c) => c.u.endsWith('/api/embed'))
    assert.match(embedCall.body.input[0], /^Instruct:/)

    const probe = await core.probeOllama()
    assert.equal(probe.online, true)
    assert.equal(probe.models[0].isEmbedding, true)

    const testRes = await core.testEmbedding({ mode: 'ollama', model: 'bge-m3' })
    assert.equal(testRes.ok, true)
    assert.equal(testRes.dims, 1024)

    const statusAfter = await core.getStatus()
    assert.equal(statusAfter.recentUsage.some((u) => u.purpose === 'test-embedding' && u.providerId === 'ollama-local'), true)

    // Backup export + overwrite import preserves new role fields
    const exported = core.exportForBackup()
    const dir2 = mkdtempSync(join(tmpdir(), 'dj-ai-ollama-b-'))
    try {
      const core2 = new AiServiceCore({
        configPath: join(dir2, 'ai-config.json'),
        usageLogPath: join(dir2, 'ai-usage.jsonl'),
        isEncryptionAvailable: () => true,
        encrypt: (p) => `ENC:${Buffer.from(p, 'utf8').toString('base64')}`,
        decrypt: (c) => Buffer.from(c.slice(4), 'base64').toString('utf8')
      })
      await core2.init()
      await core2.importFromBackup(exported, 'overwrite')
      const restored = await core2.getStatus()
      assert.equal(restored.roles.embeddingMode, 'ollama')
      assert.equal(restored.roles.localEmbeddingModelId, 'qwen3-embedding-0.6b')
      assert.equal(restored.roles.ollamaEmbeddingModel, 'qwen3-embedding:0.6b')
    } finally {
      rmSync(dir2, { recursive: true, force: true })
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
