import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { initKbDirectory } from '../src/main/kb/kb-config.ts'
import { parseEntryMarkdown, writeKbEntryAtomic } from '../src/main/kb/entry-writer.ts'
import { scanSourceSyncStatuses } from '../src/main/kb/source-sync.ts'
import { KbIndexCoordinator } from '../src/main/kb/worker/watcher.ts'
import {
  applySourceRemap,
  detectCloudSyncWarning,
  previewSourceRemap
} from '../src/main/kb/source-remap.ts'

function sha256Text(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function createCountingFakeEmbedder(dims = 64, modelId = 'fake-bge-migration-test') {
  const embedVector = (text) => {
    const vec = new Float32Array(dims)
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i)
      const slot = (code * 31 + i * 7) % dims
      vec[slot] += 1
    }
    // Guarantee non-zero vector
    vec[0] += 0.01
    let norm = 0
    for (let i = 0; i < dims; i += 1) norm += vec[i] * vec[i]
    norm = Math.sqrt(norm) || 1
    for (let i = 0; i < dims; i += 1) vec[i] /= norm
    return vec
  }

  const state = {
    embedDocCalls: 0,
    embedQueryCalls: 0,
    embeddedTexts: []
  }

  const embedder = {
    modelId,
    dims,
    async embedDocuments(texts) {
      state.embedDocCalls += 1
      state.embeddedTexts.push(...texts)
      return texts.map((t) => embedVector(t))
    },
    async embedQuery(query) {
      state.embedQueryCalls += 1
      return embedVector(query)
    },
    async dispose() {}
  }

  return { embedder, state }
}

test('Spec Section 14 Migration: copying KB reuses SQLite index with 0 embedding calls and incrementally re-embeds only changed chunks', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'dj-kb-migration-'))
  let coordA = null
  let coordB = null
  try {
    const dirA = join(tempRoot, 'machine-a-kb')
    const dirB = join(tempRoot, 'machine-b-kb')
    const spaces = [{ name: '开发', defaultPrivacy: 'normal' }]

    const metaA = await initKbDirectory(dirA, spaces)

    const entry1 = await writeKbEntryAtomic(dirA, {
      title: 'Kubernetes 网络策略排查指南',
      space: '开发',
      category: '运维',
      type: 'knowledge',
      tags: ['k8s', 'network'],
      privacy: 'normal',
      source: { type: 'clipboard', sha256: sha256Text('doc-1') },
      maxAttachmentBytes: 20 * 1024 * 1024,
      summary: '排查 Pod 之间 NetworkPolicy 阻断流量的步骤。',
      fields: {
        keyPoints: ['检查默认拒绝规则', '验证命名空间标签选择器'],
        details: 'Cilium 与 Calico 在处理 Ingress 与 Egress 规则时存在优先级差异，需要先确认命名空间标签。'
      },
      rawContent: '原始记录：kubectl describe networkpolicy -n prod 显示缺少 allow-dns 出口规则。',
      ai: { status: 'done', model: 'test-model' },
      capturedAt: '2026-12-07T01:00:00.000Z'
    })

    const entry2 = await writeKbEntryAtomic(dirA, {
      title: 'SQLite WAL 并发性能调优笔记',
      space: '开发',
      category: '数据库',
      type: 'knowledge',
      tags: ['sqlite', 'wal'],
      privacy: 'normal',
      source: { type: 'clipboard', sha256: sha256Text('doc-2') },
      maxAttachmentBytes: 20 * 1024 * 1024,
      summary: '开启 WAL 模式与 synchronous=NORMAL 提升本地索引读写吞吐。',
      fields: {
        keyPoints: ['开启 PRAGMA journal_mode = WAL', '合理控制 checkpoint 频率'],
        details: '在桌面端本地检索场景下，WAL 模式允许读操作与单写操作并行执行而不会互相阻塞。'
      },
      rawContent: '原始记录：压测 5 万条记录下 p95 查询耗时显著降低。',
      ai: { status: 'done', model: 'test-model' },
      capturedAt: '2026-12-07T02:00:00.000Z'
    })

    const entry3 = await writeKbEntryAtomic(dirA, {
      title: 'Electron 预加载安全隔离实践',
      space: '开发',
      category: '桌面端',
      type: 'knowledge',
      tags: ['electron', 'security'],
      privacy: 'normal',
      source: { type: 'clipboard', sha256: sha256Text('doc-3') },
      maxAttachmentBytes: 20 * 1024 * 1024,
      summary: '开启 contextIsolation 与 sandbox 并收敛 IPC 白名单。',
      fields: {
        keyPoints: ['禁用 nodeIntegration', '使用 contextBridge 暴露最小 API'],
        details: '所有来自渲染进程与插件 iframe 的文件路径参数都必须在主进程经过 workspaceChild 严格校验。'
      },
      rawContent: '原始记录：安全评审要求拒绝符号链接与 UNC 网络共享路径。',
      ai: { status: 'done', model: 'test-model' },
      capturedAt: '2026-12-07T03:00:00.000Z'
    })

    // 1. Initial index on dirA
    const fakeA = createCountingFakeEmbedder()
    coordA = new KbIndexCoordinator({
      rootDir: dirA,
      kbId: metaA.kbId,
      embedder: fakeA.embedder,
      watchEnabled: false
    })
    await coordA.start()

    assert.ok(fakeA.state.embedDocCalls >= 3, 'Initial indexing must compute embeddings for all 3 docs')
    assert.ok(fakeA.state.embeddedTexts.length >= 9, 'Multi-section entries should produce multiple chunks')
    const statsA = coordA.getStatus()
    assert.equal(statsA.docCount, 3)
    assert.equal(statsA.vectorCount, statsA.chunkCount)
    assert.ok(statsA.vectorCount > 0)

    await coordA.stop()
    coordA = null

    // 2. Copy entire KB folder (including .kb/index.sqlite & .kb/kb.json) to a brand-new dirB
    cpSync(dirA, dirB, { recursive: true })

    // Simulate mtime drift from cross-machine copy while file contents remain identical
    const futureDate = new Date(Date.now() + 60_000)
    utimesSync(join(dirB, entry1.relativePath), futureDate, futureDate)

    // 3. Open fresh KbIndexCoordinator on dirB with fresh counting embedder (simulating new machine / fresh userData)
    const fakeB = createCountingFakeEmbedder()
    coordB = new KbIndexCoordinator({
      rootDir: dirB,
      kbId: metaA.kbId,
      embedder: fakeB.embedder,
      watchEnabled: false
    })
    await coordB.start()

    // CRITICAL ASSERTION 1: 0 embedding recomputation on migrated KB!
    assert.equal(fakeB.state.embedDocCalls, 0, 'Migrated KB must reuse existing vectors with 0 embedDocuments calls')
    assert.equal(fakeB.state.embeddedTexts.length, 0)

    const statsB = coordB.getStatus()
    assert.equal(statsB.docCount, 3)
    assert.equal(statsB.vectorCount, statsA.vectorCount)

    // Verify all 3 migrated documents are immediately searchable
    const res1 = await coordB.search({ query: 'NetworkPolicy allow-dns' })
    assert.ok(res1.hits.some((h) => h.path === entry1.relativePath), 'Doc 1 should be searchable on dirB')

    const res2 = await coordB.search({ query: 'SQLite WAL checkpoint' })
    assert.ok(res2.hits.some((h) => h.path === entry2.relativePath), 'Doc 2 should be searchable on dirB')

    const res3 = await coordB.search({ query: 'Electron contextIsolation workspaceChild' })
    assert.ok(res3.hits.some((h) => h.path === entry3.relativePath), 'Doc 3 should be searchable on dirB')

    // 4. Modify ONLY 1 section (## 原文) of entry2 on dirB; keep ## 要点 and ## 详细内容 untouched
    const entry2PathB = join(dirB, entry2.relativePath)
    const originalMd2 = readFileSync(entry2PathB, 'utf8')
    const modifiedMd2 = originalMd2.replace(
      '原始记录：压测 5 万条记录下 p95 查询耗时显著降低。',
      '原始记录：新增迁移后增量更新验证令牌 QUARTZ_DELTA_9981，确认仅重算变更分块。'
    )
    assert.notEqual(modifiedMd2, originalMd2)
    writeFileSync(entry2PathB, modifiedMd2, 'utf8')

    // Count how many chunks entry2 has before re-scan
    const entry2DocBefore = coordB.getStore().getDocumentByPath(entry2.relativePath)
    assert.ok(entry2DocBefore)
    const entry2ChunksBefore = coordB.getStore().getAdjacentChunks(entry2DocBefore.id, 0, 20)
    assert.ok(entry2ChunksBefore.length >= 3, 'Entry 2 should have at least 3 chunks (summary + sections)')

    // Trigger incremental scan
    await coordB.scanAndSync({ wait: true })

    // CRITICAL ASSERTION 2: embedDocuments called ONLY once for the 1 modified entry, and ONLY for its changed chunk(s)!
    assert.equal(fakeB.state.embedDocCalls, 1, 'Only the 1 modified entry should invoke embedDocuments')
    assert.ok(
      fakeB.state.embeddedTexts.length > 0 && fakeB.state.embeddedTexts.length < entry2ChunksBefore.length,
      `Expected only changed chunks to be re-embedded (got ${fakeB.state.embeddedTexts.length} of ${entry2ChunksBefore.length})`
    )
    assert.ok(
      fakeB.state.embeddedTexts.every((text) => text.includes('QUARTZ_DELTA_9981')),
      'Only the modified chunk text should be sent to embedDocuments'
    )
    assert.ok(
      fakeB.state.embeddedTexts.every(
        (text) => !text.includes('Kubernetes') && !text.includes('Electron')
      ),
      'Unchanged entries must never be re-embedded'
    )

    // Verify new content is searchable
    const resUpdated = await coordB.search({ query: 'QUARTZ_DELTA_9981' })
    assert.ok(
      resUpdated.hits.some((h) => h.path === entry2.relativePath),
      'Updated section in entry 2 should be searchable after incremental scan'
    )
  } finally {
    if (coordA) await coordA.stop().catch(() => {})
    if (coordB) await coordB.stop().catch(() => {})
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('detectCloudSyncWarning detects common cloud-sync folders case-insensitively and ignores ordinary local paths', () => {
  const cloudPaths = [
    ['C:\\Users\\Admin\\OneDrive\\知识库', 'OneDrive'],
    ['C:\\Users\\Admin\\OneDrive - Contoso Corp\\KB', 'OneDrive - Contoso Corp'],
    ['D:\\onedrive\\notes', 'onedrive'],
    ['C:\\Users\\Admin\\Dropbox\\doujiao-kb', 'Dropbox'],
    ['C:\\Users\\Admin\\iCloudDrive\\KB', 'iCloudDrive'],
    ['C:\\Users\\Admin\\iCloud Drive\\KB', 'iCloud Drive'],
    ['D:\\Google Drive\\MyKB', 'Google Drive'],
    ['D:\\GoogleDrive\\MyKB', 'GoogleDrive'],
    ['E:\\百度网盘\\知识库', '百度网盘'],
    ['E:\\BaiduNetdisk\\知识库', 'BaiduNetdisk'],
    ['E:\\BaiduSyncdisk\\知识库', 'BaiduSyncdisk'],
    ['D:\\坚果云\\知识库', '坚果云'],
    ['D:\\Nutstore\\知识库', 'Nutstore'],
    ['D:\\Nextcloud\\kb', 'Nextcloud'],
    ['D:\\ownCloud\\kb', 'ownCloud'],
    ['D:\\Syncthing\\kb', 'Syncthing'],
    ['D:\\MEGA\\kb', 'MEGA'],
    ['D:\\Box Sync\\kb', 'Box Sync']
  ]

  for (const [samplePath, expectedFolder] of cloudPaths) {
    const warning = detectCloudSyncWarning(samplePath)
    assert.equal(typeof warning, 'string', `Expected cloud-sync warning for ${samplePath}`)
    assert.ok(warning.includes(expectedFolder), `Warning for ${samplePath} should mention ${expectedFolder}: ${warning}`)
    assert.ok(warning.includes('SQLite'), `Warning should mention SQLite index risk: ${warning}`)
  }

  const safePaths = [
    '',
    '   ',
    'C:\\Users\\Admin\\Documents\\豆角知识库',
    'D:\\notes\\kb',
    'D:\\projects\\mega-app\\kb',
    'D:\\workspace\\dropbox-tools\\kb',
    'D:\\archive\\onedrive_backup_export\\kb'
  ]

  for (const safePath of safePaths) {
    assert.equal(detectCloudSyncWarning(safePath), undefined, `Did not expect warning for local path: ${safePath}`)
  }
})

test('previewSourceRemap and applySourceRemap match strictly by size + SHA-256, reject decoys/unsafe paths, and restore synced state', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'dj-kb-remap-'))
  try {
    const kbDir = join(tempRoot, 'kb')
    const oldDir = join(tempRoot, 'old-sources')
    const newDir = join(tempRoot, 'new-sources')
    await initKbDirectory(kbDir, [{ name: '工作', defaultPrivacy: 'normal' }])
    mkdirSync(oldDir, { recursive: true })
    mkdirSync(join(newDir, 'sub'), { recursive: true })
    mkdirSync(join(newDir, '.git'), { recursive: true })
    mkdirSync(join(newDir, 'node_modules', 'pkg'), { recursive: true })
    mkdirSync(join(newDir, '.kb'), { recursive: true })

    // Create original source files in oldDir
    const contentA = 'Alpha design doc content — exact cryptographic match test 2026.\nLine 2.'
    const contentB = 'Bravo architecture notes — original content that will NOT be present in newDir.'
    const oldFileA = join(oldDir, 'a.txt')
    const oldFileB = join(oldDir, 'b.txt')
    writeFileSync(oldFileA, contentA, 'utf8')
    writeFileSync(oldFileB, contentB, 'utf8')

    const statA = lstatSync(oldFileA)
    const statB = lstatSync(oldFileB)
    const shaA = sha256Text(contentA)
    const shaB = sha256Text(contentB)

    const entryA = await writeKbEntryAtomic(kbDir, {
      title: '条目A源文件',
      space: '工作',
      category: '项目',
      type: 'reference',
      tags: ['alpha'],
      privacy: 'normal',
      source: {
        type: 'file',
        name: 'a.txt',
        path: oldFileA,
        size: statA.size,
        mtime: Math.round(statA.mtimeMs),
        mode: 'link',
        sha256: shaA
      },
      maxAttachmentBytes: 20 * 1024 * 1024,
      rawContent: contentA,
      ai: { status: 'done', model: 'test-model' },
      capturedAt: '2026-12-07T04:00:00.000Z'
    })

    const entryB = await writeKbEntryAtomic(kbDir, {
      title: '条目B源文件',
      space: '工作',
      category: '项目',
      type: 'reference',
      tags: ['bravo'],
      privacy: 'normal',
      source: {
        type: 'file',
        name: 'b.txt',
        path: oldFileB,
        size: statB.size,
        mtime: Math.round(statB.mtimeMs),
        mode: 'link',
        sha256: shaB
      },
      maxAttachmentBytes: 20 * 1024 * 1024,
      rawContent: contentB,
      ai: { status: 'done', model: 'test-model' },
      capturedAt: '2026-12-07T04:05:00.000Z'
    })

    // Entry C lacks valid sha256/size metadata
    const entryC = await writeKbEntryAtomic(kbDir, {
      title: '条目C缺少校验',
      space: '工作',
      category: '项目',
      type: 'reference',
      tags: ['legacy'],
      privacy: 'normal',
      source: {
        type: 'file',
        name: 'c.txt',
        path: join(oldDir, 'c.txt'),
        mode: 'link',
        sha256: 'short-invalid-hash'
      },
      maxAttachmentBytes: 20 * 1024 * 1024,
      rawContent: 'Legacy content without full hash',
      ai: { status: 'done', model: 'test-model' },
      capturedAt: '2026-12-07T04:10:00.000Z'
    })

    // Move a.txt to newDir/sub/a-renamed.txt (same exact bytes!)
    const movedFileA = join(newDir, 'sub', 'a-renamed.txt')
    writeFileSync(movedFileA, contentA, 'utf8')

    // Put a decoy b.txt in newDir with the SAME filename & SAME byte length, but DIFFERENT content!
    const decoyContentB = 'X' + contentB.slice(1)
    assert.equal(Buffer.byteLength(decoyContentB, 'utf8'), statB.size)
    assert.notEqual(sha256Text(decoyContentB), shaB)
    const decoyFileB = join(newDir, 'b.txt')
    writeFileSync(decoyFileB, decoyContentB, 'utf8')

    // Put a real copy of b.txt ONLY inside skipped directories (.git, node_modules, .kb) to verify they are ignored!
    writeFileSync(join(newDir, '.git', 'b-hidden.txt'), contentB, 'utf8')
    writeFileSync(join(newDir, 'node_modules', 'pkg', 'b-nm.txt'), contentB, 'utf8')
    writeFileSync(join(newDir, '.kb', 'b-kb.txt'), contentB, 'utf8')

    // Delete oldDir completely
    rmSync(oldDir, { recursive: true, force: true })

    // Verify scanSourceSyncStatuses reports all entries missing
    const beforeStatuses = await scanSourceSyncStatuses(kbDir)
    const beforeMap = new Map(beforeStatuses.map((s) => [s.relativePath, s]))
    assert.equal(beforeMap.get(entryA.relativePath)?.state, 'missing')
    assert.equal(beforeMap.get(entryB.relativePath)?.state, 'missing')
    assert.equal(beforeMap.get(entryC.relativePath)?.state, 'missing')

    // Run previewSourceRemap
    const preview = await previewSourceRemap(kbDir, newDir)
    assert.equal(preview.searchRoot, resolve(newDir))
    assert.equal(preview.truncated, false)
    assert.equal(preview.scannedFiles, 2) // Only sub/a-renamed.txt and b.txt; skipped .git/node_modules/.kb

    assert.equal(preview.matched.length, 1)
    assert.deepEqual(preview.matched[0], {
      relativePath: entryA.relativePath,
      title: '条目A源文件',
      oldSourcePath: oldFileA,
      newSourcePath: resolve(movedFileA),
      size: statA.size,
      sha256: shaA
    })

    const unmatchedByPath = new Map(preview.unmatched.map((u) => [u.relativePath, u]))
    assert.equal(unmatchedByPath.size, 2)
    assert.ok(unmatchedByPath.has(entryB.relativePath), 'Decoy b.txt with different hash must remain unmatched')
    assert.equal(unmatchedByPath.get(entryC.relativePath)?.reason, '缺少大小或 SHA-256 校验信息')

    // Prepare optional symlink test target
    const symlinkTarget = join(newDir, 'a-symlink.txt')
    let symlinkCreated = false
    try {
      symlinkSync(movedFileA, symlinkTarget)
      symlinkCreated = true
    } catch {
      symlinkCreated = false
    }

    // Apply remap: valid A + duplicate A + invalid decoy B + UNC path + protected path + optional symlink
    const updatedNotified = []
    const originalBodyA = parseEntryMarkdown(readFileSync(join(kbDir, entryA.relativePath), 'utf8')).body
    const mappingsToApply = [
      { relativePath: entryA.relativePath, newSourcePath: movedFileA },
      { relativePath: entryA.relativePath, newSourcePath: movedFileA }, // duplicate -> deduplicated
      { relativePath: entryB.relativePath, newSourcePath: decoyFileB }, // hash mismatch -> rejected
      { relativePath: entryC.relativePath, newSourcePath: '\\\\evil-server\\share\\c.txt' }, // UNC -> rejected
      { relativePath: '.kb/kb.json', newSourcePath: movedFileA }, // protected path -> rejected
      { relativePath: '.hidden/secret.md', newSourcePath: movedFileA }, // dot-segment -> rejected
      { relativePath: 'assets/copied.md', newSourcePath: movedFileA } // protected assets/ -> rejected
    ]

    const applyResult = await applySourceRemap(kbDir, mappingsToApply, {
      onEntryUpdated: (relPath) => updatedNotified.push(relPath)
    })

    assert.equal(applyResult.updatedCount, 1)
    assert.equal(applyResult.failedCount, 5)
    assert.equal(applyResult.items.length, 6) // deduplicated duplicate entryA
    assert.deepEqual(updatedNotified, [entryA.relativePath])

    const itemByPath = new Map(applyResult.items.map((item) => [item.relativePath, item]))
    assert.equal(itemByPath.get(entryA.relativePath)?.updated, true)
    assert.equal(itemByPath.get(entryA.relativePath)?.newSourcePath, resolve(movedFileA))
    assert.equal(itemByPath.get(entryB.relativePath)?.updated, false)
    assert.ok(itemByPath.get(entryB.relativePath)?.error)
    assert.equal(itemByPath.get(entryC.relativePath)?.updated, false)
    assert.ok(itemByPath.get(entryC.relativePath)?.error)
    assert.equal(itemByPath.get('.kb/kb.json')?.updated, false)
    assert.ok(itemByPath.get('.kb/kb.json')?.error)
    assert.equal(itemByPath.get('.hidden/secret.md')?.updated, false)
    assert.ok(itemByPath.get('.hidden/secret.md')?.error)
    assert.equal(itemByPath.get('assets/copied.md')?.updated, false)
    assert.ok(itemByPath.get('assets/copied.md')?.error)

    if (symlinkCreated) {
      const symResult = await applySourceRemap(kbDir, [
        { relativePath: entryA.relativePath, newSourcePath: symlinkTarget }
      ])
      assert.equal(symResult.updatedCount, 0)
      assert.equal(symResult.failedCount, 1)
      assert.equal(symResult.items[0].updated, false)
    }

    // Verify entryA front-matter was updated atomically while preserving body & other fields
    const parsedAfterA = parseEntryMarkdown(readFileSync(join(kbDir, entryA.relativePath), 'utf8'))
    assert.equal(parsedAfterA.frontMatter.source.path, resolve(movedFileA))
    assert.equal(parsedAfterA.frontMatter.source.mtime, Math.round(lstatSync(movedFileA).mtimeMs))
    assert.equal(parsedAfterA.frontMatter.source.sha256, shaA)
    assert.equal(parsedAfterA.frontMatter.source.size, statA.size)
    assert.equal(parsedAfterA.frontMatter.title, '条目A源文件')
    assert.deepEqual(parsedAfterA.frontMatter.tags, ['alpha'])
    assert.equal(parsedAfterA.body, originalBodyA)

    // Subsequent scanSourceSyncStatuses reports a.txt as synced and b.txt still missing
    const afterStatuses = await scanSourceSyncStatuses(kbDir)
    const afterMap = new Map(afterStatuses.map((s) => [s.relativePath, s]))
    assert.equal(afterMap.get(entryA.relativePath)?.state, 'synced')
    assert.equal(afterMap.get(entryB.relativePath)?.state, 'missing')
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('previewSourceRemap prefers matching filename among identical copies, enforces maxFiles cap, and rejects invalid searchRoot', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'dj-kb-remap-edge-'))
  try {
    const kbDir = join(tempRoot, 'kb')
    const oldDir = join(tempRoot, 'old')
    const newDir = join(tempRoot, 'new')
    await initKbDirectory(kbDir, [{ name: '工作', defaultPrivacy: 'normal' }])
    mkdirSync(oldDir, { recursive: true })
    mkdirSync(join(newDir, 'a-dir'), { recursive: true })
    mkdirSync(join(newDir, 'z-dir'), { recursive: true })

    const payload = 'Identical payload copied into two locations for filename preference test.'
    const origPath = join(oldDir, 'report.txt')
    writeFileSync(origPath, payload, 'utf8')
    const st = lstatSync(origPath)
    const sha = sha256Text(payload)

    const entry = await writeKbEntryAtomic(kbDir, {
      title: '报表文件',
      space: '工作',
      category: '',
      type: 'reference',
      tags: [],
      privacy: 'normal',
      source: {
        type: 'file',
        name: 'report.txt',
        path: origPath,
        size: st.size,
        mtime: Math.round(st.mtimeMs),
        mode: 'link',
        sha256: sha
      },
      maxAttachmentBytes: 20 * 1024 * 1024,
      rawContent: payload,
      ai: { status: 'done', model: 'test-model' },
      capturedAt: '2026-12-07T05:00:00.000Z'
    })

    rmSync(oldDir, { recursive: true, force: true })

    // Place a renamed copy alphabetically earlier, and exact filename copy in z-dir
    const renamedCopy = join(newDir, 'a-dir', '000-renamed.txt')
    const sameNameCopy = join(newDir, 'z-dir', 'report.txt')
    writeFileSync(renamedCopy, payload, 'utf8')
    writeFileSync(sameNameCopy, payload, 'utf8')

    // Filename preference check
    const preview = await previewSourceRemap(kbDir, newDir)
    assert.equal(preview.matched.length, 1)
    assert.equal(preview.matched[0].relativePath, entry.relativePath)
    assert.equal(preview.matched[0].newSourcePath, resolve(sameNameCopy))

    // Truncation cap check
    writeFileSync(join(newDir, 'extra-1.txt'), 'x1', 'utf8')
    writeFileSync(join(newDir, 'extra-2.txt'), 'x2', 'utf8')
    const capped = await previewSourceRemap(kbDir, newDir, { maxFiles: 2 })
    assert.equal(capped.truncated, true)
    assert.equal(capped.scannedFiles, 2)

    // Invalid searchRoot checks
    await assert.rejects(() => previewSourceRemap(kbDir, '\\\\server\\share\\docs'))
    await assert.rejects(() => previewSourceRemap(kbDir, '//server/share/docs'))
    await assert.rejects(() => previewSourceRemap(kbDir, 'relative/dir'))
    await assert.rejects(() => previewSourceRemap(kbDir, join(tempRoot, 'does-not-exist')))
    await assert.rejects(() => previewSourceRemap(kbDir, sameNameCopy)) // file, not dir
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})
