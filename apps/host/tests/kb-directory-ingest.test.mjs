import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  KB_RESERVED_INBOX_SPACE,
  MAX_DIRECTORY_INGEST_FILES,
  MAX_PARSE_FILE_BYTES
} from '../src/shared/kb.ts'
import {
  isSupportedKbIngestExtension,
  scanDirectoryForKbIngest
} from '../src/main/kb/directory-ingest.ts'
import { KbConfigStore, initKbDirectory } from '../src/main/kb/kb-config.ts'
import { KbJobManager } from '../src/main/kb/jobs.ts'
import { KbIngestPipeline } from '../src/main/kb/kb-ingest-pipeline.ts'
import { parseEntryMarkdown } from '../src/main/kb/entry-writer.ts'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
)

function sha256Of(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

test('isSupportedKbIngestExtension recognizes supported text/code/office/image extensions and rejects unsupported', () => {
  for (const ext of [
    '.txt', '.md', '.MD', 'markdown', '.json', '.csv', '.tsv', '.xml', '.yaml', '.yml',
    '.toml', '.ini', '.log', '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.py', '.java',
    '.go', '.rs', '.c', '.cpp', '.h', '.hpp', '.cs', '.rb', '.php', '.sh', '.ps1', '.sql',
    '.html', '.htm', '.css', '.scss', '.vue', '.svelte', '.pdf', '.docx', '.xlsx', '.xls',
    '.pptx', '.png', '.jpg', '.jpeg', '.webp', '.gif'
  ]) {
    assert.equal(isSupportedKbIngestExtension(ext), true, `expected ${ext} to be supported`)
  }
  for (const bad of ['', '.', '.exe', '.zip', '.dll', '.mp4', '.iso', '.bin']) {
    assert.equal(isSupportedKbIngestExtension(bad), false, `expected ${bad} to be unsupported`)
  }
  assert.equal(MAX_DIRECTORY_INGEST_FILES, 200)
})

test('scanDirectoryForKbIngest scans recursively, filters skipped dirs/hidden/symlinks/size/ext, detects duplicates, and truncates at maxFiles', async () => {
  const base = mkdtempSync(join(tmpdir(), 'dj-kb-dir-scan-'))
  try {
    const kbRoot = join(base, 'kb')
    const kbSub = join(kbRoot, '开发')
    const siblingTarget = join(base, 'kb-docs')
    mkdirSync(kbSub, { recursive: true })
    mkdirSync(join(siblingTarget, 'nested'), { recursive: true })
    mkdirSync(join(siblingTarget, '.git'), { recursive: true })
    mkdirSync(join(siblingTarget, '.hidden-dir'), { recursive: true })
    mkdirSync(join(siblingTarget, 'node_modules', 'pkg'), { recursive: true })
    mkdirSync(join(siblingTarget, 'dist'), { recursive: true })
    mkdirSync(join(siblingTarget, 'build'), { recursive: true })
    mkdirSync(join(siblingTarget, '__pycache__'), { recursive: true })

    // Valid supported files
    const aMdPath = join(siblingTarget, 'a-note.md')
    const dupTxtPath = join(siblingTarget, '00-dup.txt')
    const nestedPngPath = join(siblingTarget, 'nested', 'diagram.png')
    const nestedVuePath = join(siblingTarget, 'nested', 'App.vue')
    writeFileSync(aMdPath, '# Note A\ncontent', 'utf8')
    writeFileSync(dupTxtPath, 'already-ingested-body', 'utf8')
    writeFileSync(nestedPngPath, TINY_PNG)
    writeFileSync(nestedVuePath, '<template><div/></template>', 'utf8')

    // Skipped hidden/system/build files
    writeFileSync(join(siblingTarget, '.env.txt'), 'secret', 'utf8')
    writeFileSync(join(siblingTarget, '.git', 'HEAD.txt'), 'ref', 'utf8')
    writeFileSync(join(siblingTarget, '.hidden-dir', 'x.md'), 'hidden', 'utf8')
    writeFileSync(join(siblingTarget, 'node_modules', 'pkg', 'index.js'), 'module.exports={}', 'utf8')
    writeFileSync(join(siblingTarget, 'dist', 'bundle.js'), 'compiled', 'utf8')
    writeFileSync(join(siblingTarget, 'build', 'out.txt'), 'built', 'utf8')
    writeFileSync(join(siblingTarget, '__pycache__', 'mod.py'), 'x=1', 'utf8')

    // Unsupported extension & oversized / empty files
    writeFileSync(join(siblingTarget, 'app.exe'), Buffer.from('MZ'))
    writeFileSync(join(siblingTarget, 'archive.zip'), Buffer.from('PK'))
    writeFileSync(join(siblingTarget, 'empty.txt'), '')
    const hugePath = join(siblingTarget, 'huge.log')
    writeFileSync(hugePath, Buffer.alloc(0))
    truncateSync(hugePath, MAX_PARSE_FILE_BYTES + 1)

    // Symlinks (best-effort on Windows)
    const outsideFile = join(base, 'outside.txt')
    writeFileSync(outsideFile, 'outside', 'utf8')
    try {
      symlinkSync(outsideFile, join(siblingTarget, 'linked.txt'))
    } catch {
      // Ignore if file symlink creation requires elevated privileges
    }
    const dirLinkPath = join(siblingTarget, 'linked-dir')
    let dirLinkCreated = false
    try {
      symlinkSync(kbRoot, dirLinkPath, process.platform === 'win32' ? 'junction' : 'dir')
      dirLinkCreated = true
    } catch {
      dirLinkCreated = false
    }

    // 1. Reject KB root, KB subdir, KB ancestor, UNC, relative, non-existent, and symlink dir
    await assert.rejects(() => scanDirectoryForKbIngest(kbRoot, kbRoot), /知识库/)
    await assert.rejects(() => scanDirectoryForKbIngest(kbRoot, kbSub), /知识库/)
    await assert.rejects(() => scanDirectoryForKbIngest(kbRoot, base), /知识库/)
    await assert.rejects(() => scanDirectoryForKbIngest(kbRoot, '\\\\server\\share\\docs'), /本地绝对路径/)
    await assert.rejects(() => scanDirectoryForKbIngest(kbRoot, './relative-dir'), /本地绝对路径/)
    await assert.rejects(() => scanDirectoryForKbIngest(kbRoot, join(base, 'does-not-exist')), /不存在/)
    await assert.rejects(() => scanDirectoryForKbIngest(kbRoot, aMdPath), /不是有效目录/)
    if (dirLinkCreated) {
      await assert.rejects(() => scanDirectoryForKbIngest(kbRoot, dirLinkPath), /符号链接/)
    }

    // 2. Sibling directory with shared prefix (`kb-docs` vs `kb`) scans cleanly
    const dupSha = sha256Of(Buffer.from('already-ingested-body', 'utf8'))
    const hashMap = new Map([[dupSha, '开发/2026-01-01-existing.md']])
    const res = await scanDirectoryForKbIngest(kbRoot, siblingTarget, { existingHashes: hashMap })

    assert.equal(res.dirPath, siblingTarget)
    assert.equal(res.dirName, 'kb-docs')
    assert.equal(res.skippedUnsupported, 2)
    assert.equal(res.skippedTooLarge, 2) // empty.txt (0 bytes) + huge.log (>100MB)
    assert.equal(res.duplicateCount, 1)
    assert.equal(res.truncated, false)
    assert.equal(res.files.length, 4)

    // Non-duplicates sorted first by relativePath ASC, duplicates last
    assert.deepEqual(
      res.files.map((f) => f.relativePath),
      ['a-note.md', 'nested/App.vue', 'nested/diagram.png', '00-dup.txt']
    )
    assert.equal(res.files[2].isImage, true)
    assert.equal(res.files[0].isImage, false)
    assert.equal(res.files[3].alreadyIngested, true)
    assert.equal(res.files[3].existingPath, '开发/2026-01-01-existing.md')
    assert.equal(res.files[0].alreadyIngested, false)

    // Also supports Set<string> for existingHashes
    const setRes = await scanDirectoryForKbIngest(kbRoot, siblingTarget, {
      existingHashes: new Set([dupSha])
    })
    assert.equal(setRes.duplicateCount, 1)
    assert.equal(setRes.files[3].alreadyIngested, true)
    assert.equal(setRes.files[3].existingPath, undefined)

    // 3. Enforce maxFiles truncation cap
    const capRes = await scanDirectoryForKbIngest(kbRoot, siblingTarget, { maxFiles: 2 })
    assert.equal(capRes.files.length, 2)
    assert.equal(capRes.truncated, true)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('KbIngestPipeline.ingestFilesSilentBatch ingests mixed files silently, enforces containment/privacy/dedup/consent-once, emits progress, and supports 24h undo', async () => {
  const base = mkdtempSync(join(tmpdir(), 'dj-kb-silent-batch-'))
  try {
    const kbRoot = join(base, 'kb')
    const cfg = new KbConfigStore({ configPath: join(base, 'cfg.json'), defaultRootDir: kbRoot })
    await cfg.init()
    await cfg.updateConfig({
      spaces: [
        { name: '开发', defaultPrivacy: 'normal' },
        { name: '工作', defaultPrivacy: 'normal' },
        { name: '私密日记', defaultPrivacy: 'private' }
      ]
    })
    await initKbDirectory(kbRoot, cfg.getConfig().spaces)

    const trashed = []
    const writtenEvents = []
    const jobs = new KbJobManager(kbRoot, {
      trashItem: async (absPath) => {
        trashed.push(absPath)
      }
    })

    let confirmCardCalls = 0
    const aiChatCalls = []
    const consentCalls = []
    let aiShouldFail = false

    const pipeline = new KbIngestPipeline({
      configStore: cfg,
      jobManager: jobs,
      ai: {
        chat: async (purpose, req) => {
          aiChatCalls.push({ purpose, req })
          if (aiShouldFail) {
            throw new Error('AI 暂时不可用')
          }
          if (purpose === 'vision-ingest') {
            return {
              model: 'vision-model',
              content: JSON.stringify({
                space: '开发',
                category: '架构图',
                isNewCategory: true,
                type: 'reference',
                title: '架构示意图',
                tags: ['架构'],
                summary: '系统架构图摘要',
                fields: { keyPoints: ['模块清晰'], details: '分层说明' },
                content: '图中展示三层架构'
              })
            }
          }
          return {
            model: 'text-model',
            content: JSON.stringify({
              space: '开发',
              category: '后端/Node',
              isNewCategory: true,
              type: 'knowledge',
              title: '批量笔记标题',
              tags: ['批量'],
              summary: '文档摘要',
              fields: { keyPoints: ['要点1'], details: '详情' }
            })
          }
        },
        hasVisionProvider: () => true,
        ensureCloudConsent: async (opts) => {
          consentCalls.push(opts)
          return true
        }
      },
      confirmCard: async () => {
        confirmCardCalls += 1
        throw new Error('confirmCard must NEVER be called during silent batch ingest')
      },
      onEntryWritten: (rel) => {
        writtenEvents.push(rel)
      }
    })

    const sourceDir = join(base, 'docs')
    const outsideDir = join(base, 'outside')
    mkdirSync(sourceDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })

    const mdFile = join(sourceDir, 'guide.md')
    const txtFile = join(sourceDir, 'notes.txt')
    const dupSameContent = join(sourceDir, 'notes-copy.txt')
    const imgFile = join(sourceDir, 'arch.png')
    const sensFile = join(sourceDir, 'secrets.txt')
    const outsideFile = join(outsideDir, 'escape.txt')

    writeFileSync(mdFile, '# Guide\nNode.js batch ingestion doc', 'utf8')
    writeFileSync(txtFile, 'Plain text troubleshooting note', 'utf8')
    writeFileSync(dupSameContent, 'Plain text troubleshooting note', 'utf8')
    writeFileSync(imgFile, TINY_PNG)
    writeFileSync(sensFile, 'OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz123456', 'utf8')
    writeFileSync(outsideFile, 'File outside confirmed directory', 'utf8')

    // 1. Mixed batch with preferredSpace='工作', fileIngestMode='link', skipDuplicates=true
    const progressEvents = []
    const res1 = await pipeline.ingestFilesSilentBatch({
      batchId: 'batch-test-1',
      dirPath: sourceDir,
      filePaths: [mdFile, txtFile, dupSameContent, imgFile, sensFile, outsideFile],
      preferredSpace: '工作',
      fileIngestMode: 'link',
      skipDuplicates: true,
      onProgress: (p) => progressEvents.push(p)
    })

    assert.equal(confirmCardCalls, 0)
    assert.equal(res1.batchId, 'batch-test-1')
    assert.equal(res1.dirPath, sourceDir)
    assert.equal(res1.total, 6)
    assert.equal(res1.succeeded, 4) // mdFile, txtFile, imgFile, sensFile
    assert.equal(res1.skipped, 1) // dupSameContent
    assert.equal(res1.failed, 1) // outsideFile

    // Cloud consent checked at most ONCE per modality (1 text, 1 image)
    assert.equal(consentCalls.filter((c) => c?.isImage === false).length, 1)
    assert.equal(consentCalls.filter((c) => c?.isImage === true).length, 1)

    // AI chat was called for mdFile, txtFile, imgFile — NEVER for sensFile!
    assert.equal(aiChatCalls.length, 3)
    assert.ok(aiChatCalls.every((c) => !JSON.stringify(c.req).includes('sk-proj-')))

    // Check individual item outcomes
    const mdItem = res1.items.find((i) => i.path === mdFile)
    const txtItem = res1.items.find((i) => i.path === txtFile)
    const dupItem = res1.items.find((i) => i.path === dupSameContent)
    const imgItem = res1.items.find((i) => i.path === imgFile)
    const sensItem = res1.items.find((i) => i.path === sensFile)
    const outsideItem = res1.items.find((i) => i.path === outsideFile)

    assert.equal(mdItem?.status, 'written')
    assert.ok(mdItem?.writtenPath?.startsWith('工作/'))
    const mdParsed = parseEntryMarkdown(readFileSync(join(kbRoot, mdItem.writtenPath), 'utf8'))
    assert.equal(mdParsed.frontMatter.source.mode, 'link')
    assert.equal(mdParsed.frontMatter.attachment, undefined)
    assert.equal(mdParsed.frontMatter.source.path, mdFile)
    assert.equal(typeof mdParsed.frontMatter.source.mtime, 'number')

    assert.equal(txtItem?.status, 'written')
    assert.equal(dupItem?.status, 'skipped')
    assert.equal(dupItem?.writtenPath, txtItem?.writtenPath)

    assert.equal(imgItem?.status, 'written')
    assert.ok(imgItem?.writtenPath?.startsWith('工作/'))

    // Sensitive file goes to Inbox as private without secret leakage
    assert.equal(sensItem?.status, 'written')
    assert.ok(sensItem?.writtenPath?.startsWith(`${KB_RESERVED_INBOX_SPACE}/`))
    const sensParsed = parseEntryMarkdown(readFileSync(join(kbRoot, sensItem.writtenPath), 'utf8'))
    assert.equal(sensParsed.frontMatter.privacy, 'private')
    assert.equal(sensParsed.frontMatter.title, '敏感内容（待人工整理）')
    assert.equal(sensParsed.frontMatter.ai.status, 'skipped')

    // Outside file rejected cleanly
    assert.equal(outsideItem?.status, 'failed')
    assert.match(outsideItem?.error ?? '', /不在指定收录目录内/)

    // Progress events: 6 per-file (done: false) + 1 final (done: true)
    assert.equal(progressEvents.length, 7)
    assert.equal(progressEvents[0].processed, 1)
    assert.equal(progressEvents[0].done, false)
    assert.equal(progressEvents[6].processed, 6)
    assert.equal(progressEvents[6].succeeded, 4)
    assert.equal(progressEvents[6].skipped, 1)
    assert.equal(progressEvents[6].failed, 1)
    assert.equal(progressEvents[6].done, true)

    assert.ok(writtenEvents.includes(mdItem.writtenPath))

    // 2. Copy mode copies attachment into assets/ and private preferredSpace skips cloud AI completely
    const copyFile = join(sourceDir, 'private-diary.txt')
    writeFileSync(copyFile, 'Personal reflection note for private space', 'utf8')
    const chatCountBeforePrivate = aiChatCalls.length
    const consentCountBeforePrivate = consentCalls.length

    const resPrivate = await pipeline.ingestFilesSilentBatch({
      dirPath: sourceDir,
      filePaths: [copyFile],
      preferredSpace: '私密日记',
      fileIngestMode: 'copy',
      skipDuplicates: true
    })

    assert.equal(resPrivate.succeeded, 1)
    assert.equal(aiChatCalls.length, chatCountBeforePrivate)
    assert.equal(consentCalls.length, consentCountBeforePrivate)
    const privPath = resPrivate.items[0].writtenPath
    assert.ok(privPath?.startsWith('私密日记/'))
    const privParsed = parseEntryMarkdown(readFileSync(join(kbRoot, privPath), 'utf8'))
    assert.equal(privParsed.frontMatter.privacy, 'private')
    assert.equal(privParsed.frontMatter.source.mode, 'copy')
    assert.equal(privParsed.frontMatter.ai.status, 'skipped')
    assert.ok(typeof privParsed.frontMatter.attachment === 'string' && privParsed.frontMatter.attachment.includes('assets/'))

    // 3. AI failure falls back to Inbox with ai.status = 'pending'
    aiShouldFail = true
    const fallbackFile = join(sourceDir, 'offline-note.md')
    writeFileSync(fallbackFile, 'Offline markdown note when AI fails', 'utf8')
    const resOffline = await pipeline.ingestFilesSilentBatch({
      dirPath: sourceDir,
      filePaths: [fallbackFile],
      fileIngestMode: 'link'
    })
    assert.equal(resOffline.succeeded, 1)
    assert.ok(resOffline.items[0].writtenPath?.startsWith(`${KB_RESERVED_INBOX_SPACE}/`))
    const offlineParsed = parseEntryMarkdown(readFileSync(join(kbRoot, resOffline.items[0].writtenPath), 'utf8'))
    assert.equal(offlineParsed.frontMatter.ai.status, 'pending')

    // 4. 24h undo works on batch-ingested jobs & getKnownHashes tracks registered hashes accurately
    const persistedJobs = await jobs.listJobs(50)
    const mdJob = persistedJobs.find((j) => j.writtenPath === mdItem.writtenPath)
    assert.ok(mdJob, 'expected persisted job record for batch-ingested entry')
    assert.equal(mdJob.state, 'written')
    assert.equal(mdJob.fileIngestMode, 'link')

    const knownBeforeUndo = await jobs.getKnownHashes()
    assert.equal(knownBeforeUndo.get(mdJob.contentSha256), mdItem.writtenPath)

    const reverted = await pipeline.undoJob(mdJob.id)
    assert.equal(reverted.state, 'reverted')
    assert.equal(trashed.length, 1)
    assert.equal(existsSync(join(kbRoot, mdItem.writtenPath)), true) // mock trashItem records path without deleting
    assert.equal(await jobs.findDuplicateBySha256(mdJob.contentSha256), null)
    const knownAfterUndo = await jobs.getKnownHashes()
    assert.equal(knownAfterUndo.has(mdJob.contentSha256), false)

    // 5. Re-running with skipDuplicates=true skips existing files; skipDuplicates=false writes them
    const resDupCheck = await pipeline.ingestFilesSilentBatch({
      dirPath: sourceDir,
      filePaths: [txtFile],
      skipDuplicates: true
    })
    assert.equal(resDupCheck.skipped, 1)
    assert.equal(resDupCheck.succeeded, 0)

    const resForceDup = await pipeline.ingestFilesSilentBatch({
      dirPath: sourceDir,
      filePaths: [txtFile],
      skipDuplicates: false
    })
    assert.equal(resForceDup.succeeded, 1)
    assert.equal(resForceDup.skipped, 0)
    assert.equal(confirmCardCalls, 0)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})
