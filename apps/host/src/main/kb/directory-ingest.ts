import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readdir, realpath } from 'node:fs/promises'
import path from 'node:path'
import {
  MAX_DIRECTORY_INGEST_FILES,
  MAX_PARSE_FILE_BYTES,
  type KbDirectoryScanItem,
  type KbDirectoryScanResult
} from '../../shared/kb.ts'

const UNC_PATH_RE = /^(?:\\\\|\/\/)/

const SUPPORTED_KB_INGEST_EXTENSIONS = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.json',
  '.csv',
  '.tsv',
  '.xml',
  '.yaml',
  '.yml',
  '.toml',
  '.ini',
  '.log',
  '.js',
  '.jsx',
  '.ts',
  '.tsx',
  '.mjs',
  '.cjs',
  '.py',
  '.java',
  '.go',
  '.rs',
  '.c',
  '.cpp',
  '.h',
  '.hpp',
  '.cs',
  '.rb',
  '.php',
  '.sh',
  '.ps1',
  '.sql',
  '.html',
  '.htm',
  '.css',
  '.scss',
  '.vue',
  '.svelte',
  '.pdf',
  '.docx',
  '.xlsx',
  '.xls',
  '.pptx',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif'
])

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif'])

const SKIPPED_DIR_NAMES = new Set([
  'node_modules',
  '.git',
  '.kb',
  'dist',
  'build',
  'out',
  'target',
  '__pycache__',
  '.venv',
  '$recycle.bin',
  'system volume information'
])

/** Check whether a file extension is supported for KB directory scanning and ingestion. */
export function isSupportedKbIngestExtension(ext: string): boolean {
  if (typeof ext !== 'string') return false
  const normalized = ext.trim().toLowerCase()
  if (!normalized) return false
  const withDot = normalized.startsWith('.') ? normalized : `.${normalized}`
  return SUPPORTED_KB_INGEST_EXTENSIONS.has(withDot)
}

/** Check whether a file extension represents a supported KB raster image. */
export function isKbImageExtension(ext: string): boolean {
  if (typeof ext !== 'string') return false
  const normalized = ext.trim().toLowerCase()
  if (!normalized) return false
  const withDot = normalized.startsWith('.') ? normalized : `.${normalized}`
  return IMAGE_EXTENSIONS.has(withDot)
}

/** Check whether `rawPath` is a local absolute non-UNC filesystem path. */
export function isSafeLocalPath(rawPath: string): boolean {
  const trimmed = typeof rawPath === 'string' ? rawPath.trim() : ''
  if (!trimmed || UNC_PATH_RE.test(trimmed)) return false
  if (!path.isAbsolute(trimmed)) return false
  if (process.platform === 'win32' && !/^[a-zA-Z]:[\\/]/.test(trimmed)) return false
  return true
}

function normalizePathForCompare(rawPath: string): string {
  const resolved = path.resolve(rawPath).replace(/[\\/]+$/, '')
  const normalized = /^[a-zA-Z]:$/.test(resolved) ? `${resolved}${path.sep}` : resolved || path.sep
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

/** Return true if `childPath` is identical to `parentPath` or nested inside `parentPath`. */
export function isSameOrInsidePath(childPath: string, parentPath: string): boolean {
  const child = normalizePathForCompare(childPath)
  const parent = normalizePathForCompare(parentPath)
  if (child === parent) return true
  const prefix = parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`
  return child.startsWith(prefix)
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

/**
 * Validate that `targetDir` is an existing local non-symlink directory that does not overlap
 * with `kbRootDir` (neither the KB root itself, any subdirectory inside it, nor any ancestor containing it).
 */
export async function validateSafeTargetDirectory(
  kbRootDir: string,
  targetDir: string
): Promise<{ resolvedDir: string; realDir: string }> {
  const trimmedTarget = typeof targetDir === 'string' ? targetDir.trim() : ''
  if (!isSafeLocalPath(trimmedTarget)) {
    throw new Error('仅支持本地绝对路径目录')
  }
  const resolvedDir = path.resolve(trimmedTarget)
  if (UNC_PATH_RE.test(resolvedDir)) {
    throw new Error('仅支持本地绝对路径目录')
  }

  let targetStat
  try {
    targetStat = await lstat(resolvedDir)
  } catch {
    throw new Error('目标目录不存在或无法访问')
  }
  if (targetStat.isSymbolicLink()) {
    throw new Error('不支持收录符号链接目录')
  }
  if (!targetStat.isDirectory()) {
    throw new Error('目标路径不是有效目录')
  }

  const realDir = await realpath(resolvedDir)
  if (UNC_PATH_RE.test(realDir)) {
    throw new Error('仅支持本地绝对路径目录')
  }

  const trimmedKbRoot = typeof kbRootDir === 'string' ? kbRootDir.trim() : ''
  if (trimmedKbRoot) {
    const resolvedKbRoot = path.resolve(trimmedKbRoot)
    let realKbRoot = resolvedKbRoot
    try {
      realKbRoot = await realpath(resolvedKbRoot)
    } catch {
      // KB root may not be created yet; fall back to resolved path
    }
    const overlapsKbRoot =
      isSameOrInsidePath(realDir, realKbRoot) ||
      isSameOrInsidePath(realKbRoot, realDir) ||
      isSameOrInsidePath(resolvedDir, resolvedKbRoot) ||
      isSameOrInsidePath(resolvedKbRoot, resolvedDir)
    if (overlapsKbRoot) {
      throw new Error('不能收录知识库根目录、其子目录或包含知识库的父目录')
    }
  }

  return { resolvedDir, realDir }
}

function lookupExistingHash(
  existingHashes: Map<string, string> | Set<string> | undefined,
  sha256: string
): { found: boolean; existingPath?: string } {
  if (!existingHashes) return { found: false }
  const lower = sha256.toLowerCase()
  if (existingHashes instanceof Map) {
    if (existingHashes.has(lower)) {
      const p = existingHashes.get(lower)
      return { found: true, ...(p ? { existingPath: p } : {}) }
    }
    if (existingHashes.has(sha256)) {
      const p = existingHashes.get(sha256)
      return { found: true, ...(p ? { existingPath: p } : {}) }
    }
    return { found: false }
  }
  return { found: existingHashes.has(lower) || existingHashes.has(sha256) }
}

/**
 * Recursively scan a local directory for supported KB ingest files, skipping symlinks, hidden
 * entries, common build/VCS folders, oversized/empty files, and overlapping KB root directories.
 */
export async function scanDirectoryForKbIngest(
  kbRootDir: string,
  targetDir: string,
  options?: {
    maxFiles?: number
    existingHashes?: Map<string, string> | Set<string>
  }
): Promise<KbDirectoryScanResult> {
  const { resolvedDir } = await validateSafeTargetDirectory(kbRootDir, targetDir)

  const maxFiles =
    typeof options?.maxFiles === 'number' && Number.isFinite(options.maxFiles) && options.maxFiles > 0
      ? Math.floor(options.maxFiles)
      : MAX_DIRECTORY_INGEST_FILES

  interface CandidateFile {
    path: string
    relativePath: string
    name: string
    ext: string
    size: number
    isImage: boolean
  }

  const candidates: CandidateFile[] = []
  let skippedUnsupported = 0
  let skippedTooLarge = 0
  let truncated = false

  const walk = async (absDir: string): Promise<void> => {
    if (truncated) return
    let entries
    try {
      entries = await readdir(absDir, { withFileTypes: true })
    } catch {
      return
    }

    entries.sort((a, b) => a.name.localeCompare(b.name))

    for (const ent of entries) {
      if (truncated) return
      if (ent.name.startsWith('.')) continue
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
        if (SKIPPED_DIR_NAMES.has(ent.name.toLowerCase())) continue
        await walk(absChild)
        continue
      }

      if (!st.isFile()) continue

      const ext = path.extname(ent.name).toLowerCase()
      if (!isSupportedKbIngestExtension(ext)) {
        skippedUnsupported += 1
        continue
      }

      if (st.size <= 0 || st.size > MAX_PARSE_FILE_BYTES) {
        skippedTooLarge += 1
        continue
      }

      if (candidates.length >= maxFiles) {
        truncated = true
        return
      }

      candidates.push({
        path: absChild,
        relativePath: path.relative(resolvedDir, absChild).replace(/\\/g, '/'),
        name: ent.name,
        ext,
        size: st.size,
        isImage: IMAGE_EXTENSIONS.has(ext)
      })
    }
  }

  await walk(resolvedDir)

  const files: KbDirectoryScanItem[] = []
  let duplicateCount = 0

  for (const candidate of candidates) {
    let alreadyIngested = false
    let existingPath: string | undefined
    try {
      const sha256 = await computeFileSha256Stream(candidate.path)
      const hit = lookupExistingHash(options?.existingHashes, sha256)
      if (hit.found) {
        alreadyIngested = true
        existingPath = hit.existingPath
        duplicateCount += 1
      }
    } catch {
      continue
    }

    files.push({
      path: candidate.path,
      relativePath: candidate.relativePath,
      name: candidate.name,
      ext: candidate.ext,
      size: candidate.size,
      isImage: candidate.isImage,
      alreadyIngested,
      ...(existingPath ? { existingPath } : {})
    })
  }

  files.sort((a, b) => {
    if (a.alreadyIngested !== b.alreadyIngested) {
      return a.alreadyIngested ? 1 : -1
    }
    return a.relativePath.localeCompare(b.relativePath)
  })

  return {
    dirPath: resolvedDir,
    dirName: path.basename(resolvedDir) || resolvedDir,
    files,
    skippedUnsupported,
    skippedTooLarge,
    duplicateCount,
    truncated
  }
}
