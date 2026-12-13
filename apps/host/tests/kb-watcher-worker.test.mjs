import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, unlinkSync, utimesSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { KbIndexCoordinator } from '../src/main/kb/worker/watcher.ts'
import { KbWorkerRuntime } from '../src/main/kb/worker/kb-worker.ts'
import { KbWorkerClientCore } from '../src/main/kb/worker-client-core.ts'
import { l2Normalize } from '../src/main/kb/worker/quantize.ts'

function makeDeterministicVector(text, dims = 16) {
  const vec = new Float32Array(dims)
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    vec[(i + code) % dims] += 1 + (code % 7) * 0.1
  }
  if (vec.every((v) => v === 0)) {
    vec[0] = 1
  }
  return l2Normalize(vec)
}

function createTrackingEmbedder(dims = 16, options = {}) {
  const docCalls = []
  const queryCalls = []
  let disposed = false

  return {
    modelId: options.modelId ?? 'test-bge-model',
    dims,
    docCalls,
    queryCalls,
    get disposed() {
      return disposed
    },
    async embedDocuments(texts) {
      docCalls.push([...texts])
      if (options.delayMs) {
        await delay(options.delayMs)
      }
      return texts.map((t) => makeDeterministicVector(t, dims))
    },
    async embedQuery(query) {
      queryCalls.push(query)
      if (options.failQuery) {
        throw new Error('query embed failed')
      }
      return makeDeterministicVector(query, dims)
    },
    async dispose() {
      disposed = true
    }
  }
}

function makeMd({ title, space, category = '', type = 'knowledge', updatedAt = '2026-12-01T00:00:00.000Z', summary = '', sections = [] }) {
  const fm = [
    '---',
    `title: ${title}`,
    `space: ${space}`,
    `category: ${category}`,
    `type: ${type}`,
    'tags: [测试]',
    'privacy: normal',
    'status: active',
    `capturedAt: 2026-12-01T00:00:00.000Z`,
    `updatedAt: ${updatedAt}`,
    '---',
    ''
  ]
  const body = []
  if (summary) {
    body.push(`> **摘要**：${summary}`, '')
  }
  for (const sec of sections) {
    body.push(`## ${sec.heading}`, sec.body, '')
  }
  return [...fm, ...body].join('\n')
}

test('KbIndexCoordinator startup scan excludes .kb/, assets/, hidden dirs, symlinks, and skips unchanged files on re-scan', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'dj-kb-watch-scan-'))
  const embedder = createTrackingEmbedder(16)
  const coordinator = new KbIndexCoordinator({
    rootDir,
    embedder,
    watchEnabled: false
  })

  try {
    mkdirSync(join(rootDir, '开发', '前端'), { recursive: true })
    mkdirSync(join(rootDir, '工作'), { recursive: true })
    mkdirSync(join(rootDir, '.kb', 'jobs'), { recursive: true })
    mkdirSync(join(rootDir, 'assets', '2026', '12'), { recursive: true })
    mkdirSync(join(rootDir, '.git'), { recursive: true })
    mkdirSync(join(rootDir, '.obsidian'), { recursive: true })

    const doc1Abs = join(rootDir, '开发', '前端', 'react-notes.md')
    const doc2Abs = join(rootDir, '工作', 'weekly.md')

    // doc1 has frontMatter.updatedAt in the future relative to mtime, so index updatedAt should use frontMatter.updatedAt
    writeFileSync(
      doc1Abs,
      makeMd({
        title: 'React 笔记',
        space: '开发',
        category: '前端',
        updatedAt: '2099-01-01T00:00:00.000Z',
        summary: 'React 并发更新',
        sections: [{ heading: '要点', body: '使用 startTransition。' }]
      }),
      'utf8'
    )

    // doc2 has older frontMatter.updatedAt, so index updatedAt should use file mtime ISO
    writeFileSync(
      doc2Abs,
      makeMd({
        title: '周报总结',
        space: '工作',
        updatedAt: '2020-01-01T00:00:00.000Z',
        summary: '本周工作总结',
        sections: [{ heading: '事项', body: '完成知识库索引模块开发。' }]
      }),
      'utf8'
    )
    const doc2Mtime = new Date('2026-12-05T12:00:00.000Z')
    utimesSync(doc2Abs, doc2Mtime, doc2Mtime)

    // Excluded files
    writeFileSync(join(rootDir, '.kb', 'internal.md'), '# 内部文件不应被索引\n', 'utf8')
    writeFileSync(join(rootDir, 'assets', '2026', '12', 'attachment.md'), '# 附件目录不应被索引\n', 'utf8')
    writeFileSync(join(rootDir, '.git', 'commit.md'), '# 隐藏目录不应被索引\n', 'utf8')
    writeFileSync(join(rootDir, '.obsidian', 'config.md'), '# 隐藏目录不应被索引\n', 'utf8')
    writeFileSync(join(rootDir, '工作', '.hidden-file.md'), '# 隐藏文件不应被索引\n', 'utf8')
    writeFileSync(join(rootDir, '工作', 'ignore.txt'), '非 Markdown 文件\n', 'utf8')

    // Optional symlink check (may fail on unprivileged Windows, so skip gracefully if EPERM)
    try {
      symlinkSync(doc1Abs, join(rootDir, '工作', 'symlink-doc.md'))
    } catch {
      // Symlink creation might require elevation on some Windows setups
    }

    await coordinator.start()

    const status1 = coordinator.getStatus()
    assert.equal(status1.state, 'idle')
    assert.equal(status1.modelReady, true)
    assert.equal(status1.docCount, 2)
    assert.ok(status1.chunkCount >= 4)
    assert.equal(status1.vectorCount, status1.chunkCount)
    assert.ok(embedder.docCalls.length >= 1)

    const stored1 = coordinator.getStore().getDocumentByPath('开发/前端/react-notes.md')
    const stored2 = coordinator.getStore().getDocumentByPath('工作/weekly.md')
    assert.ok(stored1)
    assert.ok(stored2)
    assert.equal(stored1.updatedAt, '2099-01-01T00:00:00.000Z')
    assert.equal(stored2.updatedAt, doc2Mtime.toISOString())

    assert.equal(coordinator.getStore().getDocumentByPath('.kb/internal.md'), null)
    assert.equal(coordinator.getStore().getDocumentByPath('assets/2026/12/attachment.md'), null)
    assert.equal(coordinator.getStore().getDocumentByPath('.git/commit.md'), null)
    assert.equal(coordinator.getStore().getDocumentByPath('工作/.hidden-file.md'), null)
    assert.equal(coordinator.getStore().getDocumentByPath('工作/symlink-doc.md'), null)

    // Re-running scan with unchanged files MUST call embedDocuments 0 times!
    embedder.docCalls.length = 0
    await coordinator.scanAndSync()
    assert.equal(embedder.docCalls.length, 0)
    assert.equal(coordinator.getStatus().docCount, 2)

    // Deleting a file removes it from the index on scan
    unlinkSync(doc2Abs)
    await coordinator.scanAndSync()
    assert.equal(embedder.docCalls.length, 0)
    assert.equal(coordinator.getStatus().docCount, 1)
    assert.equal(coordinator.getStore().getDocumentByPath('工作/weekly.md'), null)

    // Hybrid search works
    const searchRes = await coordinator.search({ query: 'startTransition' })
    assert.equal(searchRes.mode, 'hybrid')
    assert.equal(searchRes.hits[0]?.path, '开发/前端/react-notes.md')
  } finally {
    await coordinator.stop()
    rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
})

test('KbIndexCoordinator reuses unchanged chunk vectors by textHash and only embeds modified paragraph chunks', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'dj-kb-watch-reuse-'))
  const embedder = createTrackingEmbedder(16)
  const coordinator = new KbIndexCoordinator({
    rootDir,
    embedder,
    watchEnabled: false
  })

  try {
    mkdirSync(join(rootDir, '开发'), { recursive: true })
    const relPath = '开发/guide.md'
    const absPath = join(rootDir, relPath)

    // Note: 摘要 uses > **摘要** and 要点; 详细内容 is NOT included in summary chunk!
    writeFileSync(
      absPath,
      makeMd({
        title: 'SQLite 索引指南',
        space: '开发',
        summary: '本地向量与全文索引设计',
        sections: [
          { heading: '要点', body: '第一段核心要点保持不变。' },
          { heading: '详细内容', body: '旧版详细内容将在下一步被单独修改。' }
        ]
      }),
      'utf8'
    )

    await coordinator.start()
    const initialEmbeddedChunks = embedder.docCalls.flat()
    assert.equal(initialEmbeddedChunks.length, 4) // 摘要 + 摘要引文块 + 要点 + 详细内容

    // Modify ONLY 详细内容
    embedder.docCalls.length = 0
    writeFileSync(
      absPath,
      makeMd({
        title: 'SQLite 索引指南',
        space: '开发',
        summary: '本地向量与全文索引设计',
        sections: [
          { heading: '要点', body: '第一段核心要点保持不变。' },
          { heading: '详细内容', body: '新版详细内容已更新为增量重算策略。' }
        ]
      }),
      'utf8'
    )

    await coordinator.enqueue(relPath, 'edit')
    const reembeddedChunks = embedder.docCalls.flat()
    assert.equal(reembeddedChunks.length, 1, `expected only 1 changed chunk embedded, got ${reembeddedChunks.length}`)
    assert.match(reembeddedChunks[0], /增量重算策略/)
    assert.equal(reembeddedChunks[0].includes('第一段核心要点保持不变'), false)

    // Search reflects new content and no longer matches uniquely removed tokens
    const newHits = await coordinator.search({ query: '增量重算策略' })
    assert.equal(newHits.hits.length, 1)
    const oldHits = await coordinator.search({ query: '旧版 单独修改 下一步' })
    assert.equal(oldHits.hits.some((h) => h.ftsHit), false)
  } finally {
    await coordinator.stop()
    rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
})

test('KbIndexCoordinator priority queue preempts rebuild with ingest, supports pause/resume, and upgrades FTS-only on setEmbedder', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'dj-kb-watch-prio-'))
  const coordinator = new KbIndexCoordinator({
    rootDir,
    embedder: null,
    watchEnabled: false
  })
  let offProgress = () => {}

  try {
    mkdirSync(join(rootDir, '开发'), { recursive: true })
    const files = ['开发/a.md', '开发/b.md', '开发/c.md']
    for (const rel of files) {
      writeFileSync(
        join(rootDir, rel),
        makeMd({
          title: rel,
          space: '开发',
          sections: [{ heading: '内容', body: `正文内容 ${rel}` }]
        }),
        'utf8'
      )
    }

    // 1. Start in FTS-only mode (embedder === null)
    await coordinator.start()
    const ftsStatus = coordinator.getStatus()
    assert.equal(ftsStatus.modelReady, false)
    assert.equal(ftsStatus.docCount, 3)
    assert.equal(ftsStatus.vectorCount, 0)

    const ftsRes = await coordinator.search({ query: '正文内容' })
    assert.equal(ftsRes.mode, 'fts-only')
    assert.equal(ftsRes.hits.length, 3)

    // 2. Attach embedder -> upgrades missing vectors automatically
    const embedder = createTrackingEmbedder(16, { delayMs: 25 })
    await coordinator.setEmbedder(embedder)
    await coordinator.waitForIdle()
    assert.equal(coordinator.getStatus().modelReady, true)
    assert.equal(coordinator.getStatus().vectorCount, coordinator.getStatus().chunkCount)

    // 3. Pause -> queue rebuild -> enqueue ingest -> ingest runs immediately while rebuild stays paused -> resume completes rebuild
    embedder.docCalls.length = 0
    const progressEvents = []
    offProgress = coordinator.onProgress((p) => progressEvents.push(p))

    coordinator.pause()
    assert.equal(coordinator.getStatus().state, 'paused')

    await coordinator.rebuildAll()
    // While paused, rebuild tasks remain queued and embedDocuments is not called for rebuild
    await delay(40)
    assert.equal(embedder.docCalls.length, 0)
    assert.equal(coordinator.getStatus().state, 'paused')
    assert.ok(coordinator.getStatus().queued >= 3)

    // Write a brand new urgent ingest file and enqueue with priority 'ingest'
    const urgentRel = '开发/urgent.md'
    writeFileSync(
      join(rootDir, urgentRel),
      makeMd({
        title: '紧急收录',
        space: '开发',
        sections: [{ heading: '内容', body: '高优先级立即收录内容' }]
      }),
      'utf8'
    )

    await coordinator.enqueue(urgentRel, 'ingest')
    assert.ok(embedder.docCalls.length >= 1)
    assert.ok(embedder.docCalls.flat().some((txt) => txt.includes('高优先级立即收录内容')))
    // Rebuild items are still paused and have not run yet
    assert.equal(embedder.docCalls.flat().some((txt) => txt.includes('正文内容 开发/a.md')), false)
    assert.equal(coordinator.getStatus().state, 'paused')

    // Resume completes the remaining queued rebuild tasks
    embedder.docCalls.length = 0
    coordinator.resume()
    await coordinator.waitForIdle()
    assert.equal(coordinator.getStatus().state, 'idle')
    assert.equal(coordinator.getStatus().queued, 0)
    assert.ok(embedder.docCalls.flat().some((txt) => txt.includes('正文内容 开发/a.md')))
    assert.ok(progressEvents.some((e) => e.state === 'paused'))
    assert.equal(progressEvents.at(-1)?.state, 'idle')
  } finally {
    offProgress()
    await coordinator.stop()
    rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
})

test('KbIndexCoordinator fs.watch debounces edits and triggers incremental re-index', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'dj-kb-watch-fs-'))
  const embedder = createTrackingEmbedder(16)
  const coordinator = new KbIndexCoordinator({
    rootDir,
    embedder,
    debounceMs: 60,
    watchEnabled: true
  })

  try {
    mkdirSync(join(rootDir, '开发'), { recursive: true })
    const rel = '开发/live.md'
    const abs = join(rootDir, rel)
    writeFileSync(
      abs,
      makeMd({
        title: '实时监听',
        space: '开发',
        sections: [{ heading: '内容', body: '初始监听内容' }]
      }),
      'utf8'
    )

    await coordinator.start()
    embedder.docCalls.length = 0

    // Rapid consecutive edits should debounce into one indexing pass
    writeFileSync(
      abs,
      makeMd({
        title: '实时监听',
        space: '开发',
        sections: [{ heading: '内容', body: '第一次编辑' }]
      }),
      'utf8'
    )
    await delay(15)
    writeFileSync(
      abs,
      makeMd({
        title: '实时监听',
        space: '开发',
        sections: [{ heading: '内容', body: '最终稳定监听内容' }]
      }),
      'utf8'
    )

    // Poll up to 1.5s for fs.watch + 60ms debounce using uniquely added tokens
    const deadline = Date.now() + 1500
    let found = false
    while (Date.now() < deadline) {
      const res = await coordinator.search({ query: '最终稳定' })
      if (res.hits.length === 1 && res.hits[0].ftsHit) {
        found = true
        break
      }
      await delay(40)
    }
    assert.equal(found, true)
    assert.equal(embedder.docCalls.length, 1)
  } finally {
    await coordinator.stop()
    rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
})

function createMockWorkerProcess() {
  const proc = new EventEmitter()
  const sentToWorker = []
  let killed = false
  proc.postMessage = (msg) => {
    sentToWorker.push(msg)
  }
  proc.kill = () => {
    killed = true
    return true
  }
  proc.sentToWorker = sentToWorker
  proc.isKilled = () => killed
  return proc
}

test('KbWorkerClientCore handles RPC correlation, host-embed bridge, and trips circuit breaker after 3 crashes within 5 minutes', async () => {
  const processes = []
  let fakeNow = 1_000_000

  const embedBridgeCalls = []
  const client = new KbWorkerClientCore({
    workerEntryPath: '/virtual/kbWorker.js',
    forkProcess: () => {
      const proc = createMockWorkerProcess()
      processes.push(proc)
      return proc
    },
    remoteEmbed: async ({ kind, texts }) => {
      embedBridgeCalls.push({ kind, texts })
      return texts.map((txt) => makeDeterministicVector(txt, 16))
    },
    crashWindowMs: 5 * 60_000,
    maxCrashesInWindow: 3,
    baseBackoffMs: 15,
    requestTimeoutMs: 500,
    now: () => fakeNow
  })

  try {
    const progressLog = []
    client.onProgress((p) => progressLog.push(p))

    // Start client -> spawns process 0 and sends init RPC
    const startPromise = client.start({ rootDir: '/tmp/kb', embeddingMode: 'remote' })
    assert.equal(processes.length, 1)
    const p0 = processes[0]
    const initMsg = p0.sentToWorker.find((m) => m.method === 'init')
    assert.ok(initMsg)
    p0.emit('message', { id: initMsg.id, ok: true, result: { state: 'idle', docCount: 0 } })
    await startPromise

    // Test host-embed bridge roundtrip
    p0.emit('message', { event: 'host-embed', reqId: 'req-embed-1', kind: 'documents', texts: ['段落一', '段落二'] })
    await delay(10)
    assert.equal(embedBridgeCalls.length, 1)
    const embedReply = p0.sentToWorker.find((m) => m.event === 'host-embed-reply' && m.reqId === 'req-embed-1')
    assert.ok(embedReply)
    assert.equal(embedReply.vectors.length, 2)

    // Crash #1 -> restarts after baseBackoffMs (15ms)
    p0.emit('exit', 1)
    await delay(40)
    assert.equal(processes.length, 2)
    const p1 = processes[1]
    const init1 = p1.sentToWorker.find((m) => m.method === 'init')
    assert.ok(init1)
    p1.emit('message', { id: init1.id, ok: true, result: { state: 'idle' } })

    // Crash #2 at +10s -> still within 5m, restarts after 2 * baseBackoffMs (30ms)
    fakeNow += 10_000
    p1.emit('exit', 1)
    await delay(60)
    assert.equal(processes.length, 3)
    const p2 = processes[2]
    const init2 = p2.sentToWorker.find((m) => m.method === 'init')
    assert.ok(init2)
    p2.emit('message', { id: init2.id, ok: true, result: { state: 'idle' } })

    // Crash #3 at +20s -> 3 crashes within 5 minutes -> circuit breaker TRIPS!
    fakeNow += 20_000
    p2.emit('exit', 1)
    await delay(80)

    // Must NOT spawn a 4th process!
    assert.equal(processes.length, 3)
    assert.equal(client.isCircuitBroken(), true)
    const status = await client.getStatus()
    assert.equal(status.state, 'error')
    assert.equal(status.error, '索引进程连续异常退出，已暂停后台索引')
    assert.equal(progressLog.at(-1)?.error, '索引进程连续异常退出，已暂停后台索引')

    // Ingestion enqueueFile must NOT block, throw, or spawn a crash-looping worker
    await client.enqueueFile('开发/new-note.md', 'ingest')
    assert.equal(processes.length, 3)
  } finally {
    await client.dispose()
  }
})

test('KbWorkerRuntime and KbWorkerClientCore integrate over parentPort RPC with host-bridged remote embeddings', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'dj-kb-worker-e2e-'))
  mkdirSync(join(rootDir, '开发'), { recursive: true })
  writeFileSync(
    join(rootDir, '开发', 'worker-doc.md'),
    makeMd({
      title: 'Worker 联调',
      space: '开发',
      sections: [{ heading: '内容', body: '通过 utilityProcess RPC 完成向量与全文检索。' }]
    }),
    'utf8'
  )

  const client = new KbWorkerClientCore({
    workerEntryPath: '/virtual/kbWorker.js',
    forkProcess: () => {
      const proc = new EventEmitter()
      const port = new EventEmitter()
      let killed = false
      port.postMessage = (msg) => {
        queueMicrotask(() => {
          if (!killed) proc.emit('message', msg)
        })
      }
      proc.postMessage = (msg) => {
        queueMicrotask(() => {
          if (!killed) port.emit('message', { data: msg })
        })
      }
      proc.kill = () => {
        killed = true
        return true
      }
      new KbWorkerRuntime(port)
      return proc
    },
    remoteEmbed: async ({ texts }) => texts.map((txt) => makeDeterministicVector(txt, 16)),
    requestTimeoutMs: 2000
  })

  try {
    await client.start({
      rootDir,
      embeddingMode: 'remote',
      embeddingModel: 'remote-test-16',
      dims: 16,
      debounceMs: 100
    })

    // Wait briefly for backgroundScan to index worker-doc.md
    const deadline = Date.now() + 2000
    let searchRes = null
    while (Date.now() < deadline) {
      const res = await client.search({ query: 'utilityProcess RPC' })
      if (res.mode === 'hybrid' && res.hits.length === 1) {
        searchRes = res
        break
      }
      await delay(30)
    }
    assert.ok(searchRes, 'expected hybrid search hit from KbWorkerRuntime')
    assert.equal(searchRes.hits[0].path, '开发/worker-doc.md')

    // Enqueue a new file via RPC
    writeFileSync(
      join(rootDir, '开发', 'second.md'),
      makeMd({
        title: '第二篇',
        space: '开发',
        sections: [{ heading: '内容', body: '离线增量同步桥接新增记录。' }]
      }),
      'utf8'
    )
    await client.enqueueFile('开发/second.md', 'ingest')
    const secondRes = await client.search({ query: '离线增量同步桥接' })
    assert.equal(secondRes.mode, 'hybrid')
    assert.equal(secondRes.hits[0]?.path, '开发/second.md')

    // Pause, resume, status
    await client.pause()
    assert.equal((await client.getStatus()).state, 'paused')
    await client.resume()
    const resumedStatus = await client.getStatus()
    assert.equal(resumedStatus.docCount, 2)
    assert.equal(resumedStatus.modelReady, true)

    // listDocuments RPC returns all indexed documents
    const docs = await client.listDocuments()
    assert.equal(docs.length, 2)
    assert.ok(docs.some((d) => d.path === '开发/worker-doc.md'))
    assert.ok(docs.some((d) => d.path === '开发/second.md'))

    // Enqueue a multi-section entry and verify getAdjacentChunks RPC fetches exact non-summary neighbor chunks
    writeFileSync(
      join(rootDir, '开发', 'multi-section.md'),
      makeMd({
        title: '多段上下文测试',
        space: '开发',
        summary: '用于验证相邻块查询 RPC 的摘要',
        sections: [
          { heading: '第一节', body: '第一节背景铺垫内容。' },
          { heading: '第二节', body: '第二节核心锚点关键词 ALPHA_ANCHOR。' },
          { heading: '第三节', body: '第三节后续结论内容。' }
        ]
      }),
      'utf8'
    )
    await client.enqueueFile('开发/multi-section.md', 'ingest')
    const anchorSearch = await client.search({ query: 'ALPHA_ANCHOR' })
    const anchorHit = anchorSearch.hits.find((h) => h.path === '开发/multi-section.md')
    assert.ok(anchorHit, 'expected multi-section.md in search hits')
    assert.equal(anchorSearch.hits[0]?.path, '开发/multi-section.md')
    const anchorSnippet = anchorHit.snippets.find((s) => s.text.includes('ALPHA_ANCHOR'))
    assert.ok(anchorSnippet, 'expected snippet matching ALPHA_ANCHOR')

    const adjChunks = await client.getAdjacentChunks([
      { docId: anchorHit.docId, ords: [0, anchorSnippet.ord - 1, anchorSnippet.ord + 1] }
    ])
    // Summary chunk (ord 0, isSummary = true) must be excluded; neighboring body chunks must be returned
    assert.equal(adjChunks.some((c) => c.isSummary), false)
    assert.ok(adjChunks.some((c) => c.text.includes('第一节背景铺垫内容')))
    assert.ok(adjChunks.some((c) => c.text.includes('第三节后续结论内容')))

    // Empty pairs short-circuits cleanly to []
    assert.deepEqual(await client.getAdjacentChunks([]), [])
    // All 3 docs are visible in listDocuments
    const allDocs = await client.listDocuments()
    assert.equal(allDocs.length, 3)

    // deletePaths RPC explicitly removes indexed document & refreshes vector cache
    const deletedCount = await client.deletePaths(['开发/second.md', '开发/nonexistent.md'])
    assert.equal(deletedCount, 1)
    const afterDeleteDocs = await client.listDocuments()
    assert.equal(afterDeleteDocs.length, 2)
    assert.equal(afterDeleteDocs.some((d) => d.path === '开发/second.md'), false)
  } finally {
    await client.dispose()
    rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
})

test('KbWorkerClientCore clears wedged proc on failed init and rejects pending RPCs before killing stale proc', async () => {
  const processes = []
  const client = new KbWorkerClientCore({
    workerEntryPath: '/virtual/kbWorker.js',
    forkProcess: () => {
      const proc = createMockWorkerProcess()
      processes.push(proc)
      return proc
    },
    requestTimeoutMs: 250
  })

  try {
    // 1. Failed init rejects, kills proc, and leaves worker retryable (not wedged!)
    const firstStart = client.start({ rootDir: '/tmp/kb' })
    const p0 = processes[0]
    const init0 = p0.sentToWorker.find((m) => m.method === 'init')
    p0.emit('message', { id: init0.id, ok: false, error: 'sqlite open failed' })
    await assert.rejects(firstStart, /sqlite open failed/)
    assert.equal(p0.isKilled(), true)

    // Subsequent start() spawns a fresh process and succeeds cleanly
    const secondStart = client.start({ rootDir: '/tmp/kb' })
    assert.equal(processes.length, 2)
    const p1 = processes[1]
    const init1 = p1.sentToWorker.find((m) => m.method === 'init')
    p1.emit('message', { id: init1.id, ok: true, result: { state: 'idle' } })
    await secondStart

    // Pending search RPC is rejected cleanly if start() kills stale proc
    const pendingSearch = client.search({ query: 'test' })
    await Promise.resolve()
    assert.ok(p1.sentToWorker.some((m) => m.method === 'search'))
    const retryStart = client.start({ rootDir: '/tmp/kb-2' })
    await assert.rejects(pendingSearch, /restarting/)
    assert.equal(p1.isKilled(), true)
    const p2 = processes[2]
    const init2 = p2.sentToWorker.find((m) => m.method === 'init')
    p2.emit('message', { id: init2.id, ok: true, result: { state: 'idle' } })
    await retryStart

    // Init timeout also kills proc and clears this.proc so subsequent start() retries cleanly
    const timeoutStart = client.start({ rootDir: '/tmp/kb-timeout' })
    assert.equal(p2.isKilled(), true)
    const p3 = processes[3]
    await assert.rejects(timeoutStart, /timed out/)
    assert.equal(p3.isKilled(), true)

    const recoveredStart = client.start({ rootDir: '/tmp/kb-recovered' })
    const p4 = processes[4]
    const init4 = p4.sentToWorker.find((m) => m.method === 'init')
    p4.emit('message', { id: init4.id, ok: true, result: { state: 'idle' } })
    await recoveredStart
  } finally {
    await client.dispose()
  }
})

test('KbWorkerRuntime dynamically adopts 1024-dim remote vectors and setEmbedder(null) resets metadata', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'dj-kb-remote-dims-'))
  mkdirSync(join(rootDir, '开发'), { recursive: true })
  writeFileSync(
    join(rootDir, '开发', 'remote-1024.md'),
    makeMd({
      title: '远程动态维度',
      space: '开发',
      sections: [{ heading: '内容', body: '验证远程模型动态采用 1024 维向量并持久化到元数据。' }]
    }),
    'utf8'
  )

  const client = new KbWorkerClientCore({
    workerEntryPath: '/virtual/kbWorker.js',
    forkProcess: () => {
      const proc = new EventEmitter()
      const port = new EventEmitter()
      let killed = false
      port.postMessage = (msg) => {
        queueMicrotask(() => {
          if (!killed) proc.emit('message', msg)
        })
      }
      proc.postMessage = (msg) => {
        queueMicrotask(() => {
          if (!killed) port.emit('message', { data: msg })
        })
      }
      proc.kill = () => {
        killed = true
        return true
      }
      new KbWorkerRuntime(port)
      return proc
    },
    remoteEmbed: async ({ texts }) => texts.map((txt) => makeDeterministicVector(txt, 1024)),
    requestTimeoutMs: 2000
  })

  try {
    // Omit dims so remote embedder must auto-detect 1024 from response
    await client.start({
      rootDir,
      embeddingMode: 'remote',
      embeddingModel: 'bge-m3-remote',
      debounceMs: 50
    })

    const deadline = Date.now() + 2000
    let searchRes = null
    while (Date.now() < deadline) {
      const res = await client.search({ query: '1024 维向量' })
      if (res.mode === 'hybrid' && res.hits.length === 1) {
        searchRes = res
        break
      }
      await delay(30)
    }
    assert.ok(searchRes, 'expected hybrid search with dynamically detected 1024-dim vectors')
    assert.equal(searchRes.hits[0].path, '开发/remote-1024.md')

    // Reloading to 'none' resets modelReady cleanly
    await client.reloadModel({ embeddingMode: 'none' })
    const noneStatus = await client.getStatus()
    assert.equal(noneStatus.modelReady, false)
  } finally {
    await client.dispose()
    rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
})

test('KbIndexCoordinator preserves non-fatal embedding lastError and batches loadVectorCache during multi-file rebuilds', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'dj-kb-batch-cache-'))
  const embedder = createTrackingEmbedder(16)
  const coordinator = new KbIndexCoordinator({
    rootDir,
    embedder,
    watchEnabled: false
  })

  try {
    mkdirSync(join(rootDir, '开发'), { recursive: true })
    for (let i = 0; i < 30; i += 1) {
      writeFileSync(
        join(rootDir, '开发', `note-${i}.md`),
        makeMd({
          title: `批量文档 ${i}`,
          space: '开发',
          sections: [{ heading: '内容', body: `第 ${i} 篇测试文档正文内容` }]
        }),
        'utf8'
      )
    }

    const origLoadVectorCache = coordinator.getStore().loadVectorCache.bind(coordinator.getStore())
    let loadCacheCalls = 0
    coordinator.getStore().loadVectorCache = () => {
      loadCacheCalls += 1
      return origLoadVectorCache()
    }

    await coordinator.start()
    // 1 initial load on open + batched at 25 docs + final drain (far less than 30!)
    assert.ok(loadCacheCalls <= 4, `expected batched loadVectorCache <= 4 for 30 docs, got ${loadCacheCalls}`)

    // Immediate ingest patches vectorCache incrementally without full reload
    const beforeIngest = loadCacheCalls
    writeFileSync(
      join(rootDir, '开发', 'urgent-ingest.md'),
      makeMd({ title: '紧急', space: '开发', sections: [{ heading: '内容', body: '立即刷新缓存' }] }),
      'utf8'
    )
    await coordinator.enqueue('开发/urgent-ingest.md', 'ingest')
    assert.equal(loadCacheCalls, beforeIngest)

    // Non-fatal embedding failure preserves lastError in status
    const failingEmbedder = {
      modelId: 'fail-embedder',
      dims: 16,
      async embedDocuments() {
        throw new Error('remote 429 rate limited')
      },
      async embedQuery() {
        throw new Error('remote 429 rate limited')
      },
      async dispose() {}
    }
    await coordinator.setEmbedder(failingEmbedder)
    await coordinator.waitForIdle()
    const st = coordinator.getStatus()
    assert.match(st.error ?? '', /remote 429 rate limited/)
  } finally {
    await coordinator.stop()
    rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
})

test('KbWorkerRuntime validates get-adjacent-chunks RPC pairs strictly', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'dj-kb-worker-adj-validate-'))
  const port = new EventEmitter()
  const replies = new Map()
  port.postMessage = (msg) => {
    if (msg && typeof msg.id === 'string') {
      replies.set(msg.id, msg)
    }
  }
  new KbWorkerRuntime(port)

  const rpc = async (id, method, params) => {
    port.emit('message', { data: { id, method, params } })
    const deadline = Date.now() + 1000
    while (Date.now() < deadline) {
      if (replies.has(id)) return replies.get(id)
      await delay(5)
    }
    throw new Error(`RPC ${id} timed out`)
  }

  try {
    const initResp = await rpc('init-1', 'init', { rootDir, embeddingMode: 'none' })
    assert.equal(initResp.ok, true)

    const badNotArray = await rpc('adj-1', 'get-adjacent-chunks', { pairs: 'bad' })
    assert.equal(badNotArray.ok, false)

    const badDocId = await rpc('adj-2', 'get-adjacent-chunks', { pairs: [{ docId: 0, ords: [1] }] })
    assert.equal(badDocId.ok, false)

    const badOrds = await rpc('adj-3', 'get-adjacent-chunks', { pairs: [{ docId: 1, ords: [-1] }] })
    assert.equal(badOrds.ok, false)

    const goodEmpty = await rpc('adj-4', 'get-adjacent-chunks', { pairs: [] })
    assert.equal(goodEmpty.ok, true)
    assert.deepEqual(goodEmpty.result, [])

    const listResp = await rpc('list-1', 'list-docs')
    assert.equal(listResp.ok, true)
    assert.deepEqual(listResp.result, [])
  } finally {
    await rpc('shutdown-1', 'shutdown')
    rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
})

test('KbIndexCoordinator never sends private documents to a remote embedder', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'dj-kb-private-remote-'))
  const base = createTrackingEmbedder(16)
  const embedder = { ...base, isRemote: true }
  const coordinator = new KbIndexCoordinator({ rootDir, embedder, watchEnabled: false })
  try {
    mkdirSync(join(rootDir, '开发'), { recursive: true })
    const normalBody = makeMd({ title: '公开笔记', space: '开发', summary: '公开内容' })
    const privateBody = makeMd({ title: '私密笔记', space: '开发', summary: '私密内容' })
      .replace('privacy: normal', 'privacy: private')
      .replace('公开内容', '绝密令牌 SECRET_PRIVATE_TEXT')
    writeFileSync(join(rootDir, '开发', 'normal.md'), normalBody, 'utf8')
    writeFileSync(join(rootDir, '开发', 'private.md'), privateBody, 'utf8')

    await coordinator.start({ backgroundScan: false })
    await coordinator.waitForIdle()
    const sent = embedder.docCalls.flat().join('\n')
    assert.equal(sent.includes('SECRET_PRIVATE_TEXT'), false)
    assert.equal(sent.includes('公开内容'), true)
    const privateVectors = coordinator.getStore().loadVectorsForDocByPath('开发/private.md')
    assert.equal(privateVectors.length, 0)
  } finally {
    await coordinator.stop().catch(() => {})
    rmSync(rootDir, { recursive: true, force: true })
  }
})

test('KbWorkerClientCore ollama mode indexes private documents, batches large docs across host-embed IPC, and rebuilds when digest changes', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'dj-kb-ollama-worker-'))
  const embedBatches = []

  const client = new KbWorkerClientCore({
    workerEntryPath: 'unused-in-mock',
    forkProcess: () => {
      const proc = new EventEmitter()
      const port = new EventEmitter()
      let killed = false
      port.postMessage = (msg) => {
        queueMicrotask(() => {
          if (!killed) proc.emit('message', msg)
        })
      }
      proc.postMessage = (msg) => {
        queueMicrotask(() => {
          if (!killed) port.emit('message', { data: msg })
        })
      }
      proc.kill = () => {
        killed = true
        return true
      }
      new KbWorkerRuntime(port)
      return proc
    },
    remoteEmbed: async ({ kind, texts }) => {
      embedBatches.push({ kind, count: texts.length, texts: [...texts] })
      return texts.map((txt) => makeDeterministicVector(txt, 1024))
    },
    requestTimeoutMs: 5000
  })

  try {
    mkdirSync(join(rootDir, '开发'), { recursive: true })
    const privateMd = makeMd({
      title: '私密本地向量条目',
      space: '开发',
      summary: '私密摘要内容',
      sections: [{ heading: '详情', body: 'PRIVATE_OLLAMA_OK 本地显卡推理绝不出本机' }]
    }).replace('privacy: normal', 'privacy: private')
    writeFileSync(join(rootDir, '开发', 'private-ollama.md'), privateMd, 'utf8')

    // Large document with >40 sections to force multiple host-embed batches (batchSize=16 in ollama mode)
    const manySections = Array.from({ length: 42 }, (_, idx) => ({
      heading: `第 ${idx + 1} 节`,
      body: `这是第 ${idx + 1} 节的详细内容，用于验证分批向量请求避免单次超时。`.repeat(6)
    }))
    writeFileSync(
      join(rootDir, '开发', 'large-doc.md'),
      makeMd({ title: '超长分段文档', space: '开发', summary: '超长文档摘要', sections: manySections }),
      'utf8'
    )

    await client.start({
      rootDir,
      embeddingMode: 'ollama',
      embeddingModel: 'ollama:bge-m3:latest@aaa111222333',
      debounceMs: 50
    })

    const deadline = Date.now() + 4000
    let searchRes = null
    while (Date.now() < deadline) {
      const res = await client.search({ query: 'PRIVATE_OLLAMA_OK' })
      if (res.mode === 'hybrid' && res.hits.some((h) => h.path === '开发/private-ollama.md')) {
        searchRes = res
        break
      }
      await delay(30)
    }
    assert.ok(searchRes, 'expected private document to be embedded and searchable in ollama mode')
    assert.equal(searchRes.hits[0].privacy, 'private')

    const docBatches = embedBatches.filter((b) => b.kind === 'documents')
    assert.ok(docBatches.some((b) => b.count === 16), 'expected HostBridgedEmbedder to split large docs into batches of 16')
    assert.ok(docBatches.every((b) => b.count <= 16), 'no single batch should exceed 16')
    assert.ok(embedBatches.some((b) => b.kind === 'query'), 'query kind must propagate to host-embed')

    // Changing Ollama model digest must trigger automatic rebuild
    const batchesBeforeReload = embedBatches.length
    await client.reloadModel({
      embeddingMode: 'ollama',
      embeddingModel: 'ollama:bge-m3:latest@bbb444555666'
    })
    const reloadDeadline = Date.now() + 4000
    while (Date.now() < reloadDeadline) {
      const st = await client.getStatus()
      if (st.state === 'idle' && !st.needsRebuild && embedBatches.length > batchesBeforeReload) {
        break
      }
      await delay(30)
    }
    assert.ok(embedBatches.length > batchesBeforeReload, 'digest change should re-embed documents')
  } finally {
    await client.dispose()
    rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
})

test('KbWorkerClientCore switching 768d -> 1024d clears stale vectors immediately, handles overlapping reloadModel mid-rebuild without spurious error, and searches with 1024d', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'dj-kb-dims-switch-'))
  let activeDims = 768
  let embedDelayMs = 0

  const client = new KbWorkerClientCore({
    workerEntryPath: 'unused-in-mock',
    forkProcess: () => {
      const proc = new EventEmitter()
      const port = new EventEmitter()
      let killed = false
      port.postMessage = (msg) => {
        queueMicrotask(() => {
          if (!killed) proc.emit('message', msg)
        })
      }
      proc.postMessage = (msg) => {
        queueMicrotask(() => {
          if (!killed) port.emit('message', { data: msg })
        })
      }
      proc.kill = () => {
        killed = true
        return true
      }
      new KbWorkerRuntime(port)
      return proc
    },
    remoteEmbed: async ({ texts }) => {
      const dims = activeDims
      if (embedDelayMs > 0) {
        await delay(embedDelayMs)
      }
      return texts.map((txt) => makeDeterministicVector(txt, dims))
    },
    requestTimeoutMs: 5000
  })

  try {
    mkdirSync(join(rootDir, '开发'), { recursive: true })
    writeFileSync(
      join(rootDir, '开发', 'doc1.md'),
      makeMd({
        title: '维度迁移测试一',
        space: '开发',
        summary: '第一篇用于测试 768d 到 1024d 迁移',
        sections: [{ heading: '章节一', body: '768 维旧向量需要在切换 1024 维模型时立即失效并清空。' }]
      }),
      'utf8'
    )
    writeFileSync(
      join(rootDir, '开发', 'doc2.md'),
      makeMd({
        title: '维度迁移测试二',
        space: '开发',
        summary: '第二篇用于制造并发重建切换窗口',
        sections: [{ heading: '章节二', body: '并发触发 reloadModel 时不应残留 Session disposed 或 HostBridgedEmbedder disposed 错误。' }]
      }),
      'utf8'
    )

    await client.start({
      rootDir,
      embeddingMode: 'ollama',
      embeddingModel: 'ollama:nomic-embed-text:latest@v1',
      dims: 768,
      debounceMs: 40
    })

    const ready768Deadline = Date.now() + 4000
    let st768 = null
    while (Date.now() < ready768Deadline) {
      const st = await client.getStatus()
      if (st.state === 'idle' && !st.needsRebuild && st.vectorCount >= 2) {
        st768 = st
        break
      }
      await delay(25)
    }
    assert.ok(st768, 'expected initial 768d indexing to complete')
    assert.equal(st768.dims, 768)

    // Switch from 768d -> 1024d with an async delay so we can overlap a second reloadModel mid-rebuild
    activeDims = 1024
    embedDelayMs = 45
    await client.reloadModel({
      embeddingMode: 'ollama',
      embeddingModel: 'ollama:qwen3-embedding:0.6b@v2',
      dims: 1024
    })
    const stMidSwitch = await client.getStatus()
    assert.equal(stMidSwitch.dims, 1024)
    assert.equal(stMidSwitch.vectorCount, 0, 'stale 768d vectors must be cleared immediately on dimension switch')
    assert.equal(stMidSwitch.error, undefined)

    await delay(15)
    // Overlap a second reload while the first rebuild has an embedder call in flight
    await client.reloadModel({
      embeddingMode: 'ollama',
      embeddingModel: 'ollama:qwen3-embedding:0.6b@v3',
      dims: 1024
    })

    const ready1024Deadline = Date.now() + 5000
    let st1024 = null
    while (Date.now() < ready1024Deadline) {
      const st = await client.getStatus()
      if (st.state === 'idle' && !st.needsRebuild && st.vectorCount >= 2) {
        st1024 = st
        break
      }
      await delay(30)
    }
    assert.ok(st1024, 'expected 1024d rebuild to finish cleanly')
    assert.equal(st1024.dims, 1024)
    assert.equal(st1024.error, undefined)

    const searchRes = await client.search({ query: '维度迁移测试' })
    assert.equal(searchRes.mode, 'hybrid')
    assert.ok(searchRes.hits.some((h) => h.path === '开发/doc1.md'))
  } finally {
    await client.dispose()
    rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
})
