import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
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
  EmbeddingModelManager
} from '../src/main/kb/embedding-models.ts'
import { LocalBgeEmbedder } from '../src/main/kb/worker/embedder.ts'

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
