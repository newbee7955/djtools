import { createHash, randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import path from 'node:path'
import {
  DEFAULT_FILE_INGEST_MODE,
  KB_RESERVED_INBOX_SPACE,
  type KbCardDecision,
  type KbCardPayload,
  type KbClassifyResult,
  type KbEntryStatus,
  type KbFileIngestMode,
  type KbFrontMatter,
  type KbJobRecord,
  type KbPrivacy,
  type KbSourceMeta,
  type KbSourceType
} from '../../shared/kb.ts'
import type { KbConfigStore } from './kb-config.ts'
import { initKbDirectory } from './kb-config.ts'
import { detectSensitiveContent } from './sensitive.ts'
import {
  parseEntryMarkdown,
  renderEntryMarkdown,
  sanitizeCategoryPath,
  sanitizePathSegment,
  scanKbContext,
  writeKbEntryAtomic
} from './entry-writer.ts'
import { detectImageMime, prepareImageForVision, type ImageResizer } from './image-prep.ts'
import { buildInboxFallback, classifyWithFallback, type ClassifyDeps } from './classify.ts'
import { parseFileForKb } from './parsers/index.ts'
import type { KbJobManager } from './jobs.ts'
import { workspaceChild } from '../services/workspace-path.ts'

export interface KbPipelineAiAdapter extends ClassifyDeps {
  ensureCloudConsent: (options?: { isImage?: boolean }) => Promise<boolean>
}

export interface KbIngestPipelineDeps {
  configStore: KbConfigStore
  jobManager: KbJobManager
  ai: KbPipelineAiAdapter
  confirmCard: (payload: KbCardPayload) => Promise<KbCardDecision>
  resizeImage?: ImageResizer
  onOpenEntry?: (relativePath: string, heading?: string) => void | Promise<void>
  onEntryWritten?: (relativePath: string) => void | Promise<void>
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

/**
 * Pure-Node ingestion orchestrator: handles text, images (direct vision), and parsed files,
 * running SHA-256 deduplication, sensitive-content gating, AI classification, confirmation cards,
 * atomic Markdown/attachment writes, pending-entry reprocessing, and 24-hour undo.
 */
export class KbIngestPipeline {
  private readonly deps: KbIngestPipelineDeps
  private writeQueue: Promise<unknown> = Promise.resolve()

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

  public async ingestText(input: {
    text: string
    sourceType: KbSourceType
    sourceName?: string
    privacy?: KbPrivacy
  }): Promise<KbJobRecord> {
    if (typeof input.text !== 'string' || !input.text.trim()) {
      throw new Error('收录文本不能为空')
    }
    const cfg = this.deps.configStore.getConfig()
    await initKbDirectory(cfg.rootDir, cfg.spaces)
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
      sourceSize: Buffer.byteLength(input.text, 'utf8')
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
    await initKbDirectory(cfg.rootDir, cfg.spaces)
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

  public async ingestFile(filePath: string, privacy?: KbPrivacy): Promise<KbJobRecord> {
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
    await initKbDirectory(cfg.rootDir, cfg.spaces)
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
    }
  ): Promise<KbJobRecord> {
    try {
      const cfg = this.deps.configStore.getConfig()
      const spaceNames = cfg.spaces.map((s) => s.name)
      const duplicateOf = await this.deps.jobManager.findDuplicateBySha256(data.sourceSha256)
      const sensitive = data.isImage ? { sensitive: false, reasons: [] } : detectSensitiveContent(data.extractedText)

      await this.deps.jobManager.updateJob(job.id, {
        state: 'extracted',
        contentSha256: data.sourceSha256,
        extractedText: data.extractedText,
        duplicateOf: duplicateOf ?? undefined,
        sensitiveReasons: sensitive.reasons,
        ...(data.sourceMtime !== undefined ? { sourceMtime: data.sourceMtime } : {})
      })

      const ctx = await scanKbContext(cfg.rootDir, spaceNames)
      const fallbackInput = {
        sourceType: job.sourceType,
        sourceName: job.sourceName,
        text: data.extractedText,
        isImage: data.isImage,
        titleOverride: sensitive.sensitive ? '敏感内容（待人工整理）' : undefined
      }
      let classification: KbClassifyResult
      if (!cfg.aiEnabled || job.privacy === 'private') {
        classification = buildInboxFallback(
          fallbackInput,
          'skipped',
          job.privacy === 'private' ? '私密条目不发送至云端模型' : '已关闭 AI 处理'
        )
      } else if (sensitive.sensitive) {
        classification = buildInboxFallback(fallbackInput, 'skipped', sensitive.reasons.join('；'))
      } else if (data.isImage && !this.deps.ai.hasVisionProvider()) {
        classification = buildInboxFallback(fallbackInput, 'pending', '未配置支持图片输入的模型')
      } else if (!(await this.deps.ai.ensureCloudConsent({ isImage: data.isImage }))) {
        classification = buildInboxFallback(fallbackInput, 'skipped', '未授权云端模型处理')
      } else {
        classification = await classifyWithFallback(this.deps.ai, {
          spaces: spaceNames,
          categoryTree: ctx.categoryTree,
          topTags: ctx.topTags,
          sourceType: job.sourceType,
          sourceName: job.sourceName,
          text: data.extractedText,
          imageDataUrl: data.imageDataUrl,
          isImage: data.isImage
        })
      }

      await this.deps.jobManager.updateJob(job.id, {
        state: 'awaiting_confirm',
        classification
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

      const defaultFileIngestMode: KbFileIngestMode | undefined =
        job.sourceType === 'file' ? (cfg.fileIngestMode ?? DEFAULT_FILE_INGEST_MODE) : undefined

      const decision = await this.deps.confirmCard({
        jobId: job.id,
        title: classification.title,
        space: classification.space,
        category: classification.category,
        isNewCategory: classification.isNewCategory,
        type: classification.type,
        tags: classification.tags,
        privacy: suggestedPrivacy,
        summaryFirstLine: classification.summary.split(/\r?\n/)[0] ?? '',
        spaces: spaceNames,
        categoryTree: flatTree,
        sourceType: job.sourceType,
        sourcePath: job.sourcePath,
        fileIngestMode: defaultFileIngestMode,
        duplicateOf: duplicateOf ?? undefined,
        sensitiveWarning: sensitive.sensitive ? sensitive.reasons : undefined,
        aiStatus: classification.ai.status,
        aiReason: classification.ai.reason,
        autoSaveMs: 5000,
        queuedMoreCount: 0
      })

      if (decision.action === 'open-existing' && duplicateOf) {
        await this.deps.onOpenEntry?.(duplicateOf.path)
        await this.deps.jobManager.cleanupInboxPayload(job.id)
        return this.deps.jobManager.updateJob(job.id, { state: 'canceled' })
      }

      if (decision.action === 'cancel') {
        await this.deps.jobManager.cleanupInboxPayload(job.id)
        return this.deps.jobManager.updateJob(job.id, { state: 'canceled' })
      }

      const finalTitle = decision.overrides?.title?.trim() || classification.title
      const overrideSpace = decision.overrides?.space?.trim()
      const finalSpace =
        overrideSpace && (overrideSpace === KB_RESERVED_INBOX_SPACE || spaceNames.includes(overrideSpace))
          ? overrideSpace
          : classification.space
      const finalCategory =
        decision.overrides?.category !== undefined ? decision.overrides.category : classification.category
      const finalType = decision.overrides?.type ?? classification.type
      const finalTags = decision.overrides?.tags ?? classification.tags
      const finalSpaceCfg = cfg.spaces.find((s) => s.name === finalSpace)
      const defaultFinalPrivacy: KbPrivacy = sensitive.sensitive
        ? 'private'
        : job.privacy === 'private'
          ? 'private'
          : (finalSpaceCfg?.defaultPrivacy ?? job.privacy)
      const finalPrivacy = decision.overrides?.privacy ?? defaultFinalPrivacy
      const effectiveFileIngestMode: KbFileIngestMode | undefined =
        job.sourceType === 'file'
          ? decision.overrides?.fileIngestMode === 'copy' || decision.overrides?.fileIngestMode === 'link'
            ? decision.overrides.fileIngestMode
            : (cfg.fileIngestMode ?? DEFAULT_FILE_INGEST_MODE)
          : undefined
      const shouldOmitFileAttachment = job.sourceType === 'file' && effectiveFileIngestMode === 'link'

      const written = await this.serializeWrite(async () => {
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
          ai: classification.ai
        })
        if (!duplicateOf) {
          await this.deps.jobManager.registerContentHash(
            data.sourceSha256,
            result.relativePath,
            result.frontMatter.title
          )
        }
        return result
      })

      await this.deps.jobManager.cleanupInboxPayload(job.id)
      const updated = await this.deps.jobManager.updateJob(job.id, {
        state: 'written',
        privacy: finalPrivacy,
        writtenPath: written.relativePath,
        attachmentPath: written.attachmentRelPath,
        ...(effectiveFileIngestMode !== undefined ? { fileIngestMode: effectiveFileIngestMode } : {}),
        ...(data.sourceMtime !== undefined ? { sourceMtime: data.sourceMtime } : {}),
        writtenAt: Date.now()
      })
      await this.deps.onEntryWritten?.(written.relativePath)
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
    const normalizedOldPath = relativePath.replace(/\\/g, '/')
    const oldAbsPath = workspaceChild(cfg.rootDir, normalizedOldPath, false)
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
      rawSource.type === 'screenshot' || rawSource.type === 'clipboard' || rawSource.type === 'file' || rawSource.type === 'mcp'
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

    const ctx = await scanKbContext(cfg.rootDir, spaceNames)
    const classification = await classifyWithFallback(this.deps.ai, {
      spaces: spaceNames,
      categoryTree: ctx.categoryTree,
      topTags: ctx.topTags,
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

      const nextMarkdown = renderEntryMarkdown(nextFrontMatter, {
        summary: classification.summary,
        fields: classification.fields,
        rawContent,
        imageRelPath: isImage ? attachmentFromEntry : undefined
      })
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
    return this.deps.jobManager.undoJob(jobId)
  }
}
