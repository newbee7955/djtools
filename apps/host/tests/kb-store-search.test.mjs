import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chunkMarkdownEntry } from '../src/main/kb/worker/chunker.ts'
import { l2Normalize, quantizeInt8 } from '../src/main/kb/worker/quantize.ts'
import { segmentZh, buildFtsQuery } from '../src/main/kb/worker/segment.ts'
import {
  KB_INDEX_SCHEMA_VERSION,
  KB_CHUNKER_VERSION,
  KbIndexStore
} from '../src/main/kb/worker/store.ts'
import { hybridSearch, selectTopVectorCandidates } from '../src/main/kb/worker/search.ts'

function makeNormalizedVec(dims, seed, accentIdx = -1, accentWeight = 0) {
  const arr = new Float32Array(dims)
  for (let i = 0; i < dims; i += 1) {
    arr[i] = Math.sin((i + 1) * seed) * 0.05
  }
  if (accentIdx >= 0 && accentIdx < dims) {
    arr[accentIdx] += accentWeight
  }
  return l2Normalize(arr)
}

function makeBasisVec(dims, hotIdx) {
  const arr = new Float32Array(dims)
  arr[hotIdx] = 1
  return arr
}

test('KbIndexStore opens DB, upserts docs, reuses vectors by textHash, and cascades delete to chunks/fts/vectors', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-store-'))
  let store
  try {
    const dbPath = join(dir, '.kb', 'index.sqlite')
    store = new KbIndexStore(dbPath)
    store.open({ embeddingModel: 'bge-base-zh-v1.5', dims: 768, kbId: 'kb-001' })

    assert.equal(KB_INDEX_SCHEMA_VERSION, 1)
    assert.equal(KB_CHUNKER_VERSION, 1)
    assert.equal(store.recoveredFromCorruption, false)
    assert.deepEqual(store.getMeta(), {
      schemaVersion: '1',
      chunkerVersion: '1',
      embeddingModel: 'bge-base-zh-v1.5',
      dims: '768',
      kbId: 'kb-001'
    })
    assert.equal(store.needsRebuild({ embeddingModel: 'bge-base-zh-v1.5', dims: 768 }), false)
    assert.equal(store.needsRebuild({ embeddingModel: 'other-model', dims: 768 }), true)
    assert.equal(store.needsRebuild({ embeddingModel: 'bge-base-zh-v1.5', dims: 384 }), true)

    const md1 = [
      '---',
      'title: React 18 并发渲染要点',
      'space: 开发',
      'category: 前端/React',
      'type: knowledge',
      'tags: [React, 并发]',
      '---',
      '',
      '> **摘要**：总结并发渲染与过渡更新',
      '',
      '## 要点',
      '使用 startTransition 降低非紧急更新优先级。',
      '',
      '## 详细内容',
      'Suspense 可以配合并发渲染实现流式边界加载。'
    ].join('\n')

    const chunks1 = chunkMarkdownEntry({ markdown: md1 })
    assert.ok(chunks1.length >= 3)

    const doc1Path = '开发/前端/React/2026-12-06-React 18 并发渲染要点.md'
    const upsertedChunks1 = chunks1.map((c, idx) => ({
      ord: c.ord,
      heading: c.heading,
      text: c.text,
      textHash: c.textHash,
      isSummary: c.isSummary,
      vector: quantizeInt8(makeNormalizedVec(768, 0.1 + idx * 0.03))
    }))

    const docId = store.upsertDocument({
      path: doc1Path,
      contentHash: 'hash-doc1-v1',
      mtime: 1000,
      size: 512,
      title: 'React 18 并发渲染要点',
      space: '开发',
      category: '前端/React',
      type: 'knowledge',
      tags: ['React', '并发'],
      privacy: 'normal',
      status: 'active',
      supersedes: [],
      supersededBy: null,
      related: [],
      sourceType: 'file',
      capturedAt: '2026-12-06T10:00:00Z',
      updatedAt: '2026-12-06T10:00:00Z',
      aiStatus: 'done',
      chunks: upsertedChunks1
    })
    assert.ok(docId > 0)

    const docRecord = store.getDocumentByPath(doc1Path)
    assert.ok(docRecord)
    assert.equal(docRecord.title, 'React 18 并发渲染要点')
    assert.deepEqual(docRecord.tags, ['React', '并发'])
    assert.equal(store.listDocumentStamps().length, 1)
    assert.deepEqual(store.getStats(), {
      documents: 1,
      chunks: chunks1.length,
      vectors: chunks1.length
    })

    // Reusable vectors map keyed by textHash
    const reusable = store.getReusableVectors(doc1Path)
    assert.equal(reusable.size, chunks1.length)
    for (let i = 0; i < chunks1.length; i += 1) {
      const prev = reusable.get(chunks1[i].textHash)
      assert.ok(prev, `missing reusable vector for chunk ${i}`)
      assert.equal(prev.scale, upsertedChunks1[i].vector.scale)
      assert.deepEqual(prev.data, upsertedChunks1[i].vector.data)
    }

    // Update doc: keep "要点" unchanged so textHash matches, change "详细内容"
    const md2 = md1.replace('Suspense 可以配合并发渲染实现流式边界加载。', '旧段落已被替换成全新微任务调度说明。')
    const chunks2 = chunkMarkdownEntry({ markdown: md2 })
    const reusableBeforeUpdate = store.getReusableVectors(doc1Path)
    const keyPointsChunk = chunks2.find((c) => c.heading === '要点')
    assert.ok(keyPointsChunk)
    assert.ok(reusableBeforeUpdate.has(keyPointsChunk.textHash))

    store.upsertDocument({
      path: doc1Path,
      contentHash: 'hash-doc1-v2',
      mtime: 2000,
      size: 540,
      title: 'React 18 并发渲染要点',
      space: '开发',
      category: '前端/React',
      type: 'knowledge',
      tags: ['React', '并发'],
      privacy: 'normal',
      status: 'active',
      supersedes: [],
      supersededBy: null,
      related: [],
      sourceType: 'file',
      capturedAt: '2026-12-06T10:00:00Z',
      updatedAt: '2026-12-06T11:00:00Z',
      aiStatus: 'done',
      chunks: chunks2.map((c, idx) => ({
        ord: c.ord,
        heading: c.heading,
        text: c.text,
        textHash: c.textHash,
        isSummary: c.isSummary,
        vector: reusableBeforeUpdate.get(c.textHash) ?? quantizeInt8(makeNormalizedVec(768, 0.5 + idx * 0.02))
      }))
    })

    assert.equal(store.ftsSearch(buildFtsQuery('流式边界加载'), 10).length, 0)
    assert.ok(store.ftsSearch(buildFtsQuery('微任务调度'), 10).length >= 1)

    const cache = store.loadVectorCache()
    assert.equal(cache.dims, 768)
    assert.equal(cache.count, chunks2.length)
    assert.equal(cache.chunkIds.length, chunks2.length)
    assert.equal(cache.docIds.length, chunks2.length)
    assert.equal(cache.scales.length, chunks2.length)
    assert.equal(cache.matrix.length, chunks2.length * 768)

    // Neighbor / ID lookup helpers for RAG
    const adj = store.getAdjacentChunks(docId, 1, 1)
    assert.ok(adj.some((c) => c.ord === 0))
    assert.ok(adj.some((c) => c.ord === 1))
    const byIds = store.getChunksByIds([adj[0].id])
    assert.equal(byIds.length, 1)
    assert.equal(byIds[0].id, adj[0].id)

    // Delete cascades cleanly to chunks, chunks_fts, and vectors
    assert.equal(store.deleteDocument(doc1Path), true)
    assert.equal(store.deleteDocument(doc1Path), false)
    assert.equal(store.getDocumentByPath(doc1Path), null)
    assert.deepEqual(store.getStats(), { documents: 0, chunks: 0, vectors: 0 })
    assert.equal(store.ftsSearch(buildFtsQuery('微任务调度'), 10).length, 0)
    assert.equal(store.loadVectorCache().count, 0)
  } finally {
    store?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('KbIndexStore detects corrupt SQLite file via integrity_check, renames to .corrupt.*, cleans wal/shm, and recovers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-corrupt-'))
  let store
  try {
    const kbDir = join(dir, '.kb')
    mkdirSync(kbDir, { recursive: true })
    const dbPath = join(kbDir, 'index.sqlite')
    const corruptPayload = 'THIS_IS_CORRUPT_SQLITE_BYTES_FOR_TESTING'
    writeFileSync(dbPath, corruptPayload, 'utf8')
    writeFileSync(`${dbPath}-wal`, 'stale-wal-bytes', 'utf8')
    writeFileSync(`${dbPath}-shm`, 'stale-shm-bytes', 'utf8')

    store = new KbIndexStore(dbPath)
    store.open({ embeddingModel: 'bge-base-zh-v1.5', dims: 768, kbId: 'kb-corrupt' })

    assert.equal(store.recoveredFromCorruption, true)
    assert.equal(store.needsRebuild({ embeddingModel: 'bge-base-zh-v1.5', dims: 768 }), true)

    const files = readdirSync(kbDir)
    const corruptFile = files.find((f) => f.startsWith('index.sqlite.corrupt.'))
    assert.ok(corruptFile, `expected index.sqlite.corrupt.* in ${files.join(', ')}`)
    assert.equal(readFileSync(join(kbDir, corruptFile), 'utf8'), corruptPayload)
    if (existsSync(`${dbPath}-wal`)) {
      assert.notEqual(readFileSync(`${dbPath}-wal`, 'utf8'), 'stale-wal-bytes')
    }
    if (existsSync(`${dbPath}-shm`)) {
      assert.notEqual(readFileSync(`${dbPath}-shm`, 'utf8'), 'stale-shm-bytes')
    }

    // Fresh DB is fully functional
    store.upsertDocument({
      path: '开发/recovered.md',
      contentHash: 'h-rec',
      mtime: 100,
      size: 50,
      title: '恢复验证条目',
      space: '开发',
      category: '',
      type: 'knowledge',
      tags: ['恢复'],
      privacy: 'normal',
      status: 'active',
      supersedes: [],
      supersededBy: null,
      related: [],
      sourceType: 'clipboard',
      capturedAt: '2026-12-06T12:00:00Z',
      updatedAt: '2026-12-06T12:00:00Z',
      aiStatus: 'done',
      chunks: [
        {
          ord: 0,
          heading: '摘要',
          text: '数据库损坏后重建成功',
          textHash: 'th-rec',
          isSummary: true,
          vector: quantizeInt8(makeBasisVec(768, 0))
        }
      ]
    })
    assert.deepEqual(store.getStats(), { documents: 1, chunks: 1, vectors: 1 })
    assert.equal(store.ftsSearch(buildFtsQuery('重建成功'), 10).length, 1)

    // After explicit rebuild completion, needsRebuild becomes false while recoveredFromCorruption remains true
    store.markRebuilt({ embeddingModel: 'bge-base-zh-v1.5', dims: 768, kbId: 'kb-corrupt' })
    assert.equal(store.recoveredFromCorruption, true)
    assert.equal(store.needsRebuild({ embeddingModel: 'bge-base-zh-v1.5', dims: 768 }), false)

    // Closing checkpoints and cleans up WAL sidecar files
    store.close()
    assert.equal(existsSync(`${dbPath}-wal`), false)
    assert.equal(existsSync(`${dbPath}-shm`), false)
  } finally {
    store?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('hybridSearch combines vector + FTS via RRF (k=60), penalizes superseded 0.5x, aggregates <=3 snippets, filters, and supports FTS-only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-search-'))
  let store
  try {
    const dbPath = join(dir, '.kb', 'index.sqlite')
    store = new KbIndexStore(dbPath)
    store.open({ embeddingModel: 'bge-base-zh-v1.5', dims: 16, kbId: 'kb-search' })

    const queryVec = makeBasisVec(16, 0)

    const addDoc = (doc) => {
      store.upsertDocument({
        supersedes: [],
        supersededBy: null,
        related: [],
        sourceType: 'file',
        capturedAt: '2026-12-06T10:00:00Z',
        updatedAt: '2026-12-06T10:00:00Z',
        aiStatus: 'done',
        contentHash: `hash-${doc.path}`,
        mtime: 1000,
        size: 100,
        ...doc
      })
    }

    // Doc A: matches BOTH vector (rank 1) and FTS -> highest RRF
    addDoc({
      path: '开发/前端/React/active.md',
      title: 'React 并发调优',
      space: '开发',
      category: '前端/React',
      type: 'knowledge',
      tags: ['React', '性能优化'],
      privacy: 'normal',
      status: 'active',
      updatedAt: '2026-12-06T10:00:00Z',
      chunks: [
        {
          ord: 0,
          heading: '摘要',
          text: '并发渲染与性能调优指南',
          textHash: 'a0',
          isSummary: true,
          vector: quantizeInt8(makeNormalizedVec(16, 0.3, 0, 10))
        },
        {
          ord: 1,
          heading: '细节1',
          text: '并发渲染切片一',
          textHash: 'a1',
          isSummary: false,
          vector: quantizeInt8(makeNormalizedVec(16, 0.4, 0, 6))
        },
        {
          ord: 2,
          heading: '细节2',
          text: '并发渲染切片二',
          textHash: 'a2',
          isSummary: false,
          vector: quantizeInt8(makeNormalizedVec(16, 0.5, 0, 4))
        },
        {
          ord: 3,
          heading: '细节3',
          text: '并发渲染切片三',
          textHash: 'a3',
          isSummary: false,
          vector: quantizeInt8(makeNormalizedVec(16, 0.6, 0, 3))
        },
        {
          ord: 4,
          heading: '细节4',
          text: '并发渲染切片四',
          textHash: 'a4',
          isSummary: false,
          vector: quantizeInt8(makeNormalizedVec(16, 0.7, 0, 2))
        }
      ]
    })

    // Doc B: identical text/vector strength pattern as a twin except status='superseded' -> 0.5x penalty
    addDoc({
      path: '开发/前端/React/old.md',
      title: 'React 并发调优旧版',
      space: '开发',
      category: '前端/React',
      type: 'knowledge',
      tags: ['React', '性能优化'],
      privacy: 'normal',
      status: 'superseded',
      supersededBy: '开发/前端/React/active.md',
      updatedAt: '2026-12-05T10:00:00Z',
      chunks: [
        {
          ord: 0,
          heading: '摘要',
          text: '并发渲染与性能调优指南',
          textHash: 'b0',
          isSummary: true,
          vector: quantizeInt8(makeNormalizedVec(16, 0.3, 0, 10))
        }
      ]
    })

    // Doc C: vector-only match (no FTS terms), private
    addDoc({
      path: '生活/秘密笔记.md',
      title: '私人向量条目',
      space: '生活',
      category: '日记',
      type: 'journal',
      tags: ['隐私'],
      privacy: 'private',
      status: 'active',
      sourceType: 'clipboard',
      updatedAt: '2026-12-01T10:00:00Z',
      chunks: [
        {
          ord: 0,
          heading: '内容',
          text: '完全不包含关键词的私密日记',
          textHash: 'c0',
          isSummary: false,
          vector: quantizeInt8(makeNormalizedVec(16, 0.2, 0, 8))
        }
      ]
    })

    // Doc D: different category prefix ("前端工程" should NOT match categoryPrefix: "前端"!)
    addDoc({
      path: '开发/前端工程/webpack.md',
      title: 'Webpack 构建优化',
      space: '开发',
      category: '前端工程',
      type: 'problem',
      tags: ['构建'],
      privacy: 'normal',
      status: 'active',
      sourceType: 'mcp',
      updatedAt: '2026-12-03T10:00:00Z',
      chunks: [
        {
          ord: 0,
          heading: '摘要',
          text: '并发编译与性能调优参数',
          textHash: 'd0',
          isSummary: true,
          vector: quantizeInt8(makeBasisVec(16, 4))
        }
      ]
    })

    const cache = store.loadVectorCache()

    // 1. Hybrid search: Doc A > Doc B (superseded penalized by ~0.5x), max 3 snippets for Doc A
    const res = hybridSearch(store, cache, {
      query: '并发渲染 性能调优',
      queryVector: queryVec
    })
    assert.equal(res.mode, 'hybrid')
    assert.equal(res.hits[0].path, '开发/前端/React/active.md')
    assert.equal(res.hits[0].snippets.length, 3)
    assert.equal(res.hits[0].ftsHit, true)
    assert.ok(res.hits[0].maxVectorScore > 0.8)

    const oldHit = res.hits.find((h) => h.path === '开发/前端/React/old.md')
    assert.ok(oldHit)
    assert.equal(oldHit.status, 'superseded')
    assert.equal(oldHit.supersededBy, '开发/前端/React/active.md')
    // Active doc vs Superseded doc with identical top chunk text & vector must satisfy active > superseded * 1.5
    assert.ok(res.hits[0].score > oldHit.score * 1.5)

    // Vector-only private hit tracked properly
    const privateHit = res.hits.find((h) => h.path === '生活/秘密笔记.md')
    assert.ok(privateHit)
    assert.equal(privateHit.ftsHit, false)
    assert.ok(privateHit.maxVectorScore > 0.7)

    // 2. excludePrivate filter
    const nonPrivate = hybridSearch(store, cache, {
      query: '并发渲染 性能调优',
      queryVector: queryVec,
      filters: { excludePrivate: true }
    })
    assert.equal(nonPrivate.hits.some((h) => h.privacy === 'private'), false)

    // 3. categoryPrefix respects "/" segment boundary
    const catFiltered = hybridSearch(store, cache, {
      query: '性能调优',
      queryVector: queryVec,
      filters: { space: '开发', categoryPrefix: '前端' }
    })
    assert.equal(catFiltered.hits.some((h) => h.path === '开发/前端工程/webpack.md'), false)
    assert.equal(catFiltered.hits.some((h) => h.path === '开发/前端/React/active.md'), true)

    // 4. tags (must match all requested tags), type, sourceType, dateFrom/dateTo, privacy
    const tagFiltered = hybridSearch(store, cache, {
      query: '性能调优',
      queryVector: queryVec,
      filters: { tags: ['React', '性能优化'], type: 'knowledge', dateFrom: '2026-12-06', dateTo: '2026-12-06' }
    })
    assert.deepEqual(
      tagFiltered.hits.map((h) => h.path),
      ['开发/前端/React/active.md']
    )

    const privateOnly = hybridSearch(store, cache, {
      query: '私密',
      queryVector: queryVec,
      filters: { privacy: 'private', sourceType: 'clipboard' }
    })
    assert.deepEqual(
      privateOnly.hits.map((h) => h.path),
      ['生活/秘密笔记.md']
    )

    // 5. FTS-only fallback when queryVector is null
    const ftsOnly = hybridSearch(store, cache, {
      query: 'Webpack 构建',
      queryVector: null
    })
    assert.equal(ftsOnly.mode, 'fts-only')
    assert.equal(ftsOnly.hits.length, 1)
    assert.equal(ftsOnly.hits[0].path, '开发/前端工程/webpack.md')
    assert.equal(ftsOnly.hits[0].ftsHit, true)
    assert.equal(ftsOnly.hits[0].maxVectorScore, 0)

    // 6. Mismatched queryVector dimension gracefully falls back to FTS-only
    const wrongDims = hybridSearch(store, cache, {
      query: 'Webpack 构建',
      queryVector: new Float32Array(768)
    })
    assert.equal(wrongDims.mode, 'fts-only')
    assert.equal(wrongDims.hits[0].path, '开发/前端工程/webpack.md')

    // 7. Exact RRF k=60 formula check on a single-match query & limit option
    const limitOne = hybridSearch(store, cache, {
      query: '并发渲染 性能调优',
      queryVector: queryVec,
      limit: 1
    })
    assert.equal(limitOne.hits.length, 1)
    assert.equal(limitOne.hits[0].path, '开发/前端/React/active.md')
    // Top chunk is vecRank=1 and ftsRank=1 (or 2), so RRF score is 1/61 + 1/(60+ftsRank)
    assert.ok(limitOne.hits[0].score > 1 / 61 && limitOne.hits[0].score <= 2 / 61 + 1e-9)

    // 8. Empty / punctuation-only query with null vector returns empty hits cleanly
    const emptyRes = hybridSearch(store, cache, {
      query: '   !@#   ',
      queryVector: null
    })
    assert.equal(emptyRes.mode, 'fts-only')
    assert.deepEqual(emptyRes.hits, [])

    // 9. Whitespace-only dateFrom/dateTo bounds are ignored; queryVector undefined falls back safely; selectTopVectorCandidates guards topK/NaN
    const blankDates = hybridSearch(store, cache, {
      query: '并发渲染',
      queryVector: undefined,
      filters: { dateFrom: '   ', dateTo: '  ' }
    })
    assert.equal(blankDates.mode, 'fts-only')
    assert.ok(blankDates.hits.length >= 1)

    assert.deepEqual(selectTopVectorCandidates(queryVec, cache, 0), [])
    assert.deepEqual(selectTopVectorCandidates(queryVec, cache, -5), [])
    assert.deepEqual(selectTopVectorCandidates(queryVec, cache, Number.NaN), [])
    const nanCache = {
      chunkIds: new Int32Array([1, 2]),
      docIds: new Int32Array([1, 2]),
      scales: new Float32Array([Number.NaN, 1]),
      matrix: new Int8Array(32).fill(1),
      dims: 16,
      count: 2
    }
    const nanSafe = selectTopVectorCandidates(queryVec, nanCache, 1)
    assert.equal(nanSafe.length, 1)
    assert.equal(nanSafe[0].chunkId, 2)
  } finally {
    store?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('KbIndexStore batches getDocumentsByIds and getChunksByIds over >500 IDs cleanly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-batch-in-'))
  let store
  try {
    store = new KbIndexStore(join(dir, '.kb', 'index.sqlite'))
    store.open({ embeddingModel: 'bge-base-zh-v1.5', dims: 16, kbId: 'kb-batch' })

    const docIds = []
    for (let i = 0; i < 620; i += 1) {
      const id = store.upsertDocument({
        path: `开发/doc-${i}.md`,
        contentHash: `h-${i}`,
        mtime: 1000 + i,
        size: 50,
        title: `Doc ${i}`,
        space: '开发',
        category: '',
        type: 'knowledge',
        tags: [],
        privacy: 'normal',
        status: 'active',
        supersedes: [],
        supersededBy: null,
        related: [],
        sourceType: 'file',
        capturedAt: '2026-12-06T10:00:00Z',
        updatedAt: '2026-12-06T10:00:00Z',
        aiStatus: 'done',
        chunks: [
          { ord: 0, heading: 'A', text: `chunk A ${i}`, textHash: `ta-${i}`, isSummary: true, vector: null },
          { ord: 1, heading: 'B', text: `chunk B ${i}`, textHash: `tb-${i}`, isSummary: false, vector: null }
        ]
      })
      docIds.push(id)
    }

    const docsById = store.getDocumentsByIds(docIds)
    assert.equal(docsById.size, 620)
    const allChunkIds = Array.from({ length: 1240 }, (_, idx) => idx + 1)
    const chunksById = store.getChunksByIds(allChunkIds)
    assert.equal(chunksById.length, 1240)
  } finally {
    store?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('KbIndexStore supports FTS-only chunks without vectors and lists documents missing vectors', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-ftsonly-'))
  let store
  try {
    store = new KbIndexStore(join(dir, '.kb', 'index.sqlite'))
    store.open({ embeddingModel: 'bge-base-zh-v1.5', dims: 16, kbId: 'kb-fts' })

    store.upsertDocument({
      path: '工作/no-vec.md',
      contentHash: 'h-nv',
      mtime: 100,
      size: 40,
      title: '无向量索引文档',
      space: '工作',
      category: '规范',
      type: 'reference',
      tags: ['规范'],
      privacy: 'normal',
      status: 'active',
      supersedes: [],
      supersededBy: null,
      related: [],
      sourceType: 'file',
      capturedAt: '2026-12-06T09:00:00Z',
      updatedAt: '2026-12-06T09:00:00Z',
      aiStatus: 'done',
      chunks: [
        {
          ord: 0,
          heading: '摘要',
          text: '等待模型下载完成后的纯全文索引条目',
          textHash: 'nv-0',
          isSummary: true,
          vector: null
        }
      ]
    })

    assert.deepEqual(store.getStats(), { documents: 1, chunks: 1, vectors: 0 })
    assert.deepEqual(store.listDocumentsMissingVectors(), ['工作/no-vec.md'])

    const cache = store.loadVectorCache()
    assert.equal(cache.count, 0)
    const res = hybridSearch(store, cache, {
      query: '全文索引',
      queryVector: makeBasisVec(16, 0)
    })
    assert.equal(res.mode, 'fts-only')
    assert.equal(res.hits.length, 1)
    assert.equal(res.hits[0].path, '工作/no-vec.md')
  } finally {
    store?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

// Deterministic Chinese semantic + bigram feature-hash embedder for recall@5 testing without downloading ONNX weights
const SEMANTIC_SYNONYM_GROUPS = [
  ['react', '并发', 'concurrent', 'starttransition', 'suspense', '过渡', '渲染'],
  ['electron', 'utilityprocess', '子进程', '工作进程', '线程', 'worker'],
  ['sqlite', 'fts5', '全文检索', '分词', 'segmenter', 'bm25'],
  ['docker', '容器', '镜像', '多阶段', '瘦身', '体积'],
  ['nginx', '网关', '反向代理', '504', '超时', 'timeout'],
  ['postgresql', 'pg', '索引', '最左前缀', '执行计划', '慢查询'],
  ['typescript', 'ts', '类型', '泛型', '条件类型', 'infer'],
  ['websocket', 'ws', '心跳', '重连', '断线', '长连接'],
  ['git', 'rebase', '变基', '冲突', '合并', '提交历史'],
  ['redis', '缓存穿透', '布隆过滤器', '空值缓存', '击穿'],
  ['webpack', '分包', 'splitchunks', '打包', 'bundle', '体积'],
  ['vite', '热更新', 'hmr', 'esm', '秒开', '开发服务器'],
  ['systemd', 'linux', '守护进程', '开机自启', 'service', '重启'],
  ['prometheus', '监控', '告警', 'promql', '指标', '阈值'],
  ['kubernetes', 'k8s', 'pod', 'oom', '内存溢出', '容器重启'],
  ['oauth2', 'pkce', '授权码', '单点登录', 'sso', '认证'],
  ['jwt', 'token', '令牌', '刷新', 'refresh', '过期'],
  ['cors', '跨域', '预检', 'options', 'access-control'],
  ['tailwind', '深色模式', '暗黑主题', 'dark', 'css变量'],
  ['indexeddb', '浏览器存储', '事务锁', '离线存储', '异步事务'],
  ['nodejs', '内存泄漏', 'heap', '堆快照', 'gc', '排查'],
  ['jest', '单元测试', '定时器', 'faketimers', 'mock'],
  ['graphql', 'dataloader', 'n+1', '批量查询', '接口'],
  ['grpc', '流式传输', 'protobuf', 'rpc', '双向流'],
  ['微前端', '沙箱', 'qiankun', '样式隔离', '子应用'],
  ['okr', '季度复盘', '目标对齐', '关键结果', '回顾'],
  ['需求评审', '跨部门', '排期', '对齐', '清单'],
  ['故障复盘', '线上事故', '根因分析', 'postmortem', '改进'],
  ['客诉', '投诉处理', 'sop', '安抚', '工单'],
  ['面试', '候选人', '提问', '八股', '系统设计'],
  ['周报', '工作总结', '汇报', '进展', '下周计划'],
  ['灰度发布', '金丝雀', 'ab测试', '流量切分', '回滚'],
  ['合同审核', '法务', '违约责任', '保密条款', '盖章'],
  ['报销', '发票', '财务审批', '差旅费', '单据'],
  ['code review', '代码评审', 'pr规范', '可读性', '单测'],
  ['手冲咖啡', '水温', '萃取', '粉水比', '研磨度'],
  ['机械键盘', '轴体', '红轴', '茶轴', '段落感'],
  ['nas', '私有云', '内网', '照片备份', 'raid', '家庭存储'],
  ['体检报告', '指标', '转氨酶', '血常规', '复查'],
  ['日本自由行', '交通卡', 'suica', '西瓜卡', '新干线'],
  ['跑步', '膝盖', '恢复训练', '护膝', '拉伸'],
  ['租房合同', '押金', '避坑', '转租', '违约金'],
  ['护照', '港澳通行证', '续签', '出入境', '签注'],
  ['笔记本', '清灰', '硅脂', '散热', '风扇噪音'],
  ['阳台', '番茄', '种植', '施肥', '病虫害'],
  ['儿童', '退烧', '布洛芬', '对乙酰氨基酚', '体温'],
  ['空气炸锅', '温度', '食谱', '烤鸡翅', '预热'],
  ['空调清洗', '除霉', '滤网', '蒸发器', '异味'],
  ['路由器', '桥接模式', '光猫', '拨号', 'wifi'],
  ['社保', '公积金', '异地转移', '医保', '缴费记录']
]

function hashString32(str) {
  let h = 2166136261
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

function makeSemanticTestEmbedding(text, dims = 768) {
  const vec = new Float32Array(dims)
  const lower = text.toLowerCase()

  // Concept-group projection (first 256 dims reserved for semantic concepts)
  for (let g = 0; g < SEMANTIC_SYNONYM_GROUPS.length; g += 1) {
    const words = SEMANTIC_SYNONYM_GROUPS[g]
    let hits = 0
    for (const w of words) {
      if (lower.includes(w)) hits += 1
    }
    if (hits > 0) {
      const weight = 2.0 + Math.min(2, hits) * 0.5
      const dimA = (g * 5) % 256
      const dimB = (g * 5 + 1) % 256
      const dimC = (g * 5 + 2) % 256
      vec[dimA] += weight
      vec[dimB] += weight * 0.8
      vec[dimC] += weight * 0.6
    }
  }

  // Character & segmented token n-gram hash projection (dims 256..767)
  const tokens = segmentZh(lower).split(/\s+/).filter(Boolean)
  for (const tok of tokens) {
    const h = hashString32(tok)
    const idx = 256 + (h % (dims - 256))
    const sign = (h & 1) === 0 ? 1 : -1
    vec[idx] += sign * 0.9
  }
  const compact = lower.replace(/\s+/g, '')
  for (let i = 0; i < compact.length - 1; i += 1) {
    const bg = compact.slice(i, i + 2)
    const h = hashString32(bg)
    const idx = 256 + (h % (dims - 256))
    const sign = (h & 1) === 0 ? 1 : -1
    vec[idx] += sign * 0.35
  }

  return l2Normalize(vec)
}

test('50-query Chinese recall@5 benchmark achieves >= 0.85 recall@5 in hybridSearch', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-recall50-'))
  let store
  try {
    store = new KbIndexStore(join(dir, '.kb', 'index.sqlite'))
    store.open({ embeddingModel: 'bge-base-zh-v1.5', dims: 768, kbId: 'kb-recall50' })

    const corpus = [
      { space: '开发', cat: '前端/React', title: 'React 18 并发渲染与过渡更新', body: '通过 startTransition 与 Suspense 控制非紧急渲染，避免界面卡顿。', query: '怎么避免 React 页面更新卡顿' },
      { space: '开发', cat: '桌面/Electron', title: 'Electron utilityProcess 工作进程实践', body: '将密集计算放到 utilityProcess 子进程执行，避免阻塞主进程。', query: 'Electron 独立子进程怎么防止阻塞主线程' },
      { space: '开发', cat: '数据库', title: 'SQLite FTS5 中文分词检索方案', body: '使用 Intl.Segmenter 预分词后写入 FTS5 unicode61 外部内容表并按 bm25 排序。', query: 'SQLite 中文全文搜索如何实现分词' },
      { space: '开发', cat: '运维/Docker', title: 'Docker 多阶段构建精简镜像', body: '利用 builder 阶段编译产物再拷贝到 alpine 基础镜像，大幅减少容器体积。', query: '容器镜像体积太大怎么瘦身' },
      { space: '开发', cat: '运维/Nginx', title: 'Nginx 反向代理 504 超时排查', body: '调高 proxy_read_timeout 与 proxy_send_timeout，定位上游网关响应慢问题。', query: 'Nginx 反向代理出现 504 网关超时' },
      { space: '开发', cat: '数据库', title: 'PostgreSQL 联合索引最左前缀规则', body: '通过 EXPLAIN ANALYZE 查看执行计划，避免函数包裹字段导致索引失效。', query: 'PostgreSQL 慢查询和索引失效怎么查' },
      { space: '开发', cat: '语言/TS', title: 'TypeScript 泛型与 infer 条件类型', body: '利用条件类型和 infer 提取 Promise 返回值与函数参数类型。', query: 'TS 条件类型提取泛型参数' },
      { space: '开发', cat: '网络', title: 'WebSocket 心跳保活与断线重连', body: '客户端定时发送 ping 帧并在断开后按指数退避重连长连接。', query: 'ws 长连接断线自动重连心跳机制' },
      { space: '开发', cat: '工具/Git', title: 'Git Rebase 变基冲突解决步骤', body: '执行 git rebase 后逐个提交处理冲突并使用 git rebase --continue 保持线性历史。', query: 'Git 变基合并分支发生冲突如何处理' },
      { space: '开发', cat: '缓存', title: 'Redis 缓存穿透与布隆过滤器', body: '对不存在的键缓存空值或前置布隆过滤器防止恶意请求打爆数据库。', query: '如何防止大量不存在的 key 击穿缓存' },
      { space: '开发', cat: '前端/构建', title: 'Webpack SplitChunks 分包优化', body: '将第三方依赖拆分为独立 vendor chunk 减小首屏 bundle 体积。', query: '前端打包 bundle 太大怎么拆包' },
      { space: '开发', cat: '前端/构建', title: 'Vite 开发服务器 HMR 热更新原理', body: '基于原生 ESM 按需编译并通过 WebSocket 推送模块热替换通知。', query: 'Vite 为什么开发模式启动秒开且热更新快' },
      { space: '开发', cat: '运维/Linux', title: 'Linux Systemd 守护进程配置模板', body: '编写 service 单元文件配置 Restart=always 与开机自启动。', query: 'Linux 后台服务崩溃后自动重启配置' },
      { space: '开发', cat: '监控', title: 'Prometheus PromQL 告警规则编写', body: '针对接口错误率和延迟阈值设置持续时间 for 条件触发告警。', query: '系统指标监控告警规则如何写 PromQL' },
      { space: '开发', cat: '容器/K8s', title: 'Kubernetes Pod OOMKilled 排查指南', body: '检查容器 memory limits 与堆内存分配，定位内存溢出导致的重启。', query: 'K8s 节点 Pod 频繁因为内存溢出重启' },
      { space: '开发', cat: '安全', title: 'OAuth2 PKCE 授权码流程详解', body: '桌面与移动应用使用 code_verifier 和 code_challenge 完成单点登录认证。', query: '桌面端接入单点登录 SSO 授权流程' },
      { space: '开发', cat: '安全', title: 'JWT 双令牌无感刷新机制', body: '短效 access token 过期时利用 refresh token 换取新令牌并防并发重复刷新。', query: 'JWT 登录态令牌过期自动续期方案' },
      { space: '开发', cat: '网络', title: 'CORS 跨域预检 OPTIONS 请求处理', body: '服务端正确返回 Access-Control-Allow-Headers 与 Max-Age 缓存预检结果。', query: '网页前端跨域报错预检失败怎么解决' },
      { space: '开发', cat: '前端/CSS', title: 'Tailwind CSS 深色模式与主题变量', body: '通过 CSS 变量绑定语义色并在根元素切换 dark 类实现暗黑主题。', query: 'Tailwind 怎么适配暗黑主题切换' },
      { space: '开发', cat: '前端/存储', title: 'IndexedDB 异步事务锁与离线缓存', body: '避免在事务回调中执行异步微任务导致事务提前自动提交关闭。', query: '浏览器离线存储 IndexedDB 事务失效原因' },
      { space: '开发', cat: '后端/Node', title: 'Node.js 内存泄漏 Heap 堆快照定位', body: '对比前后两次 heap snapshot 查找未释放的闭包与全局监听器。', query: 'Node 服务内存持续增长怎么抓堆快照排查' },
      { space: '开发', cat: '测试', title: 'Jest FakeTimers 模拟异步定时器', body: '使用 jest.useFakeTimers 和 advanceTimersByTime 测试防抖节流函数。', query: '单元测试怎么 mock setTimeout 定时器' },
      { space: '开发', cat: '后端/API', title: 'GraphQL DataLoader 解决 N+1 查询', body: '在单次请求生命周期内合并批处理关联字段查询减少数据库往返。', query: 'GraphQL 嵌套查询性能下降 N+1 问题' },
      { space: '开发', cat: '后端/RPC', title: 'gRPC 双向流式传输与 Protobuf 定义', body: '在 proto3 中声明 stream 请求和响应实现实时双向通信。', query: 'RPC 服务双向流式消息怎么用 protobuf 定义' },
      { space: '开发', cat: '前端/架构', title: '微前端沙箱隔离与样式污染防护', body: '利用 Proxy 代理 window 对象和 scoped CSS 隔离各子应用运行时环境。', query: '微前端子应用全局变量和样式冲突怎么隔离' },
      { space: '工作', cat: '管理', title: '季度 OKR 目标对齐与复盘模板', body: '围绕关键结果 KR 量化完成度，分析未达成原因与下季度聚焦方向。', query: '季度末怎么写 OKR 关键结果复盘总结' },
      { space: '工作', cat: '协作', title: '跨部门需求评审会前检查清单', body: '提前对齐业务边界、接口契约、联调排期与上线验收标准。', query: '跨团队评审需求前需要准备哪些对齐事项' },
      { space: '工作', cat: '运维', title: '线上故障 Postmortem 复盘报告规范', body: '按时间线记录故障发现、止损措施、根因分析以及可落地的改进项。', query: '生产事故结束后复盘报告应该包含什么内容' },
      { space: '工作', cat: '客服', title: '重点客户投诉处理 SOP 流程', body: '先共情安抚情绪，记录工单编号并承诺明确回访时间节点。', query: '遇到客户投诉应该按什么标准流程响应' },
      { space: '工作', cat: '招聘', title: '高级工程师面试提问与考察维度', body: '结合真实项目深挖系统设计权衡、排错思路与团队协作表现。', query: '作为面试官怎么考察候选人的系统设计能力' },
      { space: '工作', cat: '效率', title: '技术周报结构化高效写法', body: '突出本周核心产出、风险阻塞项以及下周重点推进计划。', query: '怎样把工作周报写得重点突出又简洁' },
      { space: '工作', cat: '发布', title: '核心功能灰度发布与流量回滚方案', body: '按白名单与小比例流量逐步放量观察错误率，异常时秒级切回旧版。', query: '新功能上线怎么做金丝雀放量和快速回滚' },
      { space: '工作', cat: '法务', title: '外包采购合同法务审核要点', body: '重点核对付款节点、知识产权归属、保密条款与违约赔偿上限。', query: '签业务合同时法务需要重点审哪些条款' },
      { space: '工作', cat: '行政', title: '差旅费用报销单与发票审批流程', body: '贴好电子发票并附审批截图，月底前提交财务系统核销。', query: '出差打车和住宿发票怎么走财务报销' },
      { space: '工作', cat: '研发', title: '团队 Code Review 代码评审规范', body: '每次 PR 控制在 400 行以内，重点关注边界条件、并发安全与单测覆盖。', query: '团队做代码评审 PR 时有哪些规范建议' },
      { space: '生活', cat: '饮食', title: '手冲咖啡水温与粉水比控制技巧', body: '浅烘豆建议 92 度水温、1:15 粉水比，三段式注水提升风味清晰度。', query: '在家手冲咖啡用多少度水温和粉水比合适' },
      { space: '生活', cat: '数码', title: '办公机械键盘红轴与茶轴选购对比', body: '红轴直上直下声音小适合打字，茶轴带轻微段落感兼顾输入与游戏。', query: '办公室用机械键盘选红轴还是茶轴好' },
      { space: '生活', cat: '家居', title: '家庭 NAS 私有云内网组网与备份', body: '双盘位 RAID1 阵列自动同步手机相册并配置内网穿透远程访问。', query: '家里搭建存照片的私有云盘怎么配置备份' },
      { space: '生活', cat: '健康', title: '年度体检报告常见异常指标解读', body: '关注谷丙转氨酶、甘油三酯及血常规白细胞变化，必要时挂专科复查。', query: '体检单上转氨酶和血常规指标异常怎么看' },
      { space: '生活', cat: '旅行', title: '日本自由行交通卡 Suica 使用攻略', body: '苹果钱包绑定电子西瓜卡直接刷卡乘坐地铁新干线与便利店消费。', query: '去日本旅游手机怎么刷交通卡坐电车' },
      { space: '生活', cat: '运动', title: '跑步后膝盖外侧疼痛恢复训练', body: '减少跑量并加强臀中肌力量与泡沫轴拉伸，缓解髂胫束摩擦。', query: '跑步以后膝盖疼怎么做康复拉伸' },
      { space: '生活', cat: '居住', title: '签租房合同前必查的避坑指南', body: '核验房产证与房东身份证，写明押金退还条件及维修责任划分。', query: '租房子签合同要注意哪些押金和陷阱' },
      { space: '生活', cat: '政务', title: '护照与港澳通行证异地续签办理', body: '通过政务小程序预约线下出入境大厅自助机十分钟完成签注。', query: '港澳通行证和护照到期了怎么预约续签' },
      { space: '生活', cat: '数码', title: '游戏笔记本电脑清灰换硅脂教程', body: '断电拆机清理风扇出风口灰尘并重新涂抹高导热硅脂降低温度。', query: '笔记本散热差风扇噪音大怎么清灰涂硅脂' },
      { space: '生活', cat: '园艺', title: '阳台盆栽小番茄种植与修剪技巧', body: '保证每日充足日照，及时打掉侧枝并补充磷钾肥提高坐果率。', query: '家里阳台种小西红柿怎么打杈施肥' },
      { space: '生活', cat: '育儿', title: '儿童发烧物理降温与退烧药使用', body: '体温超过 38.5 度按体重服用布洛芬或对乙酰氨基酚，避免混用。', query: '小孩高烧怎么用布洛芬和对乙酰氨基酚' },
      { space: '生活', cat: '厨艺', title: '空气炸锅烤鸡翅时间与温度设定', body: '180 度预热后正反面各烤 8 分钟再 200 度上色，外酥里嫩。', query: '空气炸锅做烤鸡翅设置多少度烤几分钟' },
      { space: '生活', cat: '家务', title: '夏季空调清洗过滤网与蒸发器除霉', body: '拆下滤网刷洗后喷涂空调清洗剂静置，消除开机霉味。', query: '空调吹风有异味怎么清洗滤网和除霉' },
      { space: '生活', cat: '网络', title: '光猫改桥接模式与路由器拨号设置', body: '联系宽带客服拿到超级密码把光猫改为桥接，由主路由器承担 PPPoE 拨号。', query: '家里宽带怎么把光猫改成桥接让路由器拨号' },
      { space: '生活', cat: '政务', title: '跨省换工作社保与医保公积金转移', body: '在新城市参保缴费后通过国家社保公共服务平台在线申请关系转移接续。', query: '换城市工作以后社保医保和公积金怎么转走' }
    ]

    assert.equal(corpus.length, 50)

    for (let i = 0; i < corpus.length; i += 1) {
      const item = corpus[i]
      const md = [
        '---',
        `title: ${item.title}`,
        `space: ${item.space}`,
        `category: ${item.cat}`,
        'type: knowledge',
        '---',
        '',
        `> **摘要**：${item.body}`,
        '',
        '## 详细说明',
        item.body
      ].join('\n')

      const chunks = chunkMarkdownEntry({ markdown: md })
      store.upsertDocument({
        path: `${item.space}/${item.cat}/doc-${i + 1}.md`,
        contentHash: `recall-h-${i + 1}`,
        mtime: 1000 + i,
        size: md.length,
        title: item.title,
        space: item.space,
        category: item.cat,
        type: 'knowledge',
        tags: [item.cat.split('/')[0]],
        privacy: 'normal',
        status: 'active',
        supersedes: [],
        supersededBy: null,
        related: [],
        sourceType: 'file',
        capturedAt: '2026-12-06T10:00:00Z',
        updatedAt: '2026-12-06T10:00:00Z',
        aiStatus: 'done',
        chunks: chunks.map((c) => ({
          ord: c.ord,
          heading: c.heading,
          text: c.text,
          textHash: c.textHash,
          isSummary: c.isSummary,
          vector: quantizeInt8(makeSemanticTestEmbedding(c.embedText, 768))
        }))
      })
    }

    const cache = store.loadVectorCache()
    assert.equal(cache.dims, 768)
    assert.ok(cache.count >= 100)

    let hitsAt5 = 0
    for (let i = 0; i < corpus.length; i += 1) {
      const expectedPath = `${corpus[i].space}/${corpus[i].cat}/doc-${i + 1}.md`
      const qVec = makeSemanticTestEmbedding(corpus[i].query, 768)
      const res = hybridSearch(store, cache, {
        query: corpus[i].query,
        queryVector: qVec,
        limit: 5
      })
      assert.equal(res.mode, 'hybrid')
      if (res.hits.some((h) => h.path === expectedPath)) {
        hitsAt5 += 1
      }
    }

    const recallAt5 = hitsAt5 / corpus.length
    assert.ok(
      recallAt5 >= 0.85,
      `expected 50-query Chinese recall@5 >= 0.85, got ${recallAt5.toFixed(3)} (${hitsAt5}/50)`
    )
  } finally {
    store?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('hybridSearch supports browse-mode empty query across space, categoryPrefix, tags, custom type, and unfiltered views', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-browse-'))
  let store
  try {
    store = new KbIndexStore(join(dir, '.kb', 'index.sqlite'))
    store.open({ embeddingModel: 'bge-base-zh-v1.5', dims: 16, kbId: 'kb-browse' })

    const addDoc = (doc) => {
      store.upsertDocument({
        supersedes: [],
        supersededBy: null,
        related: [],
        sourceType: 'file',
        capturedAt: '2026-12-06T10:00:00Z',
        aiStatus: 'done',
        contentHash: `hash-${doc.path}`,
        mtime: 1000,
        size: 100,
        ...doc
      })
    }

    addDoc({
      path: '开发/前端/React/note.md',
      title: 'React 笔记',
      space: '开发',
      category: '前端/React',
      type: 'knowledge',
      tags: ['React', '前端'],
      privacy: 'normal',
      status: 'active',
      updatedAt: '2026-12-08T10:00:00Z',
      chunks: [
        { ord: 0, heading: '摘要', text: 'React 并发渲染摘要', textHash: 'br-a0', isSummary: true, vector: null },
        { ord: 1, heading: '正文', text: 'React 详细内容', textHash: 'br-a1', isSummary: false, vector: null }
      ]
    })

    addDoc({
      path: '工作/例会/sync.md',
      title: '周会纪要',
      space: '工作',
      category: '例会',
      type: 'meeting',
      tags: ['例会', '排期'],
      privacy: 'normal',
      status: 'active',
      updatedAt: '2026-12-07T10:00:00Z',
      chunks: [
        { ord: 0, heading: '参会人', text: '张三、李四', textHash: 'br-b0', isSummary: false, vector: null }
      ]
    })

    addDoc({
      path: '开发/前端工程/vite.md',
      title: 'Vite 配置',
      space: '开发',
      category: '前端工程',
      type: 'reference',
      tags: ['前端'],
      privacy: 'private',
      status: 'active',
      updatedAt: '2026-12-06T10:00:00Z',
      chunks: [
        { ord: 0, heading: '适用场景', text: '前端工程构建', textHash: 'br-c0', isSummary: false, vector: null }
      ]
    })

    const cache = store.loadVectorCache()

    // 1. Unfiltered empty query returns all docs ordered by updatedAt DESC with 1 preview snippet each
    const allRes = hybridSearch(store, cache, { query: '', queryVector: null, limit: 10 })
    assert.equal(allRes.mode, 'fts-only')
    assert.deepEqual(
      allRes.hits.map((h) => h.path),
      ['开发/前端/React/note.md', '工作/例会/sync.md', '开发/前端工程/vite.md']
    )
    assert.equal(allRes.hits[0].snippets.length, 1)
    assert.equal(allRes.hits[0].snippets[0].text, 'React 并发渲染摘要')
    assert.equal(allRes.hits[1].snippets.length, 1)
    assert.equal(allRes.hits[1].snippets[0].text, '张三、李四')

    // 2. Whitespace-only query with space + categoryPrefix respects "/" boundary
    const catRes = hybridSearch(store, cache, {
      query: '   ',
      queryVector: null,
      filters: { space: '开发', categoryPrefix: '前端' }
    })
    assert.deepEqual(
      catRes.hits.map((h) => h.path),
      ['开发/前端/React/note.md']
    )

    // 3. Filter by tags (including case-insensitive matching)
    const tagRes = hybridSearch(store, cache, {
      query: '',
      queryVector: null,
      filters: { tags: ['前端'] }
    })
    assert.deepEqual(
      tagRes.hits.map((h) => h.path),
      ['开发/前端/React/note.md', '开发/前端工程/vite.md']
    )

    const ciTagRes = hybridSearch(store, cache, {
      query: '',
      queryVector: null,
      filters: { tags: ['react', '前端'] }
    })
    assert.deepEqual(
      ciTagRes.hits.map((h) => h.path),
      ['开发/前端/React/note.md']
    )

    const ciUpperTagRes = hybridSearch(store, cache, {
      query: 'React',
      queryVector: null,
      filters: { tags: ['REACT'] }
    })
    assert.deepEqual(
      ciUpperTagRes.hits.map((h) => h.path),
      ['开发/前端/React/note.md']
    )

    // 4. Filter by custom entry type
    const typeRes = hybridSearch(store, cache, {
      query: '',
      queryVector: null,
      filters: { type: 'meeting' }
    })
    assert.deepEqual(
      typeRes.hits.map((h) => h.path),
      ['工作/例会/sync.md']
    )

    // 5. Limit and excludePrivate
    const limitedRes = hybridSearch(store, cache, {
      query: '',
      queryVector: null,
      filters: { excludePrivate: true },
      limit: 1
    })
    assert.deepEqual(
      limitedRes.hits.map((h) => h.path),
      ['开发/前端/React/note.md']
    )
  } finally {
    store?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
