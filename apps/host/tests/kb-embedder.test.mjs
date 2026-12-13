import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { access, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { ZipArchive } from 'archiver'

import {
  BGE_DIMS,
  BGE_MODEL_FILES,
  BGE_MODEL_ID,
  BGE_QUERY_PREFIX,
  EmbeddingModelManager,
  LOCAL_EMBEDDING_MODELS,
  getLocalEmbeddingModelSpec
} from '../src/main/kb/embedding-models.ts'
import { LocalBgeEmbedder, LocalOnnxEmbedder } from '../src/main/kb/worker/embedder.ts'

function sha256Hex(content) {
  return createHash('sha256').update(content).digest('hex')
}

function makeTestAssets(payloadMap, withSha = true) {
  return BGE_MODEL_FILES.map((relPath) => {
    const content = payloadMap[relPath]
    const buf = Buffer.from(content)
    return {
      relPath,
      expectedBytes: buf.byteLength,
      ...(withSha ? { sha256: sha256Hex(buf) } : {})
    }
  })
}

const SAMPLE_PAYLOADS = {
  'onnx/model_quantized.onnx': 'fake-onnx-model-weights-data',
  'tokenizer.json': '{"version":"1.0","model":{}}',
  'tokenizer_config.json': '{"do_lower_case":true}',
  'config.json': '{"hidden_size":768,"model_type":"bert"}'
}

async function createTempDir(t) {
  const root = await mkdtemp(join(tmpdir(), 'dj-kb-embedder-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

async function exists(filePath) {
  try {
    await access(filePath)
    return true
  } catch {
    return false
  }
}

test('EmbeddingModelManager downloads required files atomically with SHA-256 verification and progress updates', async (t) => {
  const root = await createTempDir(t)
  const assets = makeTestAssets(SAMPLE_PAYLOADS, true)
  const requestedUrls = []
  let sawPartFileDuringTransfer = false

  const modelDir = join(root, BGE_MODEL_ID)
  const fetchImpl = async (url) => {
    requestedUrls.push(String(url))
    const relPath = BGE_MODEL_FILES.find((f) => String(url).endsWith('/' + f))
    assert.ok(relPath, `unexpected URL: ${url}`)
    const bodyText = SAMPLE_PAYLOADS[relPath]
    const bytes = Buffer.from(bodyText)
    const stream = new ReadableStream({
      async start(controller) {
        const mid = Math.ceil(bytes.length / 2)
        controller.enqueue(bytes.subarray(0, mid))
        await delay(5)
        if (await exists(join(modelDir, relPath + '.part'))) {
          sawPartFileDuringTransfer = true
        }
        controller.enqueue(bytes.subarray(mid))
        controller.close()
      }
    })
    return new Response(stream, {
      status: 200,
      headers: { 'content-length': String(bytes.byteLength) }
    })
  }

  const manager = new EmbeddingModelManager(root, { fetchImpl, assets })
  assert.equal(manager.getModelDir(), modelDir)
  assert.equal(await manager.isReady(), false)
  assert.equal((await manager.getStatus()).state, 'idle')

  const progressEvents = []
  await manager.download((status) => progressEvents.push({ ...status }))

  assert.equal(await manager.isReady(), true)
  const finalStatus = await manager.getStatus()
  assert.equal(finalStatus.state, 'ready')
  assert.equal(finalStatus.progress, 1)
  assert.equal(finalStatus.downloadedBytes, finalStatus.totalBytes)
  assert.ok(finalStatus.totalBytes > 0)

  assert.equal(sawPartFileDuringTransfer, true)
  assert.ok(progressEvents.some((e) => e.state === 'downloading' && e.currentFile))
  assert.equal(progressEvents.at(-1)?.state, 'ready')

  for (const relPath of BGE_MODEL_FILES) {
    assert.equal(
      requestedUrls.some((u) => u === `https://hf-mirror.com/Xenova/${BGE_MODEL_ID}/resolve/main/${relPath}`),
      true
    )
    assert.equal(await readFile(join(modelDir, relPath), 'utf8'), SAMPLE_PAYLOADS[relPath])
    assert.equal(await exists(join(modelDir, relPath + '.part')), false)
  }
})

test('EmbeddingModelManager falls back from hf-mirror.com to huggingface.co when primary returns 503', async (t) => {
  const root = await createTempDir(t)
  const assets = makeTestAssets(SAMPLE_PAYLOADS, true)
  const calls = []

  const fetchImpl = async (url) => {
    const u = String(url)
    calls.push(u)
    if (u.startsWith('https://hf-mirror.com/')) {
      return new Response('service unavailable', { status: 503 })
    }
    const relPath = BGE_MODEL_FILES.find((f) => u.endsWith('/' + f))
    return new Response(SAMPLE_PAYLOADS[relPath], {
      status: 200,
      headers: { 'content-length': String(Buffer.byteLength(SAMPLE_PAYLOADS[relPath])) }
    })
  }

  const manager = new EmbeddingModelManager(root, { fetchImpl, assets })
  await manager.download()

  assert.equal(await manager.isReady(), true)
  assert.ok(calls.some((u) => u.startsWith('https://hf-mirror.com/')))
  assert.ok(calls.some((u) => u.startsWith('https://huggingface.co/')))
})

test('EmbeddingModelManager rejects SHA-256 mismatch and leaves target file absent', async (t) => {
  const root = await createTempDir(t)
  const assets = makeTestAssets(SAMPLE_PAYLOADS, true)
  assets[0].sha256 = '0'.repeat(64)

  const fetchImpl = async (url) => {
    const relPath = BGE_MODEL_FILES.find((f) => String(url).endsWith('/' + f))
    return new Response(SAMPLE_PAYLOADS[relPath], { status: 200 })
  }

  const manager = new EmbeddingModelManager(root, { fetchImpl, assets })
  await assert.rejects(() => manager.download(), /校验|sha256|hash/i)
  assert.equal(await manager.isReady(), false)
  assert.equal(await exists(join(manager.getModelDir(), assets[0].relPath)), false)
  assert.equal(await exists(join(manager.getModelDir(), assets[0].relPath + '.part')), false)
  assert.equal((await manager.getStatus()).state, 'error')
})

test('EmbeddingModelManager cancel aborts active download and cleans up .part files', async (t) => {
  const root = await createTempDir(t)
  const assets = makeTestAssets(SAMPLE_PAYLOADS, false)

  let startedResolve
  const started = new Promise((r) => {
    startedResolve = r
  })

  const fetchImpl = async (_url, init) => {
    startedResolve()
    return await new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        reject(init.signal.reason ?? new Error('aborted'))
      })
    })
  }

  const manager = new EmbeddingModelManager(root, { fetchImpl, assets })
  const events = []
  const job = manager.download((st) => events.push({ ...st }))
  await started
  assert.equal(events[0]?.state, 'downloading')
  manager.cancel()

  await assert.rejects(job)
  assert.equal(events.at(-1)?.state, 'idle')
  assert.equal(events.at(-1)?.error, undefined)
  assert.equal((await manager.getStatus()).state, 'idle')
  assert.equal((await manager.getStatus()).error, undefined)
  assert.equal(await manager.isReady(), false)
  const files = await readdir(manager.getModelDir(), { recursive: true }).catch(() => [])
  assert.equal(files.some((f) => String(f).endsWith('.part')), false)
})

test('EmbeddingModelManager supports local directory and zip archive import with zip-guard check', async (t) => {
  const root = await createTempDir(t)
  const assets = makeTestAssets(SAMPLE_PAYLOADS, true)

  // 1. Local directory import
  const srcDir = join(root, 'local-src')
  for (const relPath of BGE_MODEL_FILES) {
    const dest = join(srcDir, relPath)
    await mkdir(dirname(dest), { recursive: true })
    await writeFile(dest, SAMPLE_PAYLOADS[relPath], 'utf8')
  }

  const dirTarget = join(root, 'target-from-dir')
  const managerA = new EmbeddingModelManager(dirTarget, { assets })
  await managerA.importLocal(srcDir)
  assert.equal(await managerA.isReady(), true)

  // 2. Local zip import
  const zipPath = join(root, 'bge-model.zip')
  {
    const stream = createWriteStream(zipPath)
    const done = once(stream, 'close')
    const zip = new ZipArchive({ store: true })
    zip.pipe(stream)
    for (const relPath of BGE_MODEL_FILES) {
      zip.append(SAMPLE_PAYLOADS[relPath], { name: `${BGE_MODEL_ID}/${relPath}` })
    }
    await zip.finalize()
    await done
  }

  const zipTarget = join(root, 'target-from-zip')
  const managerB = new EmbeddingModelManager(zipTarget, { assets })
  await managerB.importLocal(zipPath)
  assert.equal(await managerB.isReady(), true)
  for (const relPath of BGE_MODEL_FILES) {
    assert.equal(await readFile(join(managerB.getModelDir(), relPath), 'utf8'), SAMPLE_PAYLOADS[relPath])
  }

  // 3. Incomplete zip fails cleanly without leaving partial target files
  const badZipPath = join(root, 'bad.zip')
  {
    const stream = createWriteStream(badZipPath)
    const done = once(stream, 'close')
    const zip = new ZipArchive({ store: true })
    zip.pipe(stream)
    zip.append(SAMPLE_PAYLOADS['config.json'], { name: 'config.json' })
    await zip.finalize()
    await done
  }

  const badTarget = join(root, 'target-bad')
  const managerC = new EmbeddingModelManager(badTarget, { assets })
  await assert.rejects(() => managerC.importLocal(badZipPath))
  assert.equal(await managerC.isReady(), false)

  // 4. Incomplete directory import fails without clobbering an already-ready model
  const incompleteDir = join(root, 'incomplete-dir')
  await mkdir(incompleteDir, { recursive: true })
  await writeFile(join(incompleteDir, 'config.json'), SAMPLE_PAYLOADS['config.json'], 'utf8')
  await assert.rejects(() => managerA.importLocal(incompleteDir), /缺少必要文件/)
  assert.equal(await managerA.isReady(), true)

  // 5. Corrupt non-zip file rejected by zip-guard without clobbering ready model
  const corruptZipPath = join(root, 'corrupt.zip')
  await writeFile(corruptZipPath, 'not-a-zip', 'utf8')
  await assert.rejects(() => managerB.importLocal(corruptZipPath))
  assert.equal(await managerB.isReady(), true)
})

test('LocalBgeEmbedder prepends prefix ONLY on embedQuery, normalizes CLS output to 768 dims, batches, deduplicates concurrent loads, and unloads after idleUnloadMs', async (t) => {
  const calls = []
  let factoryCalls = 0
  let disposeCalls = 0

  const pipelineFactory = async (_modelsBaseDir, modelId) => {
    factoryCalls += 1
    assert.equal(modelId, BGE_MODEL_ID)
    await delay(10)
    const runner = async (input, options) => {
      calls.push({ input, options })
      const inputs = Array.isArray(input) ? input : [input]
      const data = new Float32Array(inputs.length * BGE_DIMS)
      for (let row = 0; row < inputs.length; row += 1) {
        // Deliberately unnormalized vector so l2Normalize() must normalize it
        data[row * BGE_DIMS + 0] = 3
        data[row * BGE_DIMS + 1] = 4
      }
      return { data, dims: [inputs.length, BGE_DIMS] }
    }
    runner.dispose = async () => {
      disposeCalls += 1
    }
    return runner
  }

  const embedder = new LocalBgeEmbedder({
    modelsBaseDir: join(tmpdir(), 'unused-models'),
    idleUnloadMs: 40,
    batchSize: 2,
    pipelineFactory
  })
  t.after(() => embedder.dispose())

  assert.equal(embedder.modelId, BGE_MODEL_ID)
  assert.equal(embedder.dims, BGE_DIMS)
  assert.equal(factoryCalls, 0)

  // Empty documents should not trigger lazy load
  assert.deepEqual(await embedder.embedDocuments([]), [])
  assert.equal(factoryCalls, 0)

  // Concurrent calls share a single pipelineFactory invocation, and documents batch by batchSize (2)
  const [docVecs, queryVec] = await Promise.all([
    embedder.embedDocuments(['第一篇文档', '第二篇文档', '第三篇文档']),
    embedder.embedQuery('如何配置并发渲染')
  ])
  assert.equal(factoryCalls, 1)
  assert.equal(docVecs.length, 3)
  assert.equal(docVecs[0].length, BGE_DIMS)
  // Normalized [3, 4, 0, ...] -> [0.6, 0.8, 0, ...]
  assert.ok(Math.abs(docVecs[0][0] - 0.6) < 1e-5)
  assert.ok(Math.abs(docVecs[0][1] - 0.8) < 1e-5)

  assert.equal(queryVec.length, BGE_DIMS)
  assert.ok(Math.abs(queryVec[0] - 0.6) < 1e-5)

  const docInputs = calls.filter((c) => Array.isArray(c.input)).flatMap((c) => c.input)
  assert.deepEqual(docInputs, ['第一篇文档', '第二篇文档', '第三篇文档'])
  assert.equal(docInputs.some((s) => s.startsWith(BGE_QUERY_PREFIX)), false)

  const queryCall = calls.find((c) => typeof c.input === 'string')
  assert.equal(queryCall?.input, `${BGE_QUERY_PREFIX}如何配置并发渲染`)
  for (const call of calls) {
    assert.deepEqual(call.options, { pooling: 'cls', normalize: true })
  }

  // Wait beyond idleUnloadMs (40ms) to verify auto-dispose
  await delay(90)
  assert.equal(disposeCalls, 1)
  assert.equal(embedder.isLoaded(), false)

  // Subsequent call lazily reloads pipeline
  await embedder.embedQuery('重新加载')
  assert.equal(factoryCalls, 2)
  assert.equal(embedder.isLoaded(), true)

  await embedder.dispose()
  assert.equal(disposeCalls, 2)
  assert.equal(embedder.isLoaded(), false)
})

test('LocalBgeEmbedder rejects mismatched output tensor lengths and aborts mid-batch on dispose', async () => {
  const oversized = new LocalBgeEmbedder({
    modelsBaseDir: join(tmpdir(), 'unused-models'),
    idleUnloadMs: 0,
    pipelineFactory: async () => async () => ({
      data: new Float32Array(BGE_DIMS + 10)
    })
  })
  await assert.rejects(() => oversized.embedQuery('hello'), /输出维度异常/)
  await oversized.dispose()

  let batchCount = 0
  let embedderRef
  const midDispose = new LocalBgeEmbedder({
    modelsBaseDir: join(tmpdir(), 'unused-models'),
    idleUnloadMs: 0,
    batchSize: 1,
    pipelineFactory: async () => async (input) => {
      batchCount += 1
      if (batchCount === 1) {
        await embedderRef.dispose()
      }
      const inputs = Array.isArray(input) ? input : [input]
      return { data: new Float32Array(inputs.length * BGE_DIMS) }
    }
  })
  embedderRef = midDispose
  await assert.rejects(() => midDispose.embedDocuments(['one', 'two']), /disposed/i)
  assert.equal(batchCount, 1)
})

test('LOCAL_EMBEDDING_MODELS registry defines isolated directories, dims, and SHA-256 metadata for all 3 models', () => {
  const bgeBase = getLocalEmbeddingModelSpec('bge-base-zh-v1.5')
  const bgeM3 = getLocalEmbeddingModelSpec('bge-m3')
  const qwen3 = getLocalEmbeddingModelSpec('qwen3-embedding-0.6b')
  const fallback = getLocalEmbeddingModelSpec('unknown-model')

  assert.equal(bgeBase.dims, 768)
  assert.equal(bgeBase.pooling, 'cls')
  assert.equal(bgeBase.queryPrefix, BGE_QUERY_PREFIX)
  assert.equal(fallback.id, 'bge-base-zh-v1.5')

  assert.equal(bgeM3.dims, 1024)
  assert.equal(bgeM3.pooling, 'cls')
  assert.equal(bgeM3.queryPrefix, '')
  assert.equal(bgeM3.batchSize, 2)
  assert.equal(bgeM3.maxInputTokens, 512)
  assert.equal(bgeM3.assets.length, 4)
  assert.ok(bgeM3.assets.every((a) => (a.expectedBytes ?? 0) > 0 && /^[a-f0-9]{64}$/.test(a.sha256 ?? '')))

  assert.equal(qwen3.dims, 1024)
  assert.equal(qwen3.pooling, 'last_token')
  assert.equal(qwen3.paddingSide, 'left')
  assert.equal(qwen3.ensureEosTokenId, 151643)
  assert.match(qwen3.queryPrefix, /^Instruct:/)
  assert.equal(qwen3.batchSize, 1)
  assert.equal(qwen3.maxInputTokens, 512)
  assert.equal(qwen3.assets.length, 4)
  assert.ok(qwen3.assets.every((a) => (a.expectedBytes ?? 0) > 0 && /^[a-f0-9]{64}$/.test(a.sha256 ?? '')))

  assert.equal(Object.keys(LOCAL_EMBEDDING_MODELS).length, 3)
})

test('EmbeddingModelManager persists .verified.json cache and re-verifies when mtime changes', async (t) => {
  const root = await createTempDir(t)
  const assets = makeTestAssets(SAMPLE_PAYLOADS, true)
  const fetchImpl = async (url) => {
    const relPath = BGE_MODEL_FILES.find((f) => String(url).endsWith('/' + f))
    return new Response(SAMPLE_PAYLOADS[relPath], {
      status: 200,
      headers: { 'content-length': String(Buffer.byteLength(SAMPLE_PAYLOADS[relPath])) }
    })
  }

  const manager1 = new EmbeddingModelManager(root, { modelId: 'bge-m3', fetchImpl, assets })
  assert.equal(manager1.getModelDir(), join(root, 'bge-m3'))
  await manager1.download()
  assert.equal(await manager1.isReady(), true)
  assert.equal((await manager1.getStatus()).modelId, 'bge-m3')

  const manifestRaw = await readFile(join(manager1.getModelDir(), '.verified.json'), 'utf8')
  const manifest = JSON.parse(manifestRaw)
  assert.equal(manifest.version, 1)
  assert.equal(manifest.modelId, 'bge-m3')
  assert.equal(Object.keys(manifest.files).length, 4)

  // Tamper with content while keeping exact byte length, and bump mtime so .verified.json is invalidated
  const targetConfig = join(manager1.getModelDir(), 'config.json')
  const tampered = 'X'.repeat(Buffer.byteLength(SAMPLE_PAYLOADS['config.json']))
  await writeFile(targetConfig, tampered, 'utf8')
  const future = new Date(Date.now() + 5000)
  await utimes(targetConfig, future, future)

  const manager2 = new EmbeddingModelManager(root, { modelId: 'bge-m3', fetchImpl, assets })
  assert.equal(await manager2.isReady(), false)
})

test('EmbeddingModelManager supports HTTP Range resume, preserves .part on transient 503, and resets on 200/416', async (t) => {
  const root = await createTempDir(t)
  const bigContent = '0123456789abcdef'.repeat(100)
  const payloads = {
    ...SAMPLE_PAYLOADS,
    'onnx/model_quantized.onnx': bigContent
  }
  const assets = makeTestAssets(payloads, true)
  const rangeHeaders = []
  let attempt = 0

  const fetchImpl = async (url, init) => {
    const relPath = BGE_MODEL_FILES.find((f) => String(url).endsWith('/' + f))
    const full = Buffer.from(payloads[relPath], 'utf8')
    if (relPath !== 'onnx/model_quantized.onnx') {
      return new Response(full, {
        status: 200,
        headers: { 'content-length': String(full.byteLength) }
      })
    }

    attempt += 1
    const range = init?.headers?.Range ?? init?.headers?.range
    rangeHeaders.push(range ?? null)

    if (attempt === 1) {
      // Simulate stream abort after sending the first 600 bytes on hf-mirror
      const partial = full.subarray(0, 600)
      const stream = new ReadableStream({
        async start(controller) {
          controller.enqueue(partial)
          await delay(20)
          controller.error(new Error('socket reset mid-stream'))
        }
      })
      return new Response(stream, {
        status: 200,
        headers: { 'content-length': String(full.byteLength) }
      })
    }

    if (attempt === 2) {
      // Fallback URL returns 503: .part must be kept for subsequent resume
      return new Response('busy', { status: 503 })
    }

    // Next download attempt sends Range: bytes=600- and receives 206 Partial Content
    const match = /^bytes=(\d+)-$/.exec(String(range ?? ''))
    assert.ok(match, `expected Range header on resumed attempt, got ${range}`)
    const start = Number(match[1])
    assert.equal(start, 600)
    const rest = full.subarray(start)
    return new Response(rest, {
      status: 206,
      headers: {
        'content-length': String(rest.byteLength),
        'content-range': `bytes ${start}-${full.byteLength - 1}/${full.byteLength}`
      }
    })
  }

  const manager = new EmbeddingModelManager(root, { modelId: 'bge-m3', fetchImpl, assets })
  await assert.rejects(() => manager.download(), /503/)
  assert.equal(await exists(join(manager.getModelDir(), 'onnx/model_quantized.onnx.part')), true)

  await manager.download()
  assert.equal(await manager.isReady(), true)
  assert.equal(rangeHeaders[1], 'bytes=600-')
  assert.equal(rangeHeaders[2], 'bytes=600-')
  assert.equal(await readFile(join(manager.getModelDir(), 'onnx/model_quantized.onnx'), 'utf8'), bigContent)

  // Also verify 416 fallback restarts cleanly from byte 0
  const root416 = await createTempDir(t)
  const part416 = join(root416, 'bge-m3', 'onnx', 'model_quantized.onnx.part')
  await mkdir(dirname(part416), { recursive: true })
  await writeFile(part416, 'stale-partial-bytes', 'utf8')
  let saw416Retry = false
  const fetch416 = async (url, init) => {
    const relPath = BGE_MODEL_FILES.find((f) => String(url).endsWith('/' + f))
    const full = Buffer.from(payloads[relPath], 'utf8')
    const range = init?.headers?.Range ?? init?.headers?.range
    if (relPath === 'onnx/model_quantized.onnx' && range) {
      return new Response('range not satisfiable', { status: 416 })
    }
    if (relPath === 'onnx/model_quantized.onnx' && !range) {
      saw416Retry = true
    }
    return new Response(full, { status: 200, headers: { 'content-length': String(full.byteLength) } })
  }
  const manager416 = new EmbeddingModelManager(root416, { modelId: 'bge-m3', fetchImpl: fetch416, assets })
  await manager416.download()
  assert.equal(saw416Retry, true)
  assert.equal(await manager416.isReady(), true)
})

test('LocalOnnxEmbedder supports bge-m3 (no query prefix, cls, 1024d) and qwen3-embedding-0.6b (left-pad + EOS + batch invariance)', async (t) => {
  // 1. bge-m3: no prefix on query, cls pooling, batchSize=2, 1024 dims
  const bgeM3Calls = []
  const bgeM3 = new LocalOnnxEmbedder({
    modelsBaseDir: join(tmpdir(), 'unused-models'),
    modelId: 'bge-m3',
    idleUnloadMs: 0,
    pipelineFactory: async (_dir, modelId) => {
      assert.equal(modelId, 'bge-m3')
      return async (input, options) => {
        bgeM3Calls.push({ input, options })
        const arr = Array.isArray(input) ? input : [input]
        const data = new Float32Array(arr.length * 1024)
        for (let i = 0; i < arr.length; i += 1) data[i * 1024] = 1
        return { data }
      }
    }
  })
  t.after(() => bgeM3.dispose())
  const m3Docs = await bgeM3.embedDocuments(['1', '2', '3', '4', '5'])
  const m3Query = await bgeM3.embedQuery('React concurrent')
  assert.equal(m3Docs.length, 5)
  assert.equal(m3Docs[0].length, 1024)
  assert.equal(m3Query.length, 1024)
  // batchSize=2 => doc batches of [2, 2, 1] + 1 query call = 4 calls
  assert.equal(bgeM3Calls.length, 4)
  assert.equal(bgeM3Calls[3].input, 'React concurrent')
  assert.deepEqual(bgeM3Calls[3].options, { pooling: 'cls', normalize: true })

  // 2. qwen3-embedding-0.6b: enforces left padding, auto-appends EOS when missing, and produces identical vectors solo vs batched
  const qwenCalls = []
  let probeTokenized = false
  const fakeTokenize = (text) => {
    const clean = text.replace('<|endoftext|>', '')
    const tokens = Array.from(clean).map((_, i) => 100 + i)
    if (text.endsWith('<|endoftext|>')) {
      tokens.push(151643)
    }
    return tokens
  }
  const qwen3 = new LocalOnnxEmbedder({
    modelsBaseDir: join(tmpdir(), 'unused-models'),
    modelId: 'qwen3-embedding-0.6b',
    batchSize: 4,
    idleUnloadMs: 0,
    pipelineFactory: async (_dir, modelId) => {
      assert.equal(modelId, 'qwen3-embedding-0.6b')
      const runner = async (input, options) => {
        qwenCalls.push({ input, options, paddingSide: runner.tokenizer.padding_side })
        const arr = Array.isArray(input) ? input : [input]
        const tokenized = arr.map(fakeTokenize)
        const maxLen = Math.max(...tokenized.map((t) => t.length))
        // Simulate transformers.js left/right padding + last_token slice(null, -1)
        const padded = tokenized.map((t) => {
          const padCount = maxLen - t.length
          const padArr = new Array(padCount).fill(0)
          return runner.tokenizer.padding_side === 'left' ? [...padArr, ...t] : [...t, ...padArr]
        })
        const data = new Float32Array(arr.length * 1024)
        for (let row = 0; row < arr.length; row += 1) {
          const lastTok = padded[row][maxLen - 1]
          assert.equal(options.pooling, 'last_token')
          // Deterministic representation keyed on the last real token (must be EOS 151643, NOT pad 0!)
          const nonPadCount = tokenized[row].length
          data[row * 1024 + 0] = lastTok === 151643 ? 1 : 0.1
          data[row * 1024 + 1] = (nonPadCount % 13) + 1
        }
        return { data }
      }
      runner.tokenizer = Object.assign(
        (text) => {
          probeTokenized = true
          // Simulate tokenizer WITHOUT TemplateProcessing (no trailing 151643)
          return { input_ids: { data: new BigInt64Array(fakeTokenize(text).map(BigInt)) } }
        },
        { padding_side: 'right' }
      )
      return runner
    }
  })
  t.after(() => qwen3.dispose())

  const soloVec = (await qwen3.embedDocuments(['短文本']))[0]
  const batchVecs = await qwen3.embedDocuments(['短文本', '这是一段明显更长的测试文本用于验证左填充'])
  const queryVec = await qwen3.embedQuery('如何配置向量模型')

  assert.equal(probeTokenized, true)
  assert.equal(qwenCalls[0].paddingSide, 'left')
  assert.equal(qwenCalls[0].input[0], '短文本<|endoftext|>')
  assert.match(qwenCalls[2].input, /^Instruct: Given a web search query/)
  assert.ok(qwenCalls[2].input.endsWith('<|endoftext|>'))

  // Solo vector and batched vector for the same short text must have cosine similarity ~ 1.0
  let dot = 0
  for (let d = 0; d < 1024; d += 1) {
    dot += soloVec[d] * batchVecs[0][d]
  }
  assert.ok(dot > 0.9999, `expected solo vs batched cosine ~ 1.0, got ${dot}`)
  assert.equal(queryVec.length, 1024)
})

test('LocalOnnxEmbedder defers runner disposal until in-flight inference finishes and truncates oversized inputs', async (t) => {
  let resolveRun
  const runStarted = new Promise((res) => {
    resolveRun = res
  })
  let finishInference
  let runnerDisposedCount = 0
  let disposedWhileRunning = false
  let inferredWhileDisposed = false
  let runningCount = 0
  const capturedInputs = []

  const embedder = new LocalOnnxEmbedder({
    modelsBaseDir: join(tmpdir(), 'unused-models'),
    modelId: 'qwen3-embedding-0.6b',
    idleUnloadMs: 0,
    pipelineFactory: async () => {
      const runner = async (input) => {
        if (runnerDisposedCount > 0) {
          inferredWhileDisposed = true
        }
        runningCount += 1
        capturedInputs.push(Array.isArray(input) ? input[0] : input)
        resolveRun()
        await new Promise((res) => {
          finishInference = res
        })
        runningCount -= 1
        return { data: new Float32Array(1024).fill(1) }
      }
      runner.dispose = async () => {
        if (runningCount > 0) {
          disposedWhileRunning = true
        }
        runnerDisposedCount += 1
      }
      return runner
    }
  })

  // Trigger in-flight inference, then dispose mid-flight
  const pendingEmbed = embedder.embedDocuments(['hello world']).catch((err) => err)
  await runStarted
  const disposePromise = embedder.dispose()
  // Immediately after dispose() starts, runner.dispose() MUST NOT have executed while runningCount > 0
  assert.equal(runnerDisposedCount, 0)

  finishInference()
  const embedOutcome = await pendingEmbed
  await disposePromise
  assert.ok(embedOutcome instanceof Error)
  assert.match(embedOutcome.message, /Embedder disposed/)
  assert.equal(disposedWhileRunning, false)
  assert.equal(inferredWhileDisposed, false)
  assert.equal(runnerDisposedCount, 1)

  // Verify oversized document chunk & oversized query are truncated cleanly while keeping prefix & EOS
  const truncEmbedder = new LocalOnnxEmbedder({
    modelsBaseDir: join(tmpdir(), 'unused-models'),
    modelId: 'qwen3-embedding-0.6b',
    idleUnloadMs: 0,
    pipelineFactory: async () => {
      const runner = async (input) => {
        const arr = Array.isArray(input) ? input : [input]
        capturedInputs.push(...arr)
        return { data: new Float32Array(arr.length * 1024).fill(1) }
      }
      runner.tokenizer = Object.assign(
        (text) => ({ input_ids: { data: new BigInt64Array(text.endsWith('<|endoftext|>') ? [1n, 151643n] : [1n, 2n]) } }),
        { padding_side: 'right' }
      )
      return runner
    }
  })
  t.after(() => truncEmbedder.dispose())

  const hugeDoc = 'function test() { return 123; }\n'.repeat(300)
  const hugeQuery = '如何排查索引重建超时 '.repeat(200)
  await truncEmbedder.embedDocuments([hugeDoc])
  await truncEmbedder.embedQuery(hugeQuery)

  const docInput = capturedInputs[1]
  const queryInput = capturedInputs[2]
  assert.ok(docInput.endsWith('<|endoftext|>'))
  assert.ok(docInput.length < hugeDoc.length, 'oversized document chunk must be truncated before ONNX run')
  assert.match(queryInput, /^Instruct: Given a web search query/)
  assert.ok(queryInput.endsWith('<|endoftext|>'))
  assert.ok(queryInput.length < hugeQuery.length, 'oversized query must be truncated while retaining prefix and EOS')
})
