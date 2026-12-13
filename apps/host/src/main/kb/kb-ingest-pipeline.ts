import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, existsSync, realpathSync } from 'node:fs'
import { lstat, mkdir, open, readFile, realpath, rename, unlink } from 'node:fs/promises'
import path from 'node:path'
import {
  DEFAULT_FILE_INGEST_MODE,
  KB_RESERVED_INBOX_SPACE,
  MAX_DIRECTORY_INGEST_FILES,
  type KbBatchIngestProgress,
  type KbCardDecision,
  type KbCardPayload,
  type KbClassifyResult,
  type KbDirectoryBatchIngestItemResult,
  type KbDirectoryBatchIngestResult,
  type KbEntryStatus,
  type KbEntryTypeConfig,
  type KbFileIngestMode,
  type KbFrontMatter,
  type KbConfig,
  type KbJobRecord,
  type KbPrivacy,
  type KbRelationAssessment,
  type KbRelationUndoSnapshot,
  type KbSearchRequest,
  type KbSearchResponse,
  type KbSourceMeta,
  type KbSourceType
} from '../../shared/kb.ts'
import type { AiChatRequest, AiChatResult } from '../ai/openai-compat.ts'
import type { KbConfigStore } from './kb-config.ts'
import { initKbDirectory } from './kb-config.ts'
import { detectSensitiveContent } from './sensitive.ts'
import {
  parseEntryMarkdown,
  renderEntryMarkdown,
  sanitizeCategoryPath,
  sanitizePathSegment,
  scanKbContext,
  validateEditableEntryPath,
  writeKbEntryAtomic
} from './entry-writer.ts'
import { detectImageMime, prepareImageForVision, type ImageResizer } from './image-prep.ts'
import { buildInboxFallback, classifyWithFallback, type ClassifyDeps } from './classify.ts'
import {
  applyRelationActions,
  assessKnowledgeRelations,
  findRelationCandidates,
  mergeIntoExistingEntry
} from './relations.ts'
import { parseFileForKb } from './parsers/index.ts'
import {
  isKbImageExtension,
  isSafeLocalPath,
  isSameOrInsidePath,
  validateSafeTargetDirectory
} from './directory-ingest.ts'
import type { KbJobManager } from './jobs.ts'
import { workspaceChild } from '../services/workspace-path.ts'

export interface KbPipelineAiAdapter extends Omit<ClassifyDeps, 'chat'> {
  chat: (purpose: 'classify' | 'vision-ingest' | 'relation', request: AiChatRequest) => Promise<AiChatResult>
  ensureCloudConsent: (options?: { isImage?: boolean }) => Promise<boolean>
}

export interface KbIngestPipelineDeps {
  configStore: KbConfigStore
  jobManager: KbJobManager
  ai: KbPipelineAiAdapter
  confirmCard: (payload: KbCardPayload) => Promise<KbCardDecision>
  updateCard?: (payload: KbCardPayload) => boolean
  resizeImage?: ImageResizer
  searchForRelations?: (req: KbSearchRequest) => Promise<KbSearchResponse>
  getRelationMinSimilarity?: () => number
  onOpenEntry?: (relativePath: string, heading?: string) => void | Promise<void>
  onEntryWritten?: (relativePath: string) => void | Promise<void>
  onEntriesChanged?: (relativePaths: string[]) => void | Promise<void>
}

export interface ReprocessEntryResult {
  updated: boolean
  relativePath: string
  previousPath: string
  classification: KbClassifyResult
}

async function atomicWriteUtf8(absPath: string, content: string): Promise<void> {
  await mkdir(path.dirname(absPath), { recursive: true })
  const tempPath = `${absPath}.${randomUUID()}.tmp`
  const handle = await open(tempPath, 'wx', 0o600)
  try {
    await handle.writeFile(content, 'utf8')
    await handle.sync()
    await handle.close()
    await rename(tempPath, absPath)
  } finally {
    await handle.close().catch(() => {})
    await unlink(tempPath).catch(() => {})
  }
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  mapper: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (true) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      results[index] = await mapper(items[index], index)
    }
  })
  await Promise.all(workers)
  return results
}

function sameRootPath(a: string, b: string): boolean {
  const left = path.resolve(a)
  const right = path.resolve(b)
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

function compactClassification(classification: KbClassifyResult): KbClassifyResult {
  return {
    space: classification.space,
    category: classification.category,
    isNewCategory: classification.isNewCategory,
    type: classification.type,
    title: classification.title,
    tags: [...classification.tags],
    summary: classification.summary,
    fields: {},
    ...(classification.suggestedNewType ? { suggestedNewType: classification.suggestedNewType } : {}),
    ai: { ...classification.ai }
  }
}

function extractRawContentSection(body: string, isImage: boolean): string {
  const match = body.match(/(?:^|\r?\n)## (?:原文|原始内容)[ \t]*\r?\n([\s\S]*)$/)
  let section = (match ? match[1] : body).trim()
  if (isImage) {
    section = section.replace(/^!\[[^\]]*\]\((?:<[^>]+>|[^)]+)\)\s*/, '').trim()
  }
  return section === '（无正文）' ? '' : section
}

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map((item) => String(item).trim()).filter(Boolean)
}

/** Stream-hash a large file without loading it fully into memory (for link-only fallback dedup). */
function hashFileSha256Stream(filePath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => {
      try {
        resolve(hash.digest('hex'))
      } catch (err) {
        reject(err)
      }
    })
  })
}

/** True when a parse error means "can't extract text, but a link-only entry still makes sense". */
function isLinkOnlyEligibleParseError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return msg.includes('100MB') || msg.includes('不支持的文件格式') || msg.includes('文件解析超时')
}

/**
 * Pure-Node ingestion orchestrator: handles text, images (direct vision), and parsed files,
 * running SHA-256 deduplication, sensitive-content gating, AI classification, confirmation cards,
 * atomic Markdown/attachment writes, pending-entry reprocessing, and 24-hour undo.
 */
export class KbIngestPipeline {
  private readonly deps: KbIngestPipelineDeps
  private writeQueue: Promise<unknown> = Promise.resolve()
  private contextCache: {
    key: string
    at: number
    value: Promise<Awaited<ReturnType<typeof scanKbContext>>>
  } | null = null
  private rootReady: { key: string; at: number } | null = null

  constructor(deps: KbIngestPipelineDeps) {
    this.deps = deps
  }

  private serializeWrite<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(fn, fn)
    this.writeQueue = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  private async ensureKbDirectory(cfg: KbConfig): Promise<void> {
    const key = `${cfg.rootDir}\0${cfg.spaces.map((s) => `${s.name}:${s.defaultPrivacy}`).join('|')}`
    if (this.rootReady && this.rootReady.key === key && Date.now() - this.rootReady.at < 30_000) {
      return
    }
    await initKbDirectory(cfg.rootDir, cfg.spaces)
    this.rootReady = { key, at: Date.now() }
  }

  private getKbContext(rootDir: string, spaces: string[]): Promise<Awaited<ReturnType<typeof scanKbContext>>> {
    const key = `${rootDir}\0${spaces.join('|')}`
    if (this.contextCache && this.contextCache.key === key && Date.now() - this.contextCache.at < 5_000) {
      return this.contextCache.value
    }
    const value = scanKbContext(rootDir, spaces)
    this.contextCache = { key, at: Date.now(), value }
    value.catch(() => {
      if (this.contextCache?.value === value) this.contextCache = null
    })
    return value
  }

  private assertRootUnchanged(expectedRootDir: string): void {
    const current = this.deps.configStore.getConfig().rootDir
    if (!sameRootPath(current, expectedRootDir)) {
      throw new Error('知识库目录已切换，已取消本次写入')
    }
  }

  private isRootCurrent(expectedRootDir: string): boolean {
    return sameRootPath(this.deps.configStore.getConfig().rootDir, expectedRootDir)
  }

  public async ingestText(input: {
    text: string
    sourceType: KbSourceType
    sourceName?: string
    privacy?: KbPrivacy
    preferredTitle?: string
    preferredSpace?: string
  }): Promise<KbJobRecord> {
    if (typeof input.text !== 'string' || !input.text.trim()) {
      throw new Error('收录文本不能为空')
    }
    const cfg = this.deps.configStore.getConfig()
    await this.ensureKbDirectory(cfg)
    const sha256 = createHash('sha256').update(input.text, 'utf8').digest('hex')
    const job = await this.deps.jobManager.createJob({
      sourceType: input.sourceType,
      sourceName: input.sourceName,
      isImage: false,
      privacy: input.privacy ?? 'normal',
      payloadBytes: Buffer.from(input.text, 'utf8'),
      payloadExt: '.txt'
    })
    return this.finishPipeline(job, {
      isImage: false,
      extractedText: input.text,
      sourceSha256: sha256,
      sourceSize: Buffer.byteLength(input.text, 'utf8'),
      preferredTitle: input.preferredTitle,
      preferredSpace: input.preferredSpace
    })
  }

  public async ingestImage(input: {
    bytes: Buffer
    sourceType: KbSourceType
    sourceName?: string
    sourcePath?: string
    sourceMtime?: number
    privacy?: KbPrivacy
  }): Promise<KbJobRecord> {
    const cfg = this.deps.configStore.getConfig()
    await this.ensureKbDirectory(cfg)
    const prepped = await prepareImageForVision(input.bytes, this.deps.resizeImage)
    const ext = `.${prepped.mimeType.split('/')[1]}`
    const job = await this.deps.jobManager.createJob({
      sourceType: input.sourceType,
      sourceName: input.sourceName ?? `screenshot${ext}`,
      sourcePath: input.sourcePath,
      sourceSize: input.bytes.byteLength,
      isImage: true,
      mimeType: prepped.mimeType,
      privacy: input.privacy ?? 'normal',
      payloadBytes: input.bytes,
      payloadExt: ext
    })
    return this.finishPipeline(job, {
      isImage: true,
      extractedText: '',
      imageDataUrl: prepped.dataUrl,
      attachmentBytes: input.bytes,
      attachmentName: input.sourceName ?? `screenshot${ext}`,
      sourceSha256: prepped.sha256,
      sourceSize: input.bytes.byteLength,
      sourceMtime: input.sourceMtime
    })
  }

  private readonly inFlightFiles = new Map<string, Promise<KbJobRecord>>()

  public async ingestFile(filePath: string, privacy?: KbPrivacy): Promise<KbJobRecord> {
    const key = `file:${path.resolve(filePath)}`
    const normalizedKey = process.platform === 'win32' ? key.toLowerCase() : key
    const existing = this.inFlightFiles.get(normalizedKey)
    if (existing) return existing
    const task = this.ingestFileInternal(filePath, privacy)
    this.inFlightFiles.set(normalizedKey, task)
    try {
      return await task
    } finally {
      if (this.inFlightFiles.get(normalizedKey) === task) {
        this.inFlightFiles.delete(normalizedKey)
      }
    }
  }

  private async ingestFileInternal(filePath: string, privacy?: KbPrivacy): Promise<KbJobRecord> {
    try {
      const parsed = await parseFileForKb(filePath)
      const st = await lstat(filePath)
      const sourceMtime = Math.round(st.mtimeMs)
      if (parsed.kind === 'image') {
        return this.ingestImage({
          bytes: parsed.bytes,
          sourceType: 'file',
          sourceName: parsed.fileName,
          sourcePath: filePath,
          sourceMtime,
          privacy
        })
      }
      const cfg = this.deps.configStore.getConfig()
      await this.ensureKbDirectory(cfg)
      const job = await this.deps.jobManager.createJob({
        sourceType: 'file',
        sourceName: parsed.fileName,
        sourcePath: filePath,
        sourceSize: parsed.size,
        isImage: false,
        privacy: privacy ?? 'normal',
        payloadBytes: Buffer.from(parsed.text, 'utf8'),
        payloadExt: '.txt'
      })
      return this.finishPipeline(job, {
        isImage: false,
        extractedText: parsed.text,
        attachmentBytes: parsed.rawBytes,
        attachmentName: parsed.fileName,
        sourceSha256: parsed.sha256,
        sourceSize: parsed.size,
        sourceMtime
      })
    } catch (err) {
      if (!isLinkOnlyEligibleParseError(err)) throw err
      return this.ingestFileLinkOnly(filePath, err, privacy)
    }
  }

  /**
   * Link-only fallback for files whose text can't be extracted (oversize/unsupported/timeout):
   * records a placeholder entry (title + source link, no attachment copy, no AI call) instead of throwing.
   */
  public async ingestFileLinkOnly(filePath: string, cause: unknown, privacy?: KbPrivacy): Promise<KbJobRecord> {
    const reason = cause instanceof Error ? cause.message : String(cause)
    const st = await lstat(filePath)
    if (st.isSymbolicLink() || !st.isFile()) throw cause
    const sourceMtime = Math.round(st.mtimeMs)
    const sourceSize = st.size
    const fileName = path.basename(filePath)
    let sourceSha256 = ''
    try {
      sourceSha256 = await hashFileSha256Stream(filePath)
    } catch {
      sourceSha256 = `unhashable-${sourceSize}-${sourceMtime}`
    }
    const sizeMb = (sourceSize / 1024 / 1024).toFixed(1)
    const note = `（文件未解析：${reason}；大小约 ${sizeMb}MB，仅记录引用，可打开源文件查看。）`
    const cfg = this.deps.configStore.getConfig()
    await this.ensureKbDirectory(cfg)
    const job = await this.deps.jobManager.createJob({
      sourceType: 'file',
      sourceName: fileName,
      sourcePath: filePath,
      sourceSize,
      isImage: false,
      privacy: privacy ?? 'normal'
    })
    return this.finishPipeline(job, {
      isImage: false,
      extractedText: note,
      sourceSha256,
      sourceSize,
      sourceMtime,
      preferredTitle: fileName.replace(/\.[^.]+$/, '').slice(0, 80) || fileName,
      skipAiClassification: reason
    })
  }

  /**
   * Silently batch-ingest confirmed files within `dirPath` without popping confirmation cards,
   * validating containment inside `realpath(dirPath)`, checking cloud consent once per modality,
   * skipping duplicates when requested, enforcing sensitive-content privacy, and recording jobs for 24h undo.
   */
  public async ingestFilesSilentBatch(input: {
    batchId?: string
    dirPath: string
    filePaths: string[]
    preferredSpace?: string
    fileIngestMode?: KbFileIngestMode
    skipDuplicates?: boolean
    onProgress?: (progress: KbBatchIngestProgress) => void
  }): Promise<KbDirectoryBatchIngestResult> {
    const cfg = this.deps.configStore.getConfig()
    const { resolvedDir, realDir } = await validateSafeTargetDirectory(cfg.rootDir, input.dirPath)
    await this.ensureKbDirectory(cfg)

    const batchId =
      typeof input.batchId === 'string' && input.batchId.trim()
        ? input.batchId.trim()
        : `batch-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`

    const dedupedPaths: string[] = []
    const seenKeys = new Set<string>()
    for (const raw of Array.isArray(input.filePaths) ? input.filePaths : []) {
      const trimmed = typeof raw === 'string' ? raw.trim() : ''
      if (!trimmed) continue
      const key = process.platform === 'win32' ? path.resolve(trimmed).toLowerCase() : path.resolve(trimmed)
      if (seenKeys.has(key)) continue
      seenKeys.add(key)
      dedupedPaths.push(trimmed)
      if (dedupedPaths.length >= MAX_DIRECTORY_INGEST_FILES) break
    }

    const spaceNames = cfg.spaces.map((s) => s.name)
    const aiSpaceNames = cfg.spaces.filter((s) => s.defaultPrivacy !== 'private').map((s) => s.name)
    const rawPreferredSpace =
      typeof input.preferredSpace === 'string' && input.preferredSpace.trim() ? input.preferredSpace.trim() : undefined
    const validPreferredSpace =
      rawPreferredSpace && rawPreferredSpace !== KB_RESERVED_INBOX_SPACE && spaceNames.includes(rawPreferredSpace)
        ? rawPreferredSpace
        : undefined
    const preferredSpaceCfg = validPreferredSpace ? cfg.spaces.find((s) => s.name === validPreferredSpace) : undefined
    const isPrivatePreferredSpace = preferredSpaceCfg?.defaultPrivacy === 'private'
    const effectiveFileMode: KbFileIngestMode =
      input.fileIngestMode === 'copy' || input.fileIngestMode === 'link'
        ? input.fileIngestMode
        : (cfg.fileIngestMode ?? DEFAULT_FILE_INGEST_MODE)
    const skipDuplicates = input.skipDuplicates !== false

    // Cloud consent cached once per modality via shared promises so concurrent
    // workers never prompt twice for the same modality.
    let textConsentPromise: Promise<boolean> | null = null
    let imageConsentPromise: Promise<boolean> | null = null
    const ensureModalityConsent = (isImage: boolean): Promise<boolean> => {
      if (isImage) {
        if (!imageConsentPromise) {
          imageConsentPromise = this.deps.ai.ensureCloudConsent({ isImage: true }).catch(() => false)
        }
        return imageConsentPromise
      }
      if (!textConsentPromise) {
        textConsentPromise = this.deps.ai.ensureCloudConsent({ isImage: false }).catch(() => false)
      }
      return textConsentPromise
    }

    // Cache KB context once for the whole batch (was per-file full scan)
    const sharedCtx = await this.getKbContext(cfg.rootDir, aiSpaceNames)

    const total = dedupedPaths.length
    let processed = 0
    let succeeded = 0
    let skipped = 0
    let failed = 0
    const items: KbDirectoryBatchIngestItemResult[] = []

    interface BatchParsedFile {
      filePath: string
      currentFile: string
      realFile: string
      sourceMtime: number
      fileName: string
      isImage: boolean
      sha256: string
      extractedText: string
      imageDataUrl?: string
      attachmentBytes?: Buffer
      attachmentName: string
      sourceSize: number
      mimeType?: string
    }

    // Phase A: validate + parse in parallel (pure: no jobs, no writes, no AI calls)
    const parseBatchFile = async (
      filePath: string
    ): Promise<{ ok: true; entry: BatchParsedFile } | { ok: false; currentFile: string; error: string }> => {
      const currentFile = path.basename(filePath)
      try {
        if (!isSafeLocalPath(filePath)) {
          throw new Error('仅支持本地绝对路径文件')
        }
        const resolvedFile = path.resolve(filePath)
        if (/^(?:\\\\|\/\/)/.test(resolvedFile)) {
          throw new Error('仅支持本地绝对路径文件')
        }
        const st = await lstat(resolvedFile)
        if (st.isSymbolicLink()) {
          throw new Error('不支持符号链接文件')
        }
        if (!st.isFile()) {
          throw new Error('仅支持普通文件')
        }
        const realFile = await realpath(resolvedFile)
        if (/^(?:\\\\|\/\/)/.test(realFile)) {
          throw new Error('仅支持本地绝对路径文件')
        }
        if (!isSameOrInsidePath(realFile, realDir) || realFile === realDir) {
          throw new Error('文件不在指定收录目录内')
        }

        const sourceMtime = Math.round(st.mtimeMs)
        const parsed = await parseFileForKb(realFile)

        let isImage = false
        let sha256 = parsed.sha256
        let extractedText = ''
        let imageDataUrl: string | undefined
        const attachmentName = parsed.fileName
        const sourceSize = parsed.size
        let mimeType: string | undefined

        if (parsed.kind === 'image') {
          isImage = true
          const prepped = await prepareImageForVision(parsed.bytes, this.deps.resizeImage)
          sha256 = prepped.sha256
          imageDataUrl = prepped.dataUrl
          mimeType = prepped.mimeType
        } else {
          extractedText = parsed.text
        }

        return {
          ok: true,
          entry: {
            filePath,
            currentFile,
            realFile,
            sourceMtime,
            fileName: parsed.fileName,
            isImage,
            sha256,
            extractedText,
            imageDataUrl,
            attachmentName,
            sourceSize,
            mimeType
          }
        }
      } catch (error) {
        return { ok: false, currentFile, error: error instanceof Error ? error.message : String(error) }
      }
    }

    const emitFileProgress = (currentFile: string): void => {
      processed += 1
      input.onProgress?.({
        batchId,
        dirPath: resolvedDir,
        processed,
        total,
        succeeded,
        skipped,
        failed,
        currentFile,
        done: false
      })
    }

    const parseResults = await mapWithConcurrency(dedupedPaths, 4, (fp) => parseBatchFile(fp))

    // Phase B: dedup decisions sequentially in input order (first occurrence wins)
    const winners: Array<{ entry: BatchParsedFile; duplicateOf: { path: string; title: string } | null }> = []
    const pendingDupLinks: Array<{ entry: BatchParsedFile; winnerPath: string }> = []
    const batchSeenSha = new Map<string, string>()
    for (let i = 0; i < parseResults.length; i += 1) {
      const r = parseResults[i]
      const filePath = dedupedPaths[i]
      if (!r.ok) {
        failed += 1
        items.push({ path: filePath, status: 'failed', error: r.error })
        emitFileProgress(r.currentFile)
        continue
      }
      const entry = r.entry
      const duplicateOf = await this.deps.jobManager.findDuplicateBySha256(entry.sha256)
      if (duplicateOf && skipDuplicates) {
        skipped += 1
        items.push({ path: filePath, status: 'skipped', writtenPath: duplicateOf.path })
        emitFileProgress(entry.currentFile)
        continue
      }
      const priorWinner = batchSeenSha.get(entry.sha256)
      if (skipDuplicates && priorWinner !== undefined) {
        pendingDupLinks.push({ entry, winnerPath: priorWinner })
        continue
      }
      batchSeenSha.set(entry.sha256, filePath)
      winners.push({ entry, duplicateOf: duplicateOf ?? null })
    }

    const processWinnerFile = async (
      entry: BatchParsedFile,
      duplicateOf: { path: string; title: string } | null
    ): Promise<void> => {
      const { filePath, currentFile, realFile, sourceMtime } = entry
      const { isImage, sha256, extractedText, imageDataUrl, attachmentBytes: parsedAttachmentBytes, attachmentName, sourceSize, mimeType } =
        entry
      const fileName = entry.fileName
      let jobId: string | null = null
      try {

        const sensitive = isImage ? { sensitive: false, reasons: [], level: 'none' as const } : detectSensitiveContent(extractedText)
        const job = await this.deps.jobManager.createJob({
          sourceType: 'file',
          sourceName: fileName,
          sourcePath: realFile,
          sourceSize,
          isImage,
          mimeType,
          privacy: sensitive.sensitive || isPrivatePreferredSpace ? 'private' : 'normal'
        })
        jobId = job.id

        const fallbackInput = {
          sourceType: 'file' as const,
          sourceName: fileName,
          text: extractedText,
          isImage,
          titleOverride: sensitive.sensitive ? '敏感内容（待人工整理）' : undefined
        }

        let classification: KbClassifyResult
        if (!cfg.aiEnabled || isPrivatePreferredSpace) {
          classification = buildInboxFallback(
            fallbackInput,
            'skipped',
            isPrivatePreferredSpace ? '私密条目不发送至云端模型' : '已关闭 AI 处理'
          )
        } else if (sensitive.sensitive) {
          classification = buildInboxFallback(fallbackInput, 'skipped', sensitive.reasons.join('；'))
        } else if (aiSpaceNames.length === 0) {
          classification = buildInboxFallback(fallbackInput, 'pending', '没有可用的非私密空间，已放入收件箱')
        } else if (isImage && !this.deps.ai.hasVisionProvider()) {
          classification = buildInboxFallback(fallbackInput, 'pending', '未配置支持图片输入的模型')
        } else {
          const consented = await ensureModalityConsent(isImage)
          if (!consented) {
            classification = buildInboxFallback(fallbackInput, 'skipped', '未授权云端模型处理')
          } else {
            const ctx = sharedCtx
            classification = await classifyWithFallback(this.deps.ai, {
              spaces: aiSpaceNames,
              categoryTree: ctx.categoryTree,
              topTags: ctx.topTags,
              entryTypes: cfg.entryTypes,
              sourceType: 'file',
              sourceName: fileName,
              text: extractedText,
              imageDataUrl,
              isImage
            })
          }
        }

        if (!sensitive.sensitive && validPreferredSpace && classification.space !== validPreferredSpace) {
          classification = {
            ...classification,
            space: validPreferredSpace,
            category: '',
            isNewCategory: false
          }
        }

        const finalSpaceCfg = cfg.spaces.find((s) => s.name === classification.space)
        const finalPrivacy: KbPrivacy = sensitive.sensitive
          ? 'private'
          : isPrivatePreferredSpace
            ? 'private'
            : (finalSpaceCfg?.defaultPrivacy ?? 'normal')

        const shouldOmitFileAttachment = effectiveFileMode === 'link'
        const attachmentBytes =
          shouldOmitFileAttachment
            ? undefined
            : parsedAttachmentBytes ?? (await readFile(realFile))

        this.assertRootUnchanged(cfg.rootDir)
        const written = await this.serializeWrite(async () => {
          this.assertRootUnchanged(cfg.rootDir)
          const result = await writeKbEntryAtomic(cfg.rootDir, {
            title: classification.title,
            space: classification.space,
            category: classification.category,
            type: classification.type,
            tags: classification.tags,
            privacy: finalPrivacy,
            source: {
              type: 'file',
              name: fileName,
              path: realFile,
              size: sourceSize,
              mtime: sourceMtime,
              mode: effectiveFileMode,
              sha256
            },
            attachmentBytes: shouldOmitFileAttachment ? undefined : attachmentBytes,
            attachmentName: shouldOmitFileAttachment ? undefined : attachmentName,
            isImageAttachment: isImage,
            maxAttachmentBytes: cfg.maxAttachmentBytes,
            summary: classification.summary,
            fields: classification.fields,
            rawContent: isImage ? (classification.content ?? '') : extractedText,
            ai: classification.ai,
            entryTypes: cfg.entryTypes
          })
          if (!duplicateOf) {
            await this.deps.jobManager.registerContentHash(sha256, result.relativePath, result.frontMatter.title)
          }
          return result
        })

        await this.deps.jobManager.updateJob(job.id, {
          state: 'written',
          contentSha256: sha256,
          extractedText: undefined,
          duplicateOf: duplicateOf ?? undefined,
          sensitiveReasons: sensitive.reasons,
          classification: compactClassification(classification),
          privacy: finalPrivacy,
          writtenPath: written.relativePath,
          attachmentPath: written.attachmentRelPath,
          fileIngestMode: effectiveFileMode,
          sourceMtime,
          writtenAt: Date.now()
        })

        if (this.isRootCurrent(cfg.rootDir)) {
          await this.deps.onEntryWritten?.(written.relativePath)
        }
        succeeded += 1
        items.push({ path: filePath, status: 'written', writtenPath: written.relativePath })
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        if (jobId) {
          await this.deps.jobManager.updateJob(jobId, { state: 'failed', error: msg }).catch(() => {})
        }
        failed += 1
        items.push({ path: filePath, status: 'failed', error: msg })
      } finally {
        emitFileProgress(currentFile)
      }
    }

    // Phase C: AI classify + write winners in parallel (writes stay
    // serialized via serializeWrite, consent is shared per modality).
    const winnerCount = Math.min(3, winners.length)
    let winnerCursor = 0
    await Promise.all(
      Array.from({ length: winnerCount }, async () => {
        while (winnerCursor < winners.length) {
          const w = winners[winnerCursor]
          winnerCursor += 1
          await processWinnerFile(w.entry, w.duplicateOf)
        }
      })
    )

    // Wave 2: in-batch duplicates whose winner failed to write get a second chance;
    // otherwise they are skipped pointing at the winner's written path.
    const writtenByPath = new Map<string, string>()
    for (const it of items) {
      if (it.status === 'written' && it.writtenPath) writtenByPath.set(it.path, it.writtenPath)
    }
    for (const pending of pendingDupLinks) {
      const winnerWritten = writtenByPath.get(pending.winnerPath)
      if (winnerWritten) {
        skipped += 1
        items.push({ path: pending.entry.filePath, status: 'skipped', writtenPath: winnerWritten })
        emitFileProgress(pending.entry.currentFile)
      } else {
        const retryDuplicateOf = await this.deps.jobManager.findDuplicateBySha256(pending.entry.sha256)
        if (retryDuplicateOf && skipDuplicates) {
          skipped += 1
          items.push({ path: pending.entry.filePath, status: 'skipped', writtenPath: retryDuplicateOf.path })
          emitFileProgress(pending.entry.currentFile)
        } else {
          await processWinnerFile(pending.entry, retryDuplicateOf ?? null)
          const written = items.find(
            (it) => it.path === pending.entry.filePath && it.status === 'written'
          )?.writtenPath
          if (written) writtenByPath.set(pending.entry.filePath, written)
        }
      }
    }

    const order = new Map(dedupedPaths.map((p, i) => [p, i] as const))
    items.sort((a, b) => (order.get(a.path) ?? 0) - (order.get(b.path) ?? 0))

    input.onProgress?.({
      batchId,
      dirPath: resolvedDir,
      processed,
      total,
      succeeded,
      skipped,
      failed,
      done: true
    })

    return {
      batchId,
      dirPath: resolvedDir,
      total,
      succeeded,
      skipped,
      failed,
      items
    }
  }

  private async finishPipeline(
    job: KbJobRecord,
    data: {
      isImage: boolean
      extractedText: string
      imageDataUrl?: string
      attachmentBytes?: Buffer
      attachmentName?: string
      sourceSha256: string
      sourceSize: number
      sourceMtime?: number
      preferredTitle?: string
      preferredSpace?: string
      skipAiClassification?: string
    }
  ): Promise<KbJobRecord> {
    try {
      const cfg = this.deps.configStore.getConfig()
      const spaceNames = cfg.spaces.map((s) => s.name)
      const aiSpaceNames = cfg.spaces.filter((s) => s.defaultPrivacy !== 'private').map((s) => s.name)
      const duplicateOf = await this.deps.jobManager.findDuplicateBySha256(data.sourceSha256)
      const sensitive = data.isImage ? { sensitive: false, reasons: [], level: 'none' as const } : detectSensitiveContent(data.extractedText)

      await this.deps.jobManager.updateJob(job.id, {
        state: 'extracted',
        contentSha256: data.sourceSha256,
        extractedText: undefined,
        duplicateOf: duplicateOf ?? undefined,
        sensitiveReasons: sensitive.reasons,
        ...(data.sourceMtime !== undefined ? { sourceMtime: data.sourceMtime } : {})
      })

      const preferredTitle =
        typeof data.preferredTitle === 'string' && data.preferredTitle.trim()
          ? data.preferredTitle.trim().slice(0, 80)
          : undefined
      const rawPreferredSpace =
        typeof data.preferredSpace === 'string' && data.preferredSpace.trim() ? data.preferredSpace.trim() : undefined
      const validPreferredSpace =
        rawPreferredSpace && rawPreferredSpace !== KB_RESERVED_INBOX_SPACE && spaceNames.includes(rawPreferredSpace)
          ? rawPreferredSpace
          : undefined
      const preferredSpaceCfg = validPreferredSpace ? cfg.spaces.find((s) => s.name === validPreferredSpace) : undefined
      const isPrivateRequested = job.privacy === 'private' || preferredSpaceCfg?.defaultPrivacy === 'private'

      const fallbackInput = {
        sourceType: job.sourceType,
        sourceName: job.sourceName,
        text: data.extractedText,
        isImage: data.isImage,
        titleOverride: sensitive.sensitive ? '敏感内容（待人工整理）' : preferredTitle
      }
      const defaultFileIngestMode: KbFileIngestMode | undefined =
        job.sourceType === 'file' ? (cfg.fileIngestMode ?? DEFAULT_FILE_INGEST_MODE) : undefined

      const makeCardPayload = (
        nextClassification: KbClassifyResult,
        nextPrivacy: KbPrivacy,
        nextRelations: KbRelationAssessment[],
        nextDuplicateOf: { path: string; title: string } | null,
        processing: boolean,
        categoryTree: Record<string, string[]>
      ): KbCardPayload => ({
        jobId: job.id,
        title: nextClassification.title,
        space: nextClassification.space,
        category: nextClassification.category,
        isNewCategory: nextClassification.isNewCategory,
        type: nextClassification.type,
        tags: nextClassification.tags,
        privacy: nextPrivacy,
        summaryFirstLine: processing ? '' : (nextClassification.summary.split(/\r?\n/)[0] ?? ''),
        spaces: spaceNames,
        categoryTree,
        entryTypes: cfg.entryTypes.map((t) => ({ id: t.id, label: t.label })),
        ...(nextClassification.suggestedNewType ? { suggestedNewType: nextClassification.suggestedNewType } : {}),
        sourceType: job.sourceType,
        sourcePath: job.sourcePath,
        fileIngestMode: defaultFileIngestMode,
        duplicateOf: nextDuplicateOf ?? undefined,
        relations: nextRelations.length > 0 ? nextRelations : undefined,
        sensitiveWarning: sensitive.sensitive ? sensitive.reasons : undefined,
        aiStatus: processing ? 'pending' : nextClassification.ai.status,
        aiReason: processing ? 'AI 正在整理条目…' : nextClassification.ai.reason,
        ...(processing ? { processing: true } : {}),
        autoSaveMs: 5000,
        queuedMoreCount: 0
      })

      const canOpenEarlyCard =
        Boolean(this.deps.updateCard) &&
        !duplicateOf &&
        !data.skipAiClassification &&
        cfg.aiEnabled &&
        !isPrivateRequested &&
        !sensitive.sensitive &&
        aiSpaceNames.length > 0 &&
        (!data.isImage || this.deps.ai.hasVisionProvider())

      let earlyCardPromise: Promise<KbCardDecision> | null = null
      if (canOpenEarlyCard) {
        const earlyClassification = buildInboxFallback(fallbackInput, 'pending', 'AI 正在整理条目…')
        earlyCardPromise = this.deps.confirmCard(
          makeCardPayload(
            earlyClassification,
            job.privacy === 'private' ? 'private' : job.privacy,
            [],
            null,
            true,
            Object.fromEntries(spaceNames.map((sp) => [sp, []]))
          )
        )
        earlyCardPromise.catch(() => {})
        await this.deps.jobManager.updateJob(job.id, {
          state: 'awaiting_confirm',
          classification: compactClassification(earlyClassification)
        })
      }

      const ctx = await this.getKbContext(cfg.rootDir, aiSpaceNames)
      let classification: KbClassifyResult
      if (data.skipAiClassification) {
        classification = buildInboxFallback(
          { ...fallbackInput, titleOverride: preferredTitle ?? fallbackInput.titleOverride },
          'pending',
          `未解析正文（${data.skipAiClassification}），仅记录引用`
        )
      } else if (!cfg.aiEnabled || isPrivateRequested) {
        classification = buildInboxFallback(
          fallbackInput,
          'skipped',
          isPrivateRequested ? '私密条目不发送至云端模型' : '已关闭 AI 处理'
        )
      } else if (sensitive.sensitive) {
        classification = buildInboxFallback(fallbackInput, 'skipped', sensitive.reasons.join('；'))
      } else if (aiSpaceNames.length === 0) {
        classification = buildInboxFallback(fallbackInput, 'pending', '没有可用的非私密空间，已放入收件箱')
      } else if (data.isImage && !this.deps.ai.hasVisionProvider()) {
        classification = buildInboxFallback(fallbackInput, 'pending', '未配置支持图片输入的模型')
      } else if (!(await this.deps.ai.ensureCloudConsent({ isImage: data.isImage }))) {
        classification = buildInboxFallback(fallbackInput, 'skipped', '未授权云端模型处理')
      } else {
        classification = await classifyWithFallback(this.deps.ai, {
          spaces: aiSpaceNames,
          categoryTree: ctx.categoryTree,
          topTags: ctx.topTags,
          entryTypes: cfg.entryTypes,
          sourceType: job.sourceType,
          sourceName: job.sourceName,
          text: data.extractedText,
          imageDataUrl: data.imageDataUrl,
          isImage: data.isImage
        })
      }

      if (!sensitive.sensitive) {
        if (preferredTitle) {
          classification = { ...classification, title: preferredTitle }
        }
        if (validPreferredSpace && classification.space !== validPreferredSpace) {
          classification = {
            ...classification,
            space: validPreferredSpace,
            category: '',
            isNewCategory: false
          }
        }
      }

      await this.deps.jobManager.updateJob(job.id, {
        state: 'awaiting_confirm',
        classification: compactClassification(classification)
      })

      const flatTree: Record<string, string[]> = {}
      for (const sp of spaceNames) {
        flatTree[sp] = (ctx.categoryTree[sp] ?? []).map((c) => c.path)
      }

      const classifiedSpaceCfg = cfg.spaces.find((s) => s.name === classification.space)
      const suggestedPrivacy: KbPrivacy = sensitive.sensitive
        ? 'private'
        : job.privacy === 'private'
          ? 'private'
          : (classifiedSpaceCfg?.defaultPrivacy ?? job.privacy)

      let relations: KbRelationAssessment[] = []
      if (
        !duplicateOf &&
        cfg.aiEnabled &&
        suggestedPrivacy !== 'private' &&
        classification.ai.status === 'done' &&
        classification.space !== KB_RESERVED_INBOX_SPACE &&
        this.deps.searchForRelations
      ) {
        try {
          if (!(await this.deps.ai.ensureCloudConsent({ isImage: false }))) {
            throw new Error('未授权对话模型处理')
          }
          const candidates = await findRelationCandidates(cfg.rootDir, this.deps.searchForRelations, {
            space: classification.space,
            title: classification.title,
            summary: classification.summary,
            minSimilarity: this.deps.getRelationMinSimilarity?.()
          })
          if (candidates.length > 0) {
            const assessed = await assessKnowledgeRelations(
              this.deps.ai,
              {
                title: classification.title,
                space: classification.space,
                category: classification.category,
                type: classification.type,
                summary: classification.summary,
                content: data.isImage ? (classification.content ?? '') : data.extractedText
              },
              candidates
            )
            relations = assessed.filter((r) => r.relation !== 'unrelated')
          }
        } catch {
          relations = []
        }
      }

      const semanticDuplicate = relations.find((r) => r.relation === 'duplicate')
      const effectiveDuplicateOf =
        duplicateOf ??
        (semanticDuplicate ? { path: semanticDuplicate.targetPath, title: semanticDuplicate.targetTitle } : null)

      const readyPayload = makeCardPayload(
        classification,
        suggestedPrivacy,
        relations,
        effectiveDuplicateOf,
        false,
        flatTree
      )
      let decision: KbCardDecision
      if (earlyCardPromise) {
        // Replace the placeholder card in place. If the user canceled while AI
        // was running, updateCard returns false and the already-settled promise
        // yields the cancel decision below.
        this.deps.updateCard?.(readyPayload)
        decision = await earlyCardPromise
      } else {
        decision = await this.deps.confirmCard(readyPayload)
      }

      if (decision.action === 'open-existing' && effectiveDuplicateOf) {
        await this.deps.onOpenEntry?.(effectiveDuplicateOf.path)
        await this.deps.jobManager.cleanupInboxPayload(job.id)
        return this.deps.jobManager.updateJob(job.id, { state: 'canceled' })
      }

      if (decision.action === 'cancel') {
        await this.deps.jobManager.cleanupInboxPayload(job.id)
        return this.deps.jobManager.updateJob(job.id, { state: 'canceled' })
      }

      if (decision.action === 'merge-existing') {
        if (sensitive.sensitive) {
          throw new Error('敏感内容不能合并到已有条目')
        }
        const mergeTargetPath = decision.mergeTargetPath?.trim()
        if (!mergeTargetPath) {
          throw new Error('合并目标条目路径不能为空')
        }
        const { normalizedRel } = validateEditableEntryPath(cfg.rootDir, mergeTargetPath)
        const rawContent = data.isImage ? (classification.content ?? '') : data.extractedText
        this.assertRootUnchanged(cfg.rootDir)
        const merged = await this.serializeWrite(() =>
          mergeIntoExistingEntry(cfg.rootDir, normalizedRel, {
            title: decision.overrides?.title?.trim() || classification.title,
            summary: classification.summary,
            rawContent
          })
        )
        await this.deps.jobManager.cleanupInboxPayload(job.id)
        if (data.sourceSha256) {
          await this.deps.jobManager.registerContentHash(
            data.sourceSha256,
            merged.updatedPath,
            decision.overrides?.title?.trim() || classification.title
          )
        }
        const updated = await this.deps.jobManager.updateJob(job.id, {
          state: 'written',
          contentSha256: data.sourceSha256,
          extractedText: undefined,
          classification: compactClassification(classification),
          privacy: suggestedPrivacy,
          writtenPath: merged.updatedPath,
          mergedIntoPath: merged.updatedPath,
          relationSnapshots: [merged.snapshot],
          writtenAt: Date.now()
        })
        if (this.isRootCurrent(cfg.rootDir)) {
          await this.deps.onEntryWritten?.(merged.updatedPath)
        }
        return updated
      }

      const finalTitle = decision.overrides?.title?.trim() || classification.title
      const overrideSpace = decision.overrides?.space?.trim()
      const finalSpace =
        overrideSpace && (overrideSpace === KB_RESERVED_INBOX_SPACE || spaceNames.includes(overrideSpace))
          ? overrideSpace
          : classification.space
      const finalCategory =
        decision.overrides?.category !== undefined ? decision.overrides.category : classification.category
      let activeEntryTypes: KbEntryTypeConfig[] = this.deps.configStore.getConfig().entryTypes
      let finalType = decision.overrides?.type ?? classification.type
      if (decision.adoptSuggestedType && classification.suggestedNewType) {
        const suggested = classification.suggestedNewType
        const newType: KbEntryTypeConfig = {
          id: suggested.id,
          label: suggested.label,
          ...(suggested.description ? { description: suggested.description } : {}),
          fields: suggested.fields.map((f) => ({ key: f.key, label: f.label, kind: f.kind }))
        }
        try {
          const { entryTypes } = await this.deps.configStore.addEntryTypeIfRoom(newType)
          activeEntryTypes = entryTypes
          finalType = activeEntryTypes.some((t) => t.id === suggested.id) ? suggested.id : classification.type
        } catch {
          activeEntryTypes = this.deps.configStore.getConfig().entryTypes
          finalType = classification.type
        }
      }
      if (!activeEntryTypes.some((t) => t.id === finalType)) {
        finalType = activeEntryTypes.some((t) => t.id === classification.type)
          ? classification.type
          : 'knowledge'
      }
      const finalTags = decision.overrides?.tags ?? classification.tags
      const finalSpaceCfg = cfg.spaces.find((s) => s.name === finalSpace)
      const defaultFinalPrivacy: KbPrivacy = sensitive.sensitive
        ? 'private'
        : job.privacy === 'private'
          ? 'private'
          : (finalSpaceCfg?.defaultPrivacy ?? job.privacy)
      // Detected secrets/PII must never be downgraded to normal by a card override.
      const finalPrivacy: KbPrivacy = sensitive.sensitive
        ? 'private'
        : (decision.overrides?.privacy ?? defaultFinalPrivacy)
      const effectiveFileIngestMode: KbFileIngestMode | undefined =
        job.sourceType === 'file'
          ? decision.overrides?.fileIngestMode === 'copy' || decision.overrides?.fileIngestMode === 'link'
            ? decision.overrides.fileIngestMode
            : (cfg.fileIngestMode ?? DEFAULT_FILE_INGEST_MODE)
          : undefined
      const shouldOmitFileAttachment = job.sourceType === 'file' && effectiveFileIngestMode === 'link'

      const actionableRelations = relations.filter(
        (r) => r.relation === 'supplement' || r.relation === 'update' || r.relation === 'conflict'
      )

      this.assertRootUnchanged(cfg.rootDir)
      const { written, relationSnapshots, relationUpdatedPaths } = await this.serializeWrite(async () => {
        this.assertRootUnchanged(cfg.rootDir)
        const result = await writeKbEntryAtomic(cfg.rootDir, {
          title: finalTitle,
          space: finalSpace,
          category: finalCategory,
          type: finalType,
          tags: finalTags,
          privacy: finalPrivacy,
          source: {
            type: job.sourceType,
            name: job.sourceName,
            path: job.sourcePath,
            size: data.sourceSize,
            ...(data.sourceMtime !== undefined ? { mtime: data.sourceMtime } : {}),
            ...(effectiveFileIngestMode !== undefined ? { mode: effectiveFileIngestMode } : {}),
            sha256: data.sourceSha256
          },
          attachmentBytes: shouldOmitFileAttachment ? undefined : data.attachmentBytes,
          attachmentName: shouldOmitFileAttachment ? undefined : data.attachmentName,
          isImageAttachment: data.isImage,
          maxAttachmentBytes: cfg.maxAttachmentBytes,
          summary: classification.summary,
          fields: classification.fields,
          rawContent: data.isImage ? (classification.content ?? '') : data.extractedText,
          ai: classification.ai,
          entryTypes: activeEntryTypes
        })
        if (!duplicateOf) {
          await this.deps.jobManager.registerContentHash(
            data.sourceSha256,
            result.relativePath,
            result.frontMatter.title
          )
        }
        let snapshots: KbRelationUndoSnapshot[] = []
        let updatedPaths: string[] = []
        if (finalPrivacy !== 'private' && actionableRelations.length > 0) {
          const applied = await applyRelationActions(cfg.rootDir, result.relativePath, actionableRelations)
          snapshots = applied.snapshots
          updatedPaths = applied.updatedPaths
        }
        return { written: result, relationSnapshots: snapshots, relationUpdatedPaths: updatedPaths }
      })

      await this.deps.jobManager.cleanupInboxPayload(job.id)
      const updated = await this.deps.jobManager.updateJob(job.id, {
        state: 'written',
        contentSha256: data.sourceSha256,
        extractedText: undefined,
        classification: compactClassification(classification),
        privacy: finalPrivacy,
        writtenPath: written.relativePath,
        attachmentPath: written.attachmentRelPath,
        ...(relationSnapshots.length > 0 ? { relationSnapshots } : {}),
        ...(effectiveFileIngestMode !== undefined ? { fileIngestMode: effectiveFileIngestMode } : {}),
        ...(data.sourceMtime !== undefined ? { sourceMtime: data.sourceMtime } : {}),
        writtenAt: Date.now()
      })
      if (this.isRootCurrent(cfg.rootDir)) {
        await this.deps.onEntryWritten?.(written.relativePath)
      }
      if (relationUpdatedPaths.length > 0 && this.isRootCurrent(cfg.rootDir)) {
        if (this.deps.onEntriesChanged) {
          await this.deps.onEntriesChanged(relationUpdatedPaths)
        } else if (this.deps.onEntryWritten) {
          for (const rel of relationUpdatedPaths) {
            if (rel !== written.relativePath) {
              await this.deps.onEntryWritten(rel)
            }
          }
        }
      }
      return updated
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      await this.deps.jobManager.updateJob(job.id, { state: 'failed', error: msg }).catch(() => {})
      throw error
    }
  }

  /** Re-run AI classification on an existing entry (typically in Inbox with `ai.status: pending`) and move it into its classified space/category. */
  public async reprocessPendingEntry(relativePath: string): Promise<ReprocessEntryResult> {
    const cfg = this.deps.configStore.getConfig()
    const spaceNames = cfg.spaces.map((s) => s.name)
    const { normalizedRel: normalizedOldPath, absPath: oldAbsPath } = validateEditableEntryPath(
      cfg.rootDir,
      relativePath.replace(/\\/g, '/')
    )
    const md = await readFile(oldAbsPath, 'utf8')
    const { frontMatter, body } = parseEntryMarkdown(md)

    if (frontMatter.privacy === 'private') {
      throw new Error('私密条目不能发送至云端模型')
    }
    if (!cfg.aiEnabled) {
      throw new Error('已关闭 AI 处理')
    }

    const rawSource =
      frontMatter.source && typeof frontMatter.source === 'object' && !Array.isArray(frontMatter.source)
        ? (frontMatter.source as Partial<KbSourceMeta>)
        : {}
    const sourceType: KbSourceType =
      rawSource.type === 'screenshot' ||
      rawSource.type === 'clipboard' ||
      rawSource.type === 'file' ||
      rawSource.type === 'mcp' ||
      rawSource.type === 'confluence' ||
      rawSource.type === 'jira'
        ? rawSource.type
        : 'file'
    const sourceName = typeof rawSource.name === 'string' ? rawSource.name : undefined

    let isImage = false
    let imageDataUrl: string | undefined
    let attachmentRelFromRoot: string | undefined
    if (typeof frontMatter.attachment === 'string' && frontMatter.attachment.trim()) {
      const canonicalRoot = realpathSync(cfg.rootDir)
      const resolvedAttachment = path.resolve(path.dirname(oldAbsPath), frontMatter.attachment.trim())
      const relFromRoot = path.relative(canonicalRoot, resolvedAttachment).replace(/\\/g, '/')
      const safeAttachmentAbs = workspaceChild(cfg.rootDir, relFromRoot, false)
      attachmentRelFromRoot = relFromRoot
      const attachmentBytes = await readFile(safeAttachmentAbs)
      if (detectImageMime(attachmentBytes)) {
        isImage = true
        const prepped = await prepareImageForVision(attachmentBytes, this.deps.resizeImage)
        imageDataUrl = prepped.dataUrl
      }
    }

    const extractedText = extractRawContentSection(body, isImage)
    if (!isImage) {
      const sensitive = detectSensitiveContent(extractedText)
      if (sensitive.sensitive) {
        throw new Error(`检测到敏感内容（${sensitive.reasons.join('；')}），不能发送至云端模型`)
      }
    }

    if (isImage && !this.deps.ai.hasVisionProvider()) {
      return {
        updated: false,
        relativePath: normalizedOldPath,
        previousPath: normalizedOldPath,
        classification: buildInboxFallback({ sourceType, sourceName, text: extractedText, isImage }, 'pending', '未配置支持图片输入的模型')
      }
    }

    if (!(await this.deps.ai.ensureCloudConsent({ isImage }))) {
      return {
        updated: false,
        relativePath: normalizedOldPath,
        previousPath: normalizedOldPath,
        classification: buildInboxFallback({ sourceType, sourceName, text: extractedText, isImage }, 'skipped', '未授权云端模型处理')
      }
    }

    const ctx = await this.getKbContext(cfg.rootDir, spaceNames)
    const classification = await classifyWithFallback(this.deps.ai, {
      spaces: spaceNames,
      categoryTree: ctx.categoryTree,
      topTags: ctx.topTags,
      entryTypes: cfg.entryTypes,
      sourceType,
      sourceName,
      text: extractedText,
      imageDataUrl,
      isImage
    })

    if (classification.ai.status !== 'done') {
      return {
        updated: false,
        relativePath: normalizedOldPath,
        previousPath: normalizedOldPath,
        classification
      }
    }

    const newRelativePath = await this.serializeWrite(async () => {
      this.assertRootUnchanged(cfg.rootDir)
      const safeSpace = sanitizePathSegment(classification.space, 40) || KB_RESERVED_INBOX_SPACE
      const safeCategory = sanitizeCategoryPath(classification.category)
      const safeTitle = sanitizePathSegment(classification.title, 80) || '未命名条目'
      const capturedAt =
        typeof frontMatter.capturedAt === 'string' && frontMatter.capturedAt
          ? frontMatter.capturedAt
          : new Date().toISOString()
      const datePrefix = capturedAt.slice(0, 10)
      const dirRel = safeCategory ? `${safeSpace}/${safeCategory}` : safeSpace
      const targetDirAbs = workspaceChild(cfg.rootDir, dirRel, false)
      await mkdir(targetDirAbs, { recursive: true })

      let candidateRel = `${dirRel}/${datePrefix}-${safeTitle}.md`
      let suffix = 2
      while (candidateRel !== normalizedOldPath && existsSync(workspaceChild(cfg.rootDir, candidateRel, false))) {
        candidateRel = `${dirRel}/${datePrefix}-${safeTitle}-${suffix}.md`
        suffix += 1
      }
      const newAbsPath = workspaceChild(cfg.rootDir, candidateRel, false)
      const attachmentFromEntry = attachmentRelFromRoot
        ? path.posix.relative(path.posix.dirname(candidateRel), attachmentRelFromRoot)
        : undefined
      const rawContent = isImage ? (classification.content ?? '') : extractedText
      const sourceSha256 = typeof rawSource.sha256 === 'string' ? rawSource.sha256 : ''
      const contentHash = createHash('sha256')
        .update(rawContent || '')
        .update('\0')
        .update(sourceSha256)
        .digest('hex')

      const nextPrivacy: KbPrivacy = cfg.spaces.find((s) => s.name === safeSpace)?.defaultPrivacy ?? 'normal'
      const nextFrontMatter: KbFrontMatter = {
        title: classification.title.trim() || safeTitle,
        space: safeSpace,
        category: safeCategory,
        type: classification.type,
        tags: classification.tags.slice(0, 5),
        privacy: nextPrivacy,
        status: (frontMatter.status === 'superseded' ? 'superseded' : 'active') as KbEntryStatus,
        supersedes: normalizeStringArray(frontMatter.supersedes),
        supersededBy: typeof frontMatter.supersededBy === 'string' ? frontMatter.supersededBy : null,
        related: normalizeStringArray(frontMatter.related),
        source: {
          type: sourceType,
          ...(sourceName ? { name: sourceName } : {}),
          ...(typeof rawSource.path === 'string' ? { path: rawSource.path } : {}),
          ...(typeof rawSource.size === 'number' ? { size: rawSource.size } : {}),
          ...(typeof rawSource.mtime === 'number' ? { mtime: rawSource.mtime } : {}),
          ...(rawSource.mode === 'link' || rawSource.mode === 'copy' ? { mode: rawSource.mode } : {}),
          sha256: sourceSha256
        },
        ...(attachmentFromEntry ? { attachment: attachmentFromEntry } : {}),
        capturedAt,
        updatedAt: new Date().toISOString(),
        ai: classification.ai,
        contentHash
      }

      const nextMarkdown = renderEntryMarkdown(
        nextFrontMatter,
        {
          summary: classification.summary,
          fields: classification.fields,
          rawContent,
          imageRelPath: isImage ? attachmentFromEntry : undefined
        },
        cfg.entryTypes
      )
      await atomicWriteUtf8(newAbsPath, nextMarkdown)
      if (candidateRel !== normalizedOldPath) {
        await unlink(oldAbsPath).catch(() => {})
      }
      if (sourceSha256) {
        await this.deps.jobManager.registerContentHash(sourceSha256, candidateRel, nextFrontMatter.title)
      }
      return candidateRel
    })

    await this.deps.onEntryWritten?.(newRelativePath)
    return {
      updated: true,
      relativePath: newRelativePath,
      previousPath: normalizedOldPath,
      classification
    }
  }

  public async undoJob(jobId: string): Promise<KbJobRecord> {
    const { reverted, restoredPaths } = await this.serializeWrite(async () => {
      const before = await this.deps.jobManager.getJob(jobId)
      const nextReverted = await this.deps.jobManager.undoJob(jobId)
      const paths: string[] = []
      if (nextReverted.state === 'reverted' && before?.relationSnapshots && before.relationSnapshots.length > 0) {
        const cfg = this.deps.configStore.getConfig()
        paths.push(
          ...new Set(
            before.relationSnapshots
              .map((snap) => snap.relativePath)
              .filter((rel) => {
                try {
                  return existsSync(workspaceChild(cfg.rootDir, rel, false))
                } catch {
                  return false
                }
              })
          )
        )
      }
      return { reverted: nextReverted, restoredPaths: paths }
    })

    if (restoredPaths.length > 0) {
      if (this.deps.onEntriesChanged) {
        await this.deps.onEntriesChanged(restoredPaths)
      } else if (this.deps.onEntryWritten) {
        for (const rel of restoredPaths) {
          await this.deps.onEntryWritten(rel)
        }
      }
    }
    return reverted
  }
}
