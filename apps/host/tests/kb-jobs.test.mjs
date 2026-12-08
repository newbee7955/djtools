import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initKbDirectory } from '../src/main/kb/kb-config.ts'
import { KbJobManager } from '../src/main/kb/jobs.ts'

test('KbJobManager persists jobs, tracks SHA-256 duplicates, resumes pending jobs, and supports 24h undo', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-jobs-'))
  try {
    const root = join(dir, 'kb')
    await initKbDirectory(root, [{ name: '开发', defaultPrivacy: 'normal' }])
    const trashed = []
    const mgr = new KbJobManager(root, {
      trashItem: async (p) => {
        trashed.push(p)
      }
    })

    const job = await mgr.createJob({
      sourceType: 'clipboard',
      isImage: false,
      privacy: 'normal',
      payloadBytes: Buffer.from('hello world'),
      payloadExt: '.txt'
    })
    assert.equal(job.state, 'captured')
    assert.equal(existsSync(join(root, '.kb', 'jobs', `${job.id}.json`)), true)
    assert.equal((await mgr.readInboxPayload(job.id)).toString('utf8'), 'hello world')

    // Startup resume finds non-terminal job
    const resumable = await mgr.listResumableJobs()
    assert.equal(resumable.length, 1)
    assert.equal(resumable[0].id, job.id)

    // Register hash & mark written
    const mdAbs = join(root, '开发', '2026-12-06-hello.md')
    writeFileSync(mdAbs, '# hello', 'utf8')
    await mgr.registerContentHash('sha-abc', '开发/2026-12-06-hello.md', 'hello')
    assert.deepEqual(await mgr.findDuplicateBySha256('sha-abc'), {
      path: '开发/2026-12-06-hello.md',
      title: 'hello'
    })

    await mgr.updateJob(job.id, {
      state: 'written',
      contentSha256: 'sha-abc',
      writtenPath: '开发/2026-12-06-hello.md',
      writtenAt: Date.now()
    })

    // Undo within 24h trashes file & removes hash entry
    const undone = await mgr.undoJob(job.id)
    assert.equal(undone.state, 'reverted')
    assert.equal(trashed.length, 1)
    assert.equal(await mgr.findDuplicateBySha256('sha-abc'), null)

    // Undo after 24h is rejected
    const oldJob = await mgr.createJob({ sourceType: 'clipboard', isImage: false, privacy: 'normal' })
    await mgr.updateJob(oldJob.id, {
      state: 'written',
      writtenPath: '开发/old.md',
      writtenAt: Date.now() - 25 * 60 * 60 * 1000
    })
    await assert.rejects(mgr.undoJob(oldJob.id), /超过 24 小时/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('KbJobManager cancels pre-confirm jobs without trashing and cleans up inbox payload', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-jobs-cancel-'))
  try {
    const root = join(dir, 'kb')
    await initKbDirectory(root, [{ name: '开发', defaultPrivacy: 'normal' }])
    const trashed = []
    const mgr = new KbJobManager(root, {
      trashItem: async (p) => {
        trashed.push(p)
      }
    })

    for (const state of ['captured', 'extracted', 'classified', 'awaiting_confirm']) {
      const job = await mgr.createJob({
        sourceType: 'file',
        sourceName: 'note.txt',
        isImage: false,
        privacy: 'normal',
        payloadBytes: Buffer.from(`payload-${state}`),
        payloadExt: '.txt'
      })
      if (state !== 'captured') {
        await mgr.updateJob(job.id, { state })
      }
      const canceled = await mgr.undoJob(job.id)
      assert.equal(canceled.state, 'canceled')
      assert.equal(existsSync(join(root, '.kb', 'inbox', job.id)), false)
      await assert.rejects(mgr.readInboxPayload(job.id))
    }
    assert.equal(trashed.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('KbJobManager handles indexed 24h undo, non-undoable states, and path traversal guard', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-jobs-undo-states-'))
  try {
    const root = join(dir, 'kb')
    await initKbDirectory(root, [{ name: '工作', defaultPrivacy: 'normal' }])
    const trashed = []
    const mgr = new KbJobManager(root, {
      trashItem: async (p) => {
        trashed.push(p)
      }
    })

    const indexedJob = await mgr.createJob({ sourceType: 'mcp', isImage: false, privacy: 'normal' })
    const noteAbs = join(root, '工作', 'indexed.md')
    writeFileSync(noteAbs, '# indexed', 'utf8')
    await mgr.registerContentHash('sha-idx', '工作/indexed.md', 'indexed')
    await mgr.updateJob(indexedJob.id, {
      state: 'indexed',
      contentSha256: 'sha-idx',
      writtenPath: '工作/indexed.md',
      writtenAt: Date.now()
    })

    const reverted = await mgr.undoJob(indexedJob.id)
    assert.equal(reverted.state, 'reverted')
    assert.equal(trashed.length, 1)
    assert.equal(await mgr.findDuplicateBySha256('sha-idx'), null)

    // Non-undoable states
    for (const badState of ['confirmed', 'failed', 'canceled', 'reverted']) {
      const j = await mgr.createJob({ sourceType: 'clipboard', isImage: false, privacy: 'normal' })
      await mgr.updateJob(j.id, { state: badState })
      await assert.rejects(mgr.undoJob(j.id), /不可撤销/)
    }

    // Traversal writtenPath rejected by workspaceChild
    const badPathJob = await mgr.createJob({ sourceType: 'clipboard', isImage: false, privacy: 'normal' })
    await mgr.updateJob(badPathJob.id, {
      state: 'written',
      writtenPath: '../outside.md',
      writtenAt: Date.now()
    })
    await assert.rejects(mgr.undoJob(badPathJob.id), /无效的工作区相对路径/)

    // Invalid jobId rejected in getJob and updateJob
    await assert.rejects(mgr.getJob('../evil'), /无效的任务 ID/)
    await assert.rejects(mgr.updateJob('../evil', { state: 'failed' }), /无效的任务 ID/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('KbJobManager serializes concurrent hash operations and filters terminal/corrupt jobs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-jobs-hash-'))
  try {
    const root = join(dir, 'kb')
    await initKbDirectory(root, [{ name: '开发', defaultPrivacy: 'normal' }])
    const mgr = new KbJobManager(root, { trashItem: async () => {} })

    // Concurrent hash registrations should all survive serialization
    await Promise.all([
      mgr.registerContentHash('h1', '开发/1.md', 'One'),
      mgr.registerContentHash('h2', '开发/2.md', 'Two'),
      mgr.registerContentHash('h3', '开发/3.md', 'Three')
    ])
    assert.deepEqual(await mgr.findDuplicateBySha256('h1'), { path: '开发/1.md', title: 'One' })
    assert.deepEqual(await mgr.findDuplicateBySha256('h2'), { path: '开发/2.md', title: 'Two' })
    assert.deepEqual(await mgr.findDuplicateBySha256('h3'), { path: '开发/3.md', title: 'Three' })

    await Promise.all([mgr.unregisterContentHash('h1'), mgr.unregisterContentHash('h3')])
    assert.equal(await mgr.findDuplicateBySha256('h1'), null)
    assert.deepEqual(await mgr.findDuplicateBySha256('h2'), { path: '开发/2.md', title: 'Two' })
    assert.equal(await mgr.findDuplicateBySha256('h3'), null)

    // unregisterContentHash with mismatched expectedPath must keep original mapping
    await mgr.unregisterContentHash('h2', '开发/duplicate-2.md')
    assert.deepEqual(await mgr.findDuplicateBySha256('h2'), { path: '开发/2.md', title: 'Two' })
    await mgr.unregisterContentHash('h2', '开发/2.md')
    assert.equal(await mgr.findDuplicateBySha256('h2'), null)

    // Write a corrupt job file to verify listJobs ignores it gracefully
    writeFileSync(join(root, '.kb', 'jobs', 'corrupt.json'), '{not-valid-json', 'utf8')
    const active = await mgr.createJob({ sourceType: 'clipboard', isImage: false, privacy: 'normal' })
    const failed = await mgr.createJob({ sourceType: 'clipboard', isImage: false, privacy: 'normal' })
    await mgr.updateJob(failed.id, { state: 'failed', error: 'boom' })

    const listed = await mgr.listJobs(1)
    assert.equal(listed.length, 1)

    const resumable = await mgr.listResumableJobs()
    assert.deepEqual(
      resumable.map((j) => j.id),
      [active.id]
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('KbJobManager computes retry backoff and schedules retries until exhausted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-jobs-retry-'))
  try {
    const root = join(dir, 'kb')
    await initKbDirectory(root, [{ name: '开发', defaultPrivacy: 'normal' }])
    const mgr = new KbJobManager(root, { trashItem: async () => {} })

    assert.equal(mgr.computeNextRetryDelayMs(0), 60_000)
    assert.equal(mgr.computeNextRetryDelayMs(1), 5 * 60_000)
    assert.equal(mgr.computeNextRetryDelayMs(2), 30 * 60_000)
    assert.equal(mgr.computeNextRetryDelayMs(3), null)

    const job = await mgr.createJob({ sourceType: 'file', isImage: false, privacy: 'normal' })
    const r1 = await mgr.scheduleRetry(job.id, 'err-1')
    assert.equal(r1.retryCount, 1)
    assert.equal(r1.error, 'err-1')
    assert.equal(typeof r1.nextRetryAt, 'number')
    assert.equal(r1.state, 'captured')

    const r2 = await mgr.scheduleRetry(job.id, 'err-2')
    assert.equal(r2.retryCount, 2)

    const r3 = await mgr.scheduleRetry(job.id, 'err-3')
    assert.equal(r3.retryCount, 3)

    const r4 = await mgr.scheduleRetry(job.id, 'err-final')
    assert.equal(r4.state, 'failed')
    assert.equal(r4.error, 'err-final')
    assert.equal(r4.nextRetryAt, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('KbJobManager.remapEntryPaths updates hashes.json and job records after category move', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-jobs-remap-'))
  try {
    const root = join(dir, 'kb')
    await initKbDirectory(root, [{ name: '开发', defaultPrivacy: 'normal' }])
    const mgr = new KbJobManager(root, { trashItem: async () => {} })

    await mgr.registerContentHash('sha-a', '开发/前端/a.md', '条目 A')
    await mgr.registerContentHash('sha-stay', '开发/后端/stay.md', '保持不变')

    const jobA = await mgr.createJob({ sourceType: 'clipboard', isImage: false, privacy: 'normal' })
    await mgr.updateJob(jobA.id, {
      state: 'written',
      writtenPath: '开发/前端/a.md',
      relationSnapshots: [
        {
          relativePath: '开发/前端/b.md',
          status: 'active',
          supersededBy: null,
          supersedes: [],
          related: []
        }
      ],
      writtenAt: Date.now()
    })

    const jobMerged = await mgr.createJob({ sourceType: 'clipboard', isImage: false, privacy: 'normal' })
    await mgr.updateJob(jobMerged.id, {
      state: 'written',
      writtenPath: '开发/前端/b.md',
      mergedIntoPath: '开发/前端/b.md',
      writtenAt: Date.now()
    })

    const movedMap = new Map([
      ['开发/前端/a.md', '开发/Web前端/a.md'],
      ['开发/前端/b.md', '开发/Web前端/b.md']
    ])
    await mgr.remapEntryPaths(movedMap)

    assert.deepEqual(await mgr.findDuplicateBySha256('sha-a'), { path: '开发/Web前端/a.md', title: '条目 A' })
    assert.deepEqual(await mgr.findDuplicateBySha256('sha-stay'), { path: '开发/后端/stay.md', title: '保持不变' })

    const updatedA = await mgr.getJob(jobA.id)
    assert.equal(updatedA?.writtenPath, '开发/Web前端/a.md')
    assert.equal(updatedA?.relationSnapshots?.[0]?.relativePath, '开发/Web前端/b.md')

    const updatedMerged = await mgr.getJob(jobMerged.id)
    assert.equal(updatedMerged?.writtenPath, '开发/Web前端/b.md')
    assert.equal(updatedMerged?.mergedIntoPath, '开发/Web前端/b.md')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
