import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { scanDriveDirectory, measurePathSize, scanRulesPhase } from '../src/main/services/disk-cleaner/scanner-core.ts'
import { runScanInWorker } from '../src/main/services/disk-cleaner/scanner-worker.ts'

test('scanDriveDirectory finds Top N large files, aggregates directory tree, skips junctions and OneDrive', async () => {
  const base = await mkdtemp(join(tmpdir(), 'dj-scan-'))
  try {
    const dirA = join(base, 'FolderA')
    const dirB = join(base, 'FolderB')
    const oneDrive = join(base, 'OneDrive')
    const external = join(base, 'ExternalTarget')
    await mkdir(dirA, { recursive: true })
    await mkdir(dirB, { recursive: true })
    await mkdir(oneDrive, { recursive: true })
    await mkdir(external, { recursive: true })

    // Create files of known sizes
    await writeFile(join(dirA, 'big1.bin'), Buffer.alloc(4096))
    await writeFile(join(dirA, 'archive.zip'), Buffer.alloc(3072))
    await mkdir(join(dirA, 'archive'), { recursive: true }) // sibling extracted dir!
    await writeFile(join(dirA, 'small.txt'), Buffer.alloc(100))
    await writeFile(join(dirB, 'big2.mp4'), Buffer.alloc(8192))
    await writeFile(join(oneDrive, 'cloud-huge.mp4'), Buffer.alloc(16384))
    await writeFile(join(external, 'outside.bin'), Buffer.alloc(32768))

    // Junction inside FolderA pointing to ExternalTarget (must NOT be followed!)
    await symlink(external, join(dirA, 'loop-link'), 'junction')

    const progressEvents = []
    const res = await scanDriveDirectory({
      rootDir: base,
      minFileBytes: 2048,
      maxLargeFiles: 2,
      maxTreeDepth: 3,
      skipRoots: [oneDrive, external],
      progressIntervalMs: 0,
      onProgress: (ev) => progressEvents.push(ev),
    })

    // Top 2 large files should be big2.mp4 (8192) and big1.bin (4096)
    assert.equal(res.largeFiles.length, 2)
    assert.equal(res.largeFiles[0].name, 'big2.mp4')
    assert.equal(res.largeFiles[0].sizeBytes, 8192)
    assert.equal(res.largeFiles[1].name, 'big1.bin')
    assert.equal(res.largeFiles[1].sizeBytes, 4096)

    // With maxLargeFiles: 10, verify archive.zip detects sibling extracted dir and OneDrive/junction are skipped
    const resAll = await scanDriveDirectory({
      rootDir: base,
      minFileBytes: 2048,
      maxLargeFiles: 10,
      maxTreeDepth: 3,
      skipRoots: [oneDrive, external],
    })
    const zip = resAll.largeFiles.find((f) => f.name === 'archive.zip')
    assert.ok(zip, 'archive.zip should be found')
    assert.equal(zip.hasSiblingExtractedDir, true)
    assert.equal(resAll.largeFiles.some((f) => f.name === 'cloud-huge.mp4'), false)
    assert.equal(resAll.largeFiles.some((f) => f.name === 'outside.bin'), false)

    // Directory tree aggregation matches FolderB (8192) > FolderA (4096+3072+100 = 7268)
    const nodeB = resAll.dirTree.find((n) => n.name === 'FolderB')
    const nodeA = resAll.dirTree.find((n) => n.name === 'FolderA')
    assert.equal(nodeB?.sizeBytes, 8192)
    assert.equal(nodeA?.sizeBytes, 4096 + 3072 + 100)
    assert.ok(progressEvents.length >= 1)

    // measurePathSize also skips junctions
    const measuredA = await measurePathSize(dirA)
    assert.equal(measuredA.sizeBytes, 4096 + 3072 + 100)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('scanDriveDirectory supports AbortSignal cancellation', async () => {
  const base = await mkdtemp(join(tmpdir(), 'dj-scan-abort-'))
  try {
    await writeFile(join(base, 'a.bin'), Buffer.alloc(1024))
    const ac = new AbortController()
    ac.abort()
    const res = await scanDriveDirectory({
      rootDir: base,
      minFileBytes: 1,
      signal: ac.signal,
    })
    assert.equal(res.cancelled, true)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('scanRulesPhase does not measure protected/guide rule paths (sizes stay 0, paths still matched)', async () => {
  const base = await mkdtemp(join(tmpdir(), 'dj-scan-phase1-'))
  try {
    await writeFile(join(base, 'huge.bin'), Buffer.alloc(8192))
    const rules = [
      {
        id: 'test.protected',
        name: '受保护项',
        category: 'system',
        paths: [base],
        risk: 'protected',
        clean: { kind: 'contents' },
        reason: '受保护测试规则',
      },
      {
        id: 'test.guide',
        name: '指引项',
        category: 'system',
        paths: [base],
        risk: 'migrate',
        clean: { kind: 'guide', steps: ['请按指引处理'] },
        reason: '指引型测试规则',
      },
      {
        id: 'test.safe',
        name: '安全项',
        category: 'system',
        paths: [base],
        risk: 'safe',
        clean: { kind: 'contents' },
        reason: '安全测试规则',
      },
    ]
    const { hits, matchedPathToRule } = await scanRulesPhase({ rules, env: {}, runningProcesses: new Set() })
    const byId = new Map(hits.map((h) => [h.id, h]))
    assert.equal(byId.get('test.protected')?.sizeBytes, 0)
    assert.equal(byId.get('test.protected')?.fileCount, 0)
    assert.equal(byId.get('test.guide')?.sizeBytes, 0)
    assert.equal(byId.get('test.safe')?.sizeBytes, 8192)
    // matchedPathToRule 仍须登记，供大文件归类使用
    assert.ok(matchedPathToRule.size >= 1)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('ARCHIVE_EXTS stays in sync between scanner-core, worker script and advisor', async () => {
  const coreSrc = await readFile(new URL('../src/main/services/disk-cleaner/scanner-core.ts', import.meta.url), 'utf8')
  const workerSrc = await readFile(new URL('../src/main/services/disk-cleaner/scanner-worker.ts', import.meta.url), 'utf8')
  const advisorSrc = await readFile(new URL('../src/main/services/disk-cleaner/advisor.ts', import.meta.url), 'utf8')
  const extract = (src) => {
    const m = /ARCHIVE_EXTS\s*=\s*new Set\(\[([^\]]+)\]\)/.exec(src)
    assert.ok(m, 'ARCHIVE_EXTS definition not found')
    return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]).sort()
  }
  const expected = extract(coreSrc)
  assert.deepEqual(extract(workerSrc), expected)
  assert.deepEqual(extract(advisorSrc), expected)
})

test('runScanInWorker executes scan off the main thread and returns same Top N + tree', async () => {
  const base = await mkdtemp(join(tmpdir(), 'dj-scan-worker-'))
  try {
    const sub = join(base, 'Data')
    await mkdir(sub, { recursive: true })
    await writeFile(join(sub, 'video.mp4'), Buffer.alloc(5000))
    await writeFile(join(sub, 'tiny.txt'), Buffer.alloc(20))

    const progress = []
    const handle = runScanInWorker(
      {
        rootDir: base,
        minFileBytes: 1000,
        maxLargeFiles: 20,
        maxTreeDepth: 3,
        skipRoots: [],
        progressIntervalMs: 10,
      },
      (ev) => progress.push(ev),
    )
    const res = await handle.promise
    assert.equal(res.cancelled, false)
    assert.equal(res.largeFiles.length, 1)
    assert.equal(res.largeFiles[0].name, 'video.mp4')
    assert.equal(res.largeFiles[0].sizeBytes, 5000)
    assert.equal(res.dirTree[0]?.name, 'Data')
    assert.equal(res.dirTree[0]?.sizeBytes, 5020)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('runScanInWorker cancel() terminates a long scan and resolves as cancelled', async () => {
  const base = await mkdtemp(join(tmpdir(), 'dj-scan-cancel-'))
  try {
    // 足够大的目录树让 worker 扫描耗时超过 cancel 的 300ms 优雅等待窗口
    for (let d = 0; d < 120; d++) {
      const dir = join(base, `dir-${d}`)
      await mkdir(dir, { recursive: true })
      for (let f = 0; f < 20; f++) {
        await writeFile(join(dir, `f-${f}.bin`), Buffer.alloc(2048))
      }
    }
    const handle = runScanInWorker({
      rootDir: base,
      minFileBytes: 1024,
      maxLargeFiles: 10,
      maxTreeDepth: 2,
      skipRoots: [],
      progressIntervalMs: 50,
    })
    await handle.cancel()
    const res = await handle.promise
    assert.equal(res.cancelled, true)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})
