import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readdir, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import type {
  KbFrontMatter,
  KbSourceRemapApplyItem,
  KbSourceRemapApplyResult,
  KbSourceRemapMapping,
  KbSourceRemapMatch,
  KbSourceRemapPreview,
  KbSourceRemapUnmatched
} from '../../shared/kb.ts'
import {
  normalizeParsedFrontMatter,
  parseEntryMarkdown,
  updateEntryFrontMatterAtomic,
  validateEditableEntryPath
} from './entry-writer.ts'
import { scanSourceSyncStatuses } from './source-sync.ts'

export type {
  KbSourceRemapApplyItem,
  KbSourceRemapApplyResult,
  KbSourceRemapMapping,
  KbSourceRemapMatch,
  KbSourceRemapPreview,
  KbSourceRemapUnmatched
} from '../../shared/kb.ts'

const DEFAULT_MAX_SCAN_FILES = 50_000
const MAX_ENTRY_READ_BYTES = 10 * 1024 * 1024
const UNC_PATH_RE = /^(?:\\\\|\/\/)/
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i

const SKIPPED_SCAN_DIRS = new Set([
  '.git',
  'node_modules',
  '.kb',
  '$recycle.bin',
  'system volume information'
])

const CLOUD_SYNC_SEGMENT_PATTERNS: readonly RegExp[] = [
  /^onedrive(?:\s*-\s*.+)?$/i,
  /^dropbox(?:\s*\([^)]+\))?$/i,
  /^icloud\s*drive$/i,
  /^google\s*drive$/i,
  /^百度网盘$/,
  /^baidu(?:net|sync)disk$/i,
  /^(?:我的)?坚果云$/,
  /^nutstore(?:\s+files)?$/i,
  /^nextcloud$/i,
  /^owncloud$/i,
  /^syncthing$/i,
  /^mega(?:sync)?$/i,
  /^box\s+sync$/i
]

function isSafeLocalPath(rawPath: string): boolean {
  const trimmed = typeof rawPath === 'string' ? rawPath.trim() : ''
  if (!trimmed || UNC_PATH_RE.test(trimmed)) return false
  if (!path.isAbsolute(trimmed)) return false
  if (process.platform === 'win32' && !/^[a-zA-Z]:[\\/]/.test(trimmed)) return false
  return true
}

function hasDotSegment(normalizedRel: string): boolean {
  return normalizedRel.split('/').some((seg) => seg.startsWith('.'))
}

function isValidSourceSize(size: unknown): size is number {
  return typeof size === 'number' && Number.isInteger(size) && size > 0
}

function normalizeSha256(sha256: unknown): string | null {
  if (typeof sha256 !== 'string') return null
  const trimmed = sha256.trim()
  return SHA256_HEX_RE.test(trimmed) ? trimmed.toLowerCase() : null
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

function pickBestCandidatePath(candidates: string[], preferredFileNames: string[]): string {
  if (candidates.length === 1) return candidates[0]

  const preferredSet = new Set(
    preferredFileNames
      .map((name) => name.trim().toLowerCase())
      .filter(Boolean)
  )

  const sorted = [...candidates].sort((a, b) => {
    const aPreferred = preferredSet.has(path.basename(a).toLowerCase()) ? 0 : 1
    const bPreferred = preferredSet.has(path.basename(b).toLowerCase()) ? 0 : 1
    if (aPreferred !== bPreferred) return aPreferred - bPreferred
    if (a.length !== b.length) return a.length - b.length
    return a.localeCompare(b)
  })

  return sorted[0]
}

/**
 * Inspect path segments of `rootDir` for known cloud-sync folders (e.g. OneDrive, Dropbox, Nutstore).
 * Returns a concise Chinese warning if matched, otherwise `undefined`.
 */
export function detectCloudSyncWarning(rootDir: string): string | undefined {
  const trimmed = typeof rootDir === 'string' ? rootDir.trim() : ''
  if (!trimmed) return undefined

  const resolved = path.resolve(trimmed)
  const segments = resolved.split(/[\\/]+/).filter(Boolean)

  for (const segment of segments) {
    for (const pattern of CLOUD_SYNC_SEGMENT_PATTERNS) {
      if (pattern.test(segment)) {
        return `检测到知识库位于云盘同步目录（${segment}）内：多端并发同步可能导致 SQLite 索引损坏（损坏时会自动重建，Markdown 原文不受影响）。`
      }
    }
  }

  return undefined
}

interface MissingRemapCandidate {
  relativePath: string
  title: string
  oldSourcePath: string
  sourceName: string
  size: number
  sha256: string
  key: string
}

/**
 * Preview broken file-source remapping by scanning `searchRoot` and matching missing entries
 * strictly by exact byte `size` first and then streaming `SHA-256` digest.
 */
export async function previewSourceRemap(
  rootDir: string,
  searchRoot: string,
  options?: { maxFiles?: number }
): Promise<KbSourceRemapPreview> {
  const trimmedSearchRoot = typeof searchRoot === 'string' ? searchRoot.trim() : ''
  if (!isSafeLocalPath(trimmedSearchRoot)) {
    throw new Error('仅支持本地绝对路径目录作为搜索根目录')
  }
  const resolvedSearchRoot = path.resolve(trimmedSearchRoot)
  if (UNC_PATH_RE.test(resolvedSearchRoot)) {
    throw new Error('仅支持本地绝对路径目录作为搜索根目录')
  }

  let searchStat
  try {
    searchStat = await lstat(resolvedSearchRoot)
  } catch {
    throw new Error('搜索目录不存在或无法访问')
  }
  if (searchStat.isSymbolicLink()) {
    throw new Error('搜索目录不支持符号链接')
  }
  if (!searchStat.isDirectory()) {
    throw new Error('搜索路径不是有效目录')
  }

  const maxFiles =
    typeof options?.maxFiles === 'number' && Number.isFinite(options.maxFiles) && options.maxFiles > 0
      ? Math.floor(options.maxFiles)
      : DEFAULT_MAX_SCAN_FILES

  const statuses = await scanSourceSyncStatuses(rootDir)
  const missingEntries = statuses.filter((item) => item.state === 'missing')

  const candidates: MissingRemapCandidate[] = []
  const matched: KbSourceRemapMatch[] = []
  const unmatched: KbSourceRemapUnmatched[] = []

  for (const entry of missingEntries) {
    try {
      const { normalizedRel, absPath } = validateEditableEntryPath(rootDir, entry.relativePath)
      const entryStat = await lstat(absPath)
      if (entryStat.isSymbolicLink() || !entryStat.isFile() || entryStat.size > MAX_ENTRY_READ_BYTES) {
        unmatched.push({
          relativePath: entry.relativePath,
          title: entry.title,
          oldSourcePath: entry.sourcePath,
          reason: '无法读取条目的源文件元数据'
        })
        continue
      }

      const md = await readFile(absPath, 'utf8')
      const { frontMatter: rawFm } = parseEntryMarkdown(md)
      const fm = normalizeParsedFrontMatter(rawFm)
      const title = fm.title.trim() || entry.title || path.basename(normalizedRel, '.md')
      const oldSourcePath = fm.source.path?.trim() || entry.sourcePath
      const validSize = isValidSourceSize(fm.source.size) ? fm.source.size : null
      const validSha = normalizeSha256(fm.source.sha256)

      if (fm.source.type !== 'file' || validSize === null || !validSha) {
        unmatched.push({
          relativePath: normalizedRel,
          title,
          oldSourcePath,
          reason: '缺少大小或 SHA-256 校验信息'
        })
        continue
      }

      candidates.push({
        relativePath: normalizedRel,
        title,
        oldSourcePath,
        sourceName: fm.source.name?.trim() || path.basename(oldSourcePath),
        size: validSize,
        sha256: validSha,
        key: `${validSize}:${validSha}`
      })
    } catch {
      unmatched.push({
        relativePath: entry.relativePath,
        title: entry.title,
        oldSourcePath: entry.sourcePath,
        reason: '无法读取条目的源文件元数据'
      })
    }
  }

  let scannedFiles = 0
  let truncated = false

  if (candidates.length > 0) {
    const neededSizes = new Set<number>(candidates.map((c) => c.size))
    const neededKeys = new Set<string>(candidates.map((c) => c.key))
    const filesByKey = new Map<string, string[]>()

    const walk = async (absDir: string): Promise<void> => {
      if (truncated) return
      let dirEntries
      try {
        dirEntries = await readdir(absDir, { withFileTypes: true })
      } catch {
        return
      }

      for (const ent of dirEntries) {
        if (truncated) return
        if (ent.isSymbolicLink()) continue

        const absChild = path.join(absDir, ent.name)
        let st
        try {
          st = await lstat(absChild)
        } catch {
          continue
        }
        if (st.isSymbolicLink()) continue

        if (st.isDirectory()) {
          if (SKIPPED_SCAN_DIRS.has(ent.name.toLowerCase())) continue
          await walk(absChild)
          continue
        }

        if (!st.isFile()) continue

        if (scannedFiles >= maxFiles) {
          truncated = true
          return
        }
        scannedFiles += 1

        if (!neededSizes.has(st.size)) continue

        let sha256: string
        try {
          sha256 = await computeFileSha256Stream(absChild)
        } catch {
          continue
        }

        const key = `${st.size}:${sha256}`
        if (!neededKeys.has(key)) continue

        const existing = filesByKey.get(key)
        if (existing) {
          existing.push(absChild)
        } else {
          filesByKey.set(key, [absChild])
        }
      }
    }

    await walk(resolvedSearchRoot)

    for (const candidate of candidates) {
      const foundPaths = filesByKey.get(candidate.key)
      if (foundPaths && foundPaths.length > 0) {
        const bestPath = pickBestCandidatePath(foundPaths, [
          path.basename(candidate.oldSourcePath),
          candidate.sourceName
        ])
        matched.push({
          relativePath: candidate.relativePath,
          title: candidate.title,
          oldSourcePath: candidate.oldSourcePath,
          newSourcePath: bestPath,
          size: candidate.size,
          sha256: candidate.sha256
        })
      } else {
        unmatched.push({
          relativePath: candidate.relativePath,
          title: candidate.title,
          oldSourcePath: candidate.oldSourcePath,
          reason: truncated
            ? '未在新目录中找到匹配文件（扫描已达文件数量上限）'
            : '未在新目录中找到大小与 SHA-256 一致的文件'
        })
      }
    }
  }

  return {
    searchRoot: resolvedSearchRoot,
    scannedFiles,
    truncated,
    matched,
    unmatched
  }
}

/**
 * Apply verified source path remappings atomically, re-checking exact byte `size` and streaming `SHA-256`
 * for every mapping before updating entry front-matter.
 */
export async function applySourceRemap(
  rootDir: string,
  mappings: KbSourceRemapMapping[],
  options?: { onEntryUpdated?: (relativePath: string) => void | Promise<void> }
): Promise<KbSourceRemapApplyResult> {
  const deduped: KbSourceRemapMapping[] = []
  const seen = new Set<string>()

  for (const mapping of Array.isArray(mappings) ? mappings : []) {
    const rawRel = typeof mapping?.relativePath === 'string' ? mapping.relativePath : ''
    const normalizedKey = rawRel.replace(/\\/g, '/').trim()
    if (normalizedKey) {
      if (seen.has(normalizedKey)) continue
      seen.add(normalizedKey)
    }
    deduped.push({
      relativePath: normalizedKey || rawRel,
      newSourcePath: typeof mapping?.newSourcePath === 'string' ? mapping.newSourcePath : ''
    })
  }

  const items: KbSourceRemapApplyItem[] = []
  let updatedCount = 0
  let failedCount = 0

  for (const mapping of deduped) {
    const reportedRel = mapping.relativePath
    try {
      const { normalizedRel, absPath: absEntryPath } = validateEditableEntryPath(rootDir, mapping.relativePath)
      if (hasDotSegment(normalizedRel)) {
        throw new Error('不允许修改隐藏目录或隐藏文件')
      }
      if (!normalizedRel.toLowerCase().endsWith('.md')) {
        throw new Error('仅支持更新 Markdown 条目文件')
      }

      let entryStat
      try {
        entryStat = await lstat(absEntryPath)
      } catch {
        throw new Error('目标知识库条目不存在或无法访问')
      }
      if (entryStat.isSymbolicLink() || !entryStat.isFile()) {
        throw new Error('目标知识库条目不是有效的普通文件')
      }
      if (entryStat.size > MAX_ENTRY_READ_BYTES) {
        throw new Error('目标知识库条目文件过大，无法读取')
      }

      const trimmedNewSource = mapping.newSourcePath.trim()
      if (!isSafeLocalPath(trimmedNewSource)) {
        throw new Error('仅支持本地绝对路径的源文件')
      }
      const resolvedNewSource = path.resolve(trimmedNewSource)
      if (UNC_PATH_RE.test(resolvedNewSource)) {
        throw new Error('仅支持本地绝对路径的源文件')
      }

      let srcStat
      try {
        srcStat = await lstat(resolvedNewSource)
      } catch {
        throw new Error('新源文件不存在或无法访问')
      }
      if (srcStat.isSymbolicLink() || !srcStat.isFile()) {
        throw new Error('新源文件不支持符号链接或非普通文件')
      }
      const realNewSource = await realpath(resolvedNewSource)
      if (UNC_PATH_RE.test(realNewSource)) {
        throw new Error('仅支持本地绝对路径的源文件')
      }

      const existingMd = await readFile(absEntryPath, 'utf8')
      const { frontMatter: rawFm } = parseEntryMarkdown(existingMd)
      const fm = normalizeParsedFrontMatter(rawFm)

      if (fm.source.type !== 'file') {
        throw new Error('该条目未关联本地源文件')
      }
      if (!isValidSourceSize(fm.source.size)) {
        throw new Error('该条目缺少有效的源文件大小记录')
      }
      const expectedSha256 = normalizeSha256(fm.source.sha256)
      if (!expectedSha256) {
        throw new Error('该条目缺少有效的源文件 SHA-256 记录')
      }

      if (srcStat.size !== fm.source.size) {
        throw new Error('新源文件大小与原文件记录不一致')
      }

      const actualSha256 = (await computeFileSha256Stream(resolvedNewSource)).toLowerCase()
      if (actualSha256 !== expectedSha256) {
        throw new Error('新源文件 SHA-256 校验与原文件记录不一致')
      }

      const nextMtime = Math.round(srcStat.mtimeMs)
      const nowIso = new Date().toISOString()

      await updateEntryFrontMatterAtomic(rootDir, normalizedRel, (currentFm, currentBody) => {
        const currentSha = normalizeSha256(currentFm.source.sha256)
        if (
          currentFm.source.type !== 'file' ||
          currentFm.source.size !== srcStat.size ||
          currentSha !== actualSha256
        ) {
          throw new Error('条目源文件校验信息已变更，请重新扫描后再试')
        }
        const nextFm: KbFrontMatter = {
          ...currentFm,
          source: {
            ...currentFm.source,
            path: resolvedNewSource,
            mtime: nextMtime
          },
          updatedAt: nowIso
        }
        return { frontMatter: nextFm, body: currentBody }
      })

      await options?.onEntryUpdated?.(normalizedRel)

      updatedCount += 1
      items.push({
        relativePath: normalizedRel,
        updated: true,
        newSourcePath: resolvedNewSource
      })
    } catch (err: unknown) {
      failedCount += 1
      items.push({
        relativePath: reportedRel,
        updated: false,
        error: err instanceof Error ? err.message : String(err)
      })
    }
  }

  return {
    updatedCount,
    failedCount,
    items
  }
}
