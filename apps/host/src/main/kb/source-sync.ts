import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { lstat, mkdir, open, readdir, readFile, rename, unlink } from 'node:fs/promises'
import path from 'node:path'
import {
  DEFAULT_KB_SPACES,
  MAX_PARSE_FILE_BYTES,
  type KbFileIngestMode,
  type KbFrontMatter,
  type KbSourceEntryStatus,
  type KbSourceSyncOptions,
  type KbSourceSyncResult,
  type KbSourceSyncState
} from '../../shared/kb.ts'
import type { KbConfigStore } from './kb-config.ts'
import type { KbPipelineAiAdapter } from './kb-ingest-pipeline.ts'
import { classifyWithFallback } from './classify.ts'
import {
  normalizeParsedFrontMatter,
  parseEntryMarkdown,
  renderEntryMarkdown,
  replaceRawContentSection,
  scanKbContext,
  serializeEntryMarkdown,
  updateEntryFrontMatterAtomic,
  validateEditableEntryPath
} from './entry-writer.ts'
import { prepareImageForVision, type ImageResizer } from './image-prep.ts'
import { parseFileForKb } from './parsers/index.ts'
import { detectSensitiveContent } from './sensitive.ts'
import { workspaceChild } from '../services/workspace-path.ts'

const MAX_ENTRY_SCAN_BYTES = 10 * 1024 * 1024
const UNC_PATH_RE = /^(?:\\\\|\/\/)/

function isSafeLocalSourcePath(rawPath: string): boolean {
  return Boolean(rawPath) && path.isAbsolute(rawPath) && !UNC_PATH_RE.test(rawPath)
}

const SYNC_STATE_PRIORITY: Record<KbSourceSyncState, number> = {
  modified: 0,
  missing: 1,
  synced: 2
}

const STANDARD_TEMPLATE_HEADINGS = new Set([
  '现象',
  '环境',
  '原因',
  '解决方案',
  '参考',
  '要点',
  '详细内容',
  '适用场景',
  '日期',
  '事项',
  '结论或感想',
  '待跟进',
  '内容',
  '下一步',
  '原文',
  '原始内容'
])

export interface KbSourceSyncDeps {
  configStore?: Pick<KbConfigStore, 'getConfig'>
  ai?: KbPipelineAiAdapter
  resizeImage?: ImageResizer
  onEntryUpdated?: (relativePath: string) => void | Promise<void>
}

async function computeFileSha256Stream(filePath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

async function atomicWriteAttachment(rootDir: string, relPath: string, bytes: Buffer): Promise<void> {
  const absPath = workspaceChild(rootDir, relPath, false)
  if (existsSync(absPath)) return
  await mkdir(path.dirname(absPath), { recursive: true })
  const tempPath = `${absPath}.${randomUUID()}.tmp`
  const handle = await open(tempPath, 'wx', 0o600)
  try {
    await handle.writeFile(bytes)
    await handle.sync()
    await handle.close()
    await rename(tempPath, absPath)
  } finally {
    await handle.close().catch(() => {})
    await unlink(tempPath).catch(() => {})
  }
}

function buildImageAttachmentRelPath(sha256: string, fileName: string, capturedAt: string): string {
  const date = /^\d{4}-\d{2}-\d{2}/.test(capturedAt) ? capturedAt.slice(0, 10) : new Date().toISOString().slice(0, 10)
  const year = date.slice(0, 4)
  const month = date.slice(5, 7)
  const ext = path.extname(fileName).slice(0, 16).replace(/[^A-Za-z0-9.]/g, '') || '.png'
  const base = path.basename(fileName, path.extname(fileName))
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60) || 'image'
  return `assets/${year}/${month}/${sha256.slice(0, 16)}-${base}${ext}`
}

function extractExistingRawText(body: string, isImage: boolean): string {
  const match = body.match(/(?:^|\r?\n)## (?:原文|原始内容)[ \t]*\r?\n([\s\S]*)$/)
  let section = (match ? match[1] : body).trim()
  if (isImage) {
    section = section.replace(/^!\[[^\]]*\]\((?:<[^>]+>|[^)]+)\)\s*/, '').trim()
  }
  return section === '（无正文）' ? '' : section
}

function detectRawHeading(body: string): '## 原始内容' | '## 原文' {
  const match = body.match(/(?:^|\r?\n)(## (?:原始内容|原文))[ \t]*(?:\r?\n|$)/)
  return match && match[1] === '## 原始内容' ? '## 原始内容' : '## 原文'
}

function extractCustomSectionsBeforeRaw(body: string): string[] {
  const rawMatch = body.match(/(^|\r?\n)## (?:原始内容|原文)[ \t]*(?:\r?\n|$)/)
  const prefix = rawMatch && rawMatch.index !== undefined ? body.slice(0, rawMatch.index) : body
  const lines = prefix.split(/\r?\n/)

  const customSections: string[] = []
  let inFence = false
  let currentHeading: string | null = null
  let currentLines: string[] = []

  const flush = (): void => {
    if (currentHeading !== null && !STANDARD_TEMPLATE_HEADINGS.has(currentHeading)) {
      const text = currentLines.join('\n').trim()
      if (text) customSections.push(text)
    }
    currentHeading = null
    currentLines = []
  }

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence
    }
    if (!inFence) {
      const headingMatch = line.match(/^##\s+(.+?)\s*$/)
      if (headingMatch) {
        flush()
        currentHeading = headingMatch[1].trim()
        currentLines = [line]
        continue
      }
    }
    if (currentHeading !== null) {
      currentLines.push(line)
    }
  }
  flush()
  return customSections
}

function spliceCustomSectionsBeforeRaw(
  body: string,
  customSections: string[],
  rawHeading: '## 原始内容' | '## 原文'
): string {
  let nextBody = body
  const rawMatch = nextBody.match(/(^|\r?\n)(## (?:原始内容|原文))([ \t]*(?:\r?\n|$))/)
  if (!rawMatch || rawMatch.index === undefined) {
    if (customSections.length === 0) return nextBody
    const trimmed = nextBody.replace(/\s+$/, '')
    return `${trimmed}\n\n${customSections.join('\n\n')}\n`
  }

  const before = nextBody.slice(0, rawMatch.index + rawMatch[1].length)
  const after = nextBody.slice(rawMatch.index + rawMatch[1].length + rawMatch[2].length)
  const customBlock = customSections.length > 0 ? `${customSections.join('\n\n')}\n\n` : ''
  nextBody = `${before}${customBlock}${rawHeading}${after}`
  return nextBody
}

function resolveSourceMode(fm: KbFrontMatter): KbFileIngestMode {
  if (fm.source.mode === 'copy' || fm.source.mode === 'link') {
    return fm.source.mode
  }
  return fm.attachment ? 'copy' : 'link'
}

/**
 * Recursively scan KB entries under `rootDir` (excluding `.kb/`, `assets/`, and hidden dirs)
 * and detect sync state (`synced`, `modified`, `missing`) for all entries backed by local files.
 */
export async function scanSourceSyncStatuses(rootDir: string): Promise<KbSourceEntryStatus[]> {
  const results: KbSourceEntryStatus[] = []

  const processFile = async (absFile: string, relPath: string): Promise<void> => {
    try {
      const fileStat = await lstat(absFile)
      if (!fileStat.isFile() || fileStat.size > MAX_ENTRY_SCAN_BYTES) return
      const md = await readFile(absFile, 'utf8')
      const { frontMatter: rawFm } = parseEntryMarkdown(md)
      const fm = normalizeParsedFrontMatter(rawFm)
      if (fm.source.type !== 'file') return
      const sourcePath = typeof fm.source.path === 'string' ? fm.source.path.trim() : ''
      if (!sourcePath) return

      const recordedMtime = fm.source.mtime
      const recordedSize = fm.source.size
      const recordedSha256 = fm.source.sha256

      let state: KbSourceSyncState = 'missing'
      let currentMtime: number | undefined
      let currentSize: number | undefined

      if (isSafeLocalSourcePath(sourcePath)) {
        try {
          const srcStat = await lstat(sourcePath)
          if (!srcStat.isSymbolicLink() && srcStat.isFile()) {
            currentMtime = Math.round(srcStat.mtimeMs)
            currentSize = srcStat.size
            if (
              recordedMtime !== undefined &&
              currentMtime === recordedMtime &&
              recordedSize !== undefined &&
              currentSize === recordedSize
            ) {
              state = 'synced'
            } else {
              const actualSha256 = await computeFileSha256Stream(sourcePath)
              state = recordedSha256 && actualSha256 === recordedSha256 ? 'synced' : 'modified'
            }
          }
        } catch {
          state = 'missing'
        }
      }

      results.push({
        relativePath: relPath,
        title: fm.title.trim() || path.basename(relPath, '.md'),
        space: fm.space,
        category: fm.category,
        sourcePath,
        sourceName: fm.source.name?.trim() || path.basename(sourcePath),
        sourceMode: resolveSourceMode(fm),
        state,
        ...(recordedMtime !== undefined ? { recordedMtime } : {}),
        ...(currentMtime !== undefined ? { currentMtime } : {}),
        ...(recordedSize !== undefined ? { recordedSize } : {}),
        ...(currentSize !== undefined ? { currentSize } : {}),
        privacy: fm.privacy,
        updatedAt: fm.updatedAt || fm.capturedAt
      })
    } catch {
      // Skip unreadable markdown entry
    }
  }

  const walk = async (absDir: string, relDir: string): Promise<void> => {
    let entries
    try {
      entries = await readdir(absDir, { withFileTypes: true })
    } catch {
      return
    }
    const tasks: Promise<void>[] = []
    for (const ent of entries) {
      if (ent.name.startsWith('.') || ent.isSymbolicLink()) continue
      if (ent.isDirectory()) {
        if (!relDir && /^(?:\.kb|assets)$/i.test(ent.name)) continue
        const nextRel = relDir ? `${relDir}/${ent.name}` : ent.name
        tasks.push(walk(path.join(absDir, ent.name), nextRel))
        continue
      }
      if (!ent.isFile() || !ent.name.toLowerCase().endsWith('.md')) continue

      const absFile = path.join(absDir, ent.name)
      const relPath = relDir ? `${relDir}/${ent.name}` : ent.name
      tasks.push(processFile(absFile, relPath))
      // Bound parallelism per directory batch
      if (tasks.length >= 16) {
        await Promise.all(tasks.splice(0, tasks.length))
      }
    }
    if (tasks.length > 0) await Promise.all(tasks)
  }

  await walk(rootDir, '')

  results.sort((a, b) => {
    const prioDiff = SYNC_STATE_PRIORITY[a.state] - SYNC_STATE_PRIORITY[b.state]
    if (prioDiff !== 0) return prioDiff
    const timeDiff = b.updatedAt.localeCompare(a.updatedAt)
    if (timeDiff !== 0) return timeDiff
    return a.relativePath.localeCompare(b.relativePath)
  })

  return results
}

/**
 * Re-parse a file-backed KB entry from its original source file, updating raw content and source metadata
 * atomically while preserving user-edited sections and optionally re-running AI classification.
 */
export async function syncSourceEntry(
  rootDir: string,
  relativePath: string,
  deps: KbSourceSyncDeps,
  options?: KbSourceSyncOptions
): Promise<KbSourceSyncResult> {
  const { normalizedRel, absPath } = validateEditableEntryPath(rootDir, relativePath)
  const existingMd = await readFile(absPath, 'utf8')
  const { frontMatter: rawFm, body: existingBody } = parseEntryMarkdown(existingMd)
  const fm = normalizeParsedFrontMatter(rawFm)

  if (fm.source.type !== 'file' || !fm.source.path?.trim()) {
    return {
      relativePath: normalizedRel,
      updated: false,
      state: 'missing',
      error: '该条目未关联本地源文件'
    }
  }

  const sourcePath = fm.source.path.trim()
  if (!isSafeLocalSourcePath(sourcePath)) {
    return {
      relativePath: normalizedRel,
      updated: false,
      state: 'missing',
      error: '仅支持本地绝对路径的源文件'
    }
  }
  let srcStat
  try {
    srcStat = await lstat(sourcePath)
  } catch {
    return {
      relativePath: normalizedRel,
      updated: false,
      state: 'missing',
      error: '源文件不存在或无法访问'
    }
  }

  if (srcStat.isSymbolicLink() || !srcStat.isFile()) {
    return {
      relativePath: normalizedRel,
      updated: false,
      state: 'missing',
      error: '源文件不存在或无法访问'
    }
  }

  if (srcStat.size > MAX_PARSE_FILE_BYTES) {
    return {
      relativePath: normalizedRel,
      updated: false,
      state: 'modified',
      error: '文件大小超过 100MB 解析上限'
    }
  }

  const newMtime = Math.round(srcStat.mtimeMs)
  const parsed = await parseFileForKb(sourcePath)
  const newSha256 = parsed.sha256 || (await computeFileSha256Stream(sourcePath))
  const newSize = parsed.size

  const cfg = deps.configStore?.getConfig()
  const aiAllowedByConfig = cfg ? cfg.aiEnabled : true
  const wantsAi = Boolean(options?.reprocessAi)
  const canConsiderAi = wantsAi && fm.privacy !== 'private' && Boolean(deps.ai) && aiAllowedByConfig

  let nextRawContent = ''
  let aiReprocessed = false
  let reprocessClassification: Awaited<ReturnType<typeof classifyWithFallback>> | null = null
  let nextAttachmentRelFromRoot: string | undefined = fm.attachment
  let nextImageAiStatus = fm.ai
  const aiSpaceNames = (cfg?.spaces ?? DEFAULT_KB_SPACES)
    .filter((s) => s.defaultPrivacy !== 'private')
    .map((s) => s.name)

  if (parsed.kind === 'image') {
    const existingText = extractExistingRawText(existingBody, true)
    nextRawContent = existingText
    const sourceMode = resolveSourceMode(fm)
    if (sourceMode === 'copy') {
      const attachmentRel = buildImageAttachmentRelPath(parsed.sha256, parsed.fileName, fm.capturedAt)
      await atomicWriteAttachment(rootDir, attachmentRel, parsed.bytes)
      nextAttachmentRelFromRoot = attachmentRel
    } else {
      // Link mode has no archived copy; never keep a stale attachment reference.
      nextAttachmentRelFromRoot = undefined
    }

    if (canConsiderAi && deps.ai && deps.ai.hasVisionProvider() && aiSpaceNames.length > 0) {
      const consented = await deps.ai.ensureCloudConsent({ isImage: true })
      if (consented) {
        const prepped = await prepareImageForVision(parsed.bytes, deps.resizeImage)
        const ctx = await scanKbContext(rootDir, aiSpaceNames)
        const classification = await classifyWithFallback(deps.ai, {
          spaces: aiSpaceNames,
          categoryTree: ctx.categoryTree,
          topTags: ctx.topTags,
          sourceType: 'file',
          sourceName: parsed.fileName,
          imageDataUrl: prepped.dataUrl,
          isImage: true
        })
        if (classification.ai.status === 'done') {
          reprocessClassification = classification
          nextRawContent = classification.content ?? existingText
          nextImageAiStatus = classification.ai
          aiReprocessed = true
        }
      }
    }
    if (!aiReprocessed) {
      nextImageAiStatus = {
        ...fm.ai,
        status: 'pending',
        reason: '源图片已更新，请重新识别图片内容'
      }
    }
  } else {
    nextRawContent = parsed.text
    if (canConsiderAi && deps.ai && aiSpaceNames.length > 0) {
      const sensitive = detectSensitiveContent(parsed.text)
      if (!sensitive.sensitive) {
        const consented = await deps.ai.ensureCloudConsent({ isImage: false })
        if (consented) {
          const ctx = await scanKbContext(rootDir, aiSpaceNames)
          const classification = await classifyWithFallback(deps.ai, {
            spaces: aiSpaceNames,
            categoryTree: ctx.categoryTree,
            topTags: ctx.topTags,
            sourceType: 'file',
            sourceName: parsed.fileName,
            text: parsed.text,
            isImage: false
          })
          if (classification.ai.status === 'done') {
            reprocessClassification = classification
            aiReprocessed = true
          }
        }
      }
    }
  }

  const nextContentHash = createHash('sha256')
    .update(nextRawContent || '')
    .update('\0')
    .update(newSha256)
    .digest('hex')
  const nowIso = new Date().toISOString()
  const imageRelPath =
    parsed.kind === 'image' && nextAttachmentRelFromRoot
      ? path.posix.relative(path.posix.dirname(normalizedRel), nextAttachmentRelFromRoot)
      : undefined

  await updateEntryFrontMatterAtomic(rootDir, normalizedRel, (currentFm, currentBody) => {
    let baseFm = currentFm
    if (parsed.kind === 'image') {
      const { attachment: _oldAttachment, ...withoutAttachment } = currentFm
      baseFm = withoutAttachment
    }
    const nextFm: KbFrontMatter = {
      ...baseFm,
      ...(parsed.kind === 'image' && imageRelPath ? { attachment: imageRelPath } : {}),
      source: {
        ...currentFm.source,
        type: 'file',
        name: currentFm.source.name ?? parsed.fileName,
        path: sourcePath,
        size: newSize,
        mtime: newMtime,
        mode: resolveSourceMode(currentFm),
        sha256: newSha256
      },
      ai: parsed.kind === 'image' ? nextImageAiStatus : currentFm.ai,
      updatedAt: nowIso,
      contentHash: nextContentHash
    }

    if (aiReprocessed && reprocessClassification) {
      nextFm.type = reprocessClassification.type
      if (reprocessClassification.tags.length > 0) {
        nextFm.tags = reprocessClassification.tags.slice(0, 5)
      }
      nextFm.ai = reprocessClassification.ai

      const customSections = extractCustomSectionsBeforeRaw(currentBody)
      const rawHeading = detectRawHeading(currentBody)
      const rendered = renderEntryMarkdown(nextFm, {
        summary: reprocessClassification.summary,
        fields: reprocessClassification.fields,
        rawContent: nextRawContent,
        imageRelPath
      })
      const { body: renderedBody } = parseEntryMarkdown(rendered)
      const nextBody = spliceCustomSectionsBeforeRaw(renderedBody, customSections, rawHeading)
      return { frontMatter: nextFm, body: nextBody }
    }

    const withUpdatedFm = serializeEntryMarkdown(nextFm, currentBody)
    const replacedMd = replaceRawContentSection(withUpdatedFm, nextRawContent, {
      imageRelPath,
      title: nextFm.title
    })
    const { body: nextBody } = parseEntryMarkdown(replacedMd)
    return { frontMatter: nextFm, body: nextBody }
  })

  await deps.onEntryUpdated?.(normalizedRel)
  return {
    relativePath: normalizedRel,
    updated: true,
    state: 'synced',
    aiReprocessed
  }
}

/**
 * Deduplicate `relativePaths` and run `syncSourceEntry` sequentially,
 * catching per-item errors so one failing entry never aborts remaining items.
 */
export async function syncSourceEntriesBatch(
  rootDir: string,
  relativePaths: string[],
  deps: KbSourceSyncDeps,
  options?: KbSourceSyncOptions
): Promise<KbSourceSyncResult[]> {
  const seen = new Set<string>()
  const uniquePaths: string[] = []
  for (const raw of relativePaths) {
    const normalized = String(raw ?? '').replace(/\\/g, '/').trim()
    if (!normalized || seen.has(normalized)) continue
    seen.add(normalized)
    uniquePaths.push(normalized)
  }

  const results: KbSourceSyncResult[] = []
  for (const relPath of uniquePaths) {
    try {
      const res = await syncSourceEntry(rootDir, relPath, deps, options)
      results.push(res)
    } catch (err: unknown) {
      results.push({
        relativePath: relPath,
        updated: false,
        state: 'missing',
        error: err instanceof Error ? err.message : String(err)
      })
    }
  }
  return results
}
