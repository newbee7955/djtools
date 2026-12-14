import { randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import {
  appendFile,
  cp,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile
} from 'node:fs/promises'
import path from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { ZipArchive } from 'archiver'
import yauzl, { type Entry, type ZipFile } from 'yauzl'
import type { ArtifactKind } from '../../../shared/assistant.ts'
import type { ProtectedPathOptions } from '../../services/disk-cleaner/path-guard.ts'
import { assertPathInsideAuthorizedDirs, mergeAuthorizedDirs } from '../safety/authorized-dirs.ts'
import { redactSensitiveText } from '../safety/redact.ts'
import { AssistantToolError, type AssistantToolDefinition } from './registry.ts'

const MAX_WRITE_BYTES = 2 * 1024 * 1024
const MAX_TEXT_SEARCH_FILE_BYTES = 5 * 1024 * 1024
const MAX_EXTRACT_ENTRIES = 2000
const MAX_EXTRACT_BYTES = 512 * 1024 * 1024

const SKIP_DIRS = new Set(['node_modules', '.git', '.svn', '$recycle.bin', 'system volume information'])

const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.ico', '.svg',
  '.mp4', '.mkv', '.webm', '.mov', '.avi', '.m4v', '.mp3', '.wav', '.flac', '.m4a', '.ogg',
  '.zip', '.7z', '.rar', '.tar', '.gz', '.bz2', '.xz',
  '.exe', '.dll', '.sys', '.so', '.dylib', '.bin', '.dat',
  '.pdf', '.docx', '.xlsx', '.pptx', '.doc', '.xls', '.ppt',
  '.woff', '.woff2', '.ttf', '.otf', '.eot', '.sqlite', '.db'
])

export function inferArtifactKindFromPath(filePath: string): ArtifactKind {
  const ext = path.extname(filePath).toLowerCase()
  if (ext === '.md' || ext === '.markdown') return 'markdown'
  if (ext === '.xlsx' || ext === '.xls' || ext === '.csv') return 'xlsx'
  if (['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg'].includes(ext)) return 'image'
  if (['.mp4', '.mkv', '.webm', '.mov', '.avi', '.m4v'].includes(ext)) return 'video'
  if (['.zip', '.7z', '.rar', '.tar', '.gz'].includes(ext)) return 'archive'
  return 'file'
}

function isSameOrSubPathWin(candidate: string, parent: string): boolean {
  const c = path.win32.resolve(candidate).toLowerCase().replace(/\\+$/, '')
  const p = path.win32.resolve(parent).toLowerCase().replace(/\\+$/, '')
  return c === p || c.startsWith(p + '\\')
}

function globToRegExp(pattern: string, caseSensitive: boolean): RegExp {
  const hasWildcard = /[*?]/.test(pattern)
  if (!hasWildcard) {
    const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(escaped, caseSensitive ? '' : 'i')
  }
  let re = '^'
  for (const ch of pattern) {
    if (ch === '*') re += '.*'
    else if (ch === '?') re += '.'
    else re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  re += '$'
  return new RegExp(re, caseSensitive ? '' : 'i')
}

function normalizeExtensions(exts?: unknown): Set<string> | null {
  if (!Array.isArray(exts) || exts.length === 0) return null
  const set = new Set<string>()
  for (const raw of exts) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim().toLowerCase()
    if (!trimmed) continue
    set.add(trimmed.startsWith('.') ? trimmed : `.${trimmed}`)
  }
  return set.size > 0 ? set : null
}

async function isBinaryContentSample(filePath: string): Promise<boolean> {
  const fh = await open(filePath, 'r')
  try {
    const buf = Buffer.alloc(4096)
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0)
    for (let i = 0; i < bytesRead; i++) {
      if (buf[i] === 0) return true
    }
    return false
  } finally {
    await fh.close()
  }
}

async function assertNoSymlinksRecursive(dirPath: string): Promise<void> {
  const entries = await readdir(dirPath, { withFileTypes: true })
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name)
    const st = await lstat(full)
    if (st.isSymbolicLink()) {
      throw new AssistantToolError('SYMLINK_FORBIDDEN', `检测到符号链接，已拒绝处理：${full}`)
    }
    if (st.isDirectory()) {
      await assertNoSymlinksRecursive(full)
    }
  }
}

function isUnsafeZipEntryName(rawName: string): { safe: boolean; normalized: string; reason?: string } {
  const normalized = rawName.replace(/\\/g, '/').replace(/\/+$/, '')
  if (!normalized || normalized.startsWith('/')) {
    return { safe: false, normalized, reason: '压缩包条目包含绝对路径或空路径' }
  }
  if (/^[a-zA-Z]:/.test(normalized)) {
    return { safe: false, normalized, reason: '压缩包条目包含盘符路径' }
  }
  const segments = normalized.split('/')
  if (segments.some((s) => s === '..' || s === '.' || s.includes('\0'))) {
    return { safe: false, normalized, reason: '压缩包条目包含非法上级跳转路径 (ZipSlip)' }
  }
  return { safe: true, normalized }
}

function isUnixSymlinkEntry(entry: Entry): boolean {
  const mode = (entry.externalFileAttributes >>> 16) & 0o170000
  return mode === 0o120000
}

function openZipReadonly(zipPath: string): Promise<ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true, autoClose: false }, (err, zipfile) => {
      if (err || !zipfile) {
        reject(err ?? new Error('无法打开 ZIP 压缩包'))
        return
      }
      resolve(zipfile)
    })
  })
}

async function inspectZipArchive(
  zipPath: string,
  maxResults: number
): Promise<{
  archivePath: string
  totalEntries: number
  totalCompressedBytes: number
  totalUncompressedBytes: number
  truncated: boolean
  entries: Array<{
    name: string
    compressedBytes: number
    uncompressedBytes: number
    isDirectory: boolean
    unsafePath: boolean
  }>
}> {
  const zipfile = await openZipReadonly(zipPath)
  return await new Promise((resolve, reject) => {
    let totalEntries = 0
    let totalCompressedBytes = 0
    let totalUncompressedBytes = 0
    const entries: Array<{
      name: string
      compressedBytes: number
      uncompressedBytes: number
      isDirectory: boolean
      unsafePath: boolean
    }> = []

    zipfile.on('entry', (entry: Entry) => {
      totalEntries += 1
      totalCompressedBytes += entry.compressedSize
      totalUncompressedBytes += entry.uncompressedSize
      if (entries.length < maxResults) {
        const isDirectory = /\/$/.test(entry.fileName)
        const check = isUnsafeZipEntryName(entry.fileName)
        entries.push({
          name: entry.fileName,
          compressedBytes: entry.compressedSize,
          uncompressedBytes: entry.uncompressedSize,
          isDirectory,
          unsafePath: !check.safe
        })
      }
      zipfile.readEntry()
    })

    zipfile.once('end', () => {
      zipfile.close()
      resolve({
        archivePath: zipPath,
        totalEntries,
        totalCompressedBytes,
        totalUncompressedBytes,
        truncated: totalEntries > entries.length,
        entries
      })
    })

    zipfile.once('error', (err) => {
      zipfile.close()
      reject(err)
    })

    zipfile.readEntry()
  })
}

async function addDirectoryToZip(archive: ZipArchive, srcDir: string, zipPrefix: string): Promise<{ entries: number; bytes: number }> {
  let entriesCount = 0
  let totalBytes = 0

  archive.append(Buffer.alloc(0), { name: `${zipPrefix}/`, type: 'directory' })
  entriesCount += 1

  const walk = async (curDir: string, curRel: string): Promise<void> => {
    const items = await readdir(curDir, { withFileTypes: true })
    for (const item of items) {
      const full = path.join(curDir, item.name)
      const st = await lstat(full)
      if (st.isSymbolicLink()) continue
      const rel = `${curRel}/${item.name}`
      if (st.isDirectory()) {
        archive.append(Buffer.alloc(0), { name: `${rel}/`, type: 'directory' })
        entriesCount += 1
        await walk(full, rel)
      } else if (st.isFile()) {
        archive.file(full, { name: rel })
        entriesCount += 1
        totalBytes += st.size
      }
    }
  }

  await walk(srcDir, zipPrefix)
  return { entries: entriesCount, bytes: totalBytes }
}

async function extractZipEntryStream(zipfile: ZipFile, entry: Entry): Promise<NodeJS.ReadableStream> {
  return await new Promise((resolve, reject) => {
    zipfile.openReadStream(entry, (err, stream) => {
      if (err || !stream) {
        reject(err ?? new Error(`读取压缩包条目失败：${entry.fileName}`))
        return
      }
      resolve(stream)
    })
  })
}

export interface FsToolsDeps {
  getAuthorizedDirs: () => readonly string[]
  protectedPaths?: ProtectedPathOptions
  trashItem: (filePath: string) => Promise<void>
}

export function createFsTools(deps: FsToolsDeps): AssistantToolDefinition[] {
  const fsSearchTool: AssistantToolDefinition = {
    name: 'fs_search',
    title: '检索文件、正文与压缩包',
    description:
      '在已授权办公目录内只读检索文件列表（按通配符/扩展名/大小/时间过滤）、全文关键词或正则搜索、查看文件或目录属性，以及预览 .zip 压缩包内容。',
    pluginId: 'ai-assistant',
    riskClass: 'read',
    trustBoundary: 'untrusted_data',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['files', 'text', 'stat', 'archive'] },
        path: { type: 'string', minLength: 1, maxLength: 600 },
        pattern: { type: 'string', maxLength: 200 },
        query: { type: 'string', maxLength: 300 },
        isRegex: { type: 'boolean' },
        caseSensitive: { type: 'boolean' },
        extensions: { type: 'array', items: { type: 'string' }, maxItems: 30 },
        minBytes: { type: 'integer', minimum: 0 },
        maxBytes: { type: 'integer', minimum: 0 },
        modifiedAfter: { type: 'string', maxLength: 64 },
        maxDepth: { type: 'integer', minimum: 1, maximum: 20 },
        maxResults: { type: 'integer', minimum: 1, maximum: 500 },
        includeHidden: { type: 'boolean' }
      },
      required: ['mode', 'path'],
      additionalProperties: false
    },
    execute: async (args, context) => {
      const allowedDirs = mergeAuthorizedDirs(deps.getAuthorizedDirs(), context.workspaceDir)
      const mode = String(args.mode) as 'files' | 'text' | 'stat' | 'archive'
      const rawPath = String(args.path ?? '').trim()
      const auth = await assertPathInsideAuthorizedDirs(rawPath, allowedDirs, deps.protectedPaths)
      const targetPath = auth.canonical

      if (mode === 'stat') {
        const st = await lstat(targetPath).catch((err: NodeJS.ErrnoException) => {
          if (err?.code === 'ENOENT') return null
          throw err
        })
        if (!st) {
          return { output: { exists: false, path: targetPath } }
        }
        if (st.isSymbolicLink()) {
          throw new AssistantToolError('SYMLINK_FORBIDDEN', `拒绝访问符号链接：${targetPath}`)
        }
        if (!st.isDirectory()) {
          return {
            output: {
              exists: true,
              path: targetPath,
              type: 'file',
              sizeBytes: st.size,
              mtime: st.mtime.toISOString(),
              ctime: st.ctime.toISOString()
            }
          }
        }
        const dirents = await readdir(targetPath, { withFileTypes: true })
        const sample: Array<{ name: string; type: 'file' | 'directory' | 'other'; sizeBytes?: number; mtime?: string }> = []
        for (const d of dirents.slice(0, 50)) {
          const full = path.join(targetPath, d.name)
          const cst = await lstat(full).catch(() => null)
          if (!cst || cst.isSymbolicLink()) continue
          sample.push({
            name: d.name,
            type: cst.isDirectory() ? 'directory' : cst.isFile() ? 'file' : 'other',
            ...(cst.isFile() ? { sizeBytes: cst.size } : {}),
            mtime: cst.mtime.toISOString()
          })
        }
        return {
          output: {
            exists: true,
            path: targetPath,
            type: 'directory',
            childCount: dirents.length,
            mtime: st.mtime.toISOString(),
            children: sample
          }
        }
      }

      if (mode === 'archive') {
        const st = await stat(targetPath).catch(() => null)
        if (!st || !st.isFile()) {
          throw new AssistantToolError('NOT_A_FILE', `压缩包不存在或不是文件：${targetPath}`)
        }
        if (path.extname(targetPath).toLowerCase() !== '.zip') {
          throw new AssistantToolError('UNSUPPORTED_ARCHIVE', '目前仅支持预览 .zip 压缩包')
        }
        const maxResults = Math.min(typeof args.maxResults === 'number' ? args.maxResults : 200, 500)
        const inspected = await inspectZipArchive(targetPath, maxResults)
        return { output: inspected }
      }

      const maxDepth = Math.min(typeof args.maxDepth === 'number' ? args.maxDepth : 10, 20)
      const includeHidden = Boolean(args.includeHidden)
      const extSet = normalizeExtensions(args.extensions)
      const caseSensitive = Boolean(args.caseSensitive)
      const minBytes = typeof args.minBytes === 'number' ? args.minBytes : undefined
      const maxBytes = typeof args.maxBytes === 'number' ? args.maxBytes : undefined
      let modifiedAfterMs: number | undefined
      if (typeof args.modifiedAfter === 'string' && args.modifiedAfter.trim()) {
        const parsed = Date.parse(args.modifiedAfter.trim())
        if (Number.isNaN(parsed)) {
          throw new AssistantToolError('INVALID_ARGS', `无法解析日期 modifiedAfter：${args.modifiedAfter}`)
        }
        modifiedAfterMs = parsed
      }

      const nameRegex =
        typeof args.pattern === 'string' && args.pattern.trim()
          ? globToRegExp(args.pattern.trim(), caseSensitive)
          : null

      if (mode === 'files') {
        const maxResults = Math.min(typeof args.maxResults === 'number' ? args.maxResults : 100, 500)
        const items: Array<{ path: string; name: string; type: 'file' | 'directory'; sizeBytes: number; mtime: string }> = []
        let totalMatched = 0
        let truncated = false

        const walkFiles = async (curPath: string, depth: number): Promise<void> => {
          if (context.signal?.aborted || truncated) return
          const st = await lstat(curPath).catch(() => null)
          if (!st || st.isSymbolicLink()) return

          if (st.isFile()) {
            const name = path.basename(curPath)
            if (nameRegex && !nameRegex.test(name)) return
            if (extSet && !extSet.has(path.extname(name).toLowerCase())) return
            if (minBytes !== undefined && st.size < minBytes) return
            if (maxBytes !== undefined && st.size > maxBytes) return
            if (modifiedAfterMs !== undefined && st.mtimeMs < modifiedAfterMs) return
            totalMatched += 1
            if (items.length < maxResults) {
              items.push({ path: curPath, name, type: 'file', sizeBytes: st.size, mtime: st.mtime.toISOString() })
            } else {
              truncated = true
            }
            return
          }

          if (!st.isDirectory()) return
          if (depth > 0) {
            const dirName = path.basename(curPath)
            if (!includeHidden && (dirName.startsWith('.') || SKIP_DIRS.has(dirName.toLowerCase()))) return
            const matchByFilter =
              (!nameRegex || nameRegex.test(dirName)) &&
              !extSet &&
              minBytes === undefined &&
              maxBytes === undefined &&
              (modifiedAfterMs === undefined || st.mtimeMs >= modifiedAfterMs)
            if (matchByFilter && nameRegex) {
              totalMatched += 1
              if (items.length < maxResults) {
                items.push({ path: curPath, name: dirName, type: 'directory', sizeBytes: 0, mtime: st.mtime.toISOString() })
              } else {
                truncated = true
                return
              }
            }
          }

          if (depth >= maxDepth) return
          const entries = await readdir(curPath, { withFileTypes: true }).catch(() => [])
          for (const entry of entries) {
            if (context.signal?.aborted || truncated) break
            await walkFiles(path.join(curPath, entry.name), depth + 1)
          }
        }

        await walkFiles(targetPath, 0)
        return { output: { root: targetPath, totalMatched, truncated, items } }
      }

      // mode === 'text'
      const query = typeof args.query === 'string' ? args.query : ''
      if (!query) {
        throw new AssistantToolError('INVALID_ARGS', 'text 搜索模式必须提供非空 query 参数')
      }
      const isRegex = Boolean(args.isRegex)
      let searchRegex: RegExp | null = null
      if (isRegex) {
        try {
          searchRegex = new RegExp(query, caseSensitive ? '' : 'i')
        } catch (err) {
          throw new AssistantToolError(
            'INVALID_REGEX',
            `正则表达式无效：${err instanceof Error ? err.message : String(err)}`
          )
        }
      }
      const needle = caseSensitive ? query : query.toLowerCase()
      const maxResults = Math.min(typeof args.maxResults === 'number' ? args.maxResults : 50, 200)
      const matches: Array<{ path: string; line: number; column: number; preview: string }> = []
      let truncated = false
      let searchedFiles = 0

      const walkText = async (curPath: string, depth: number): Promise<void> => {
        if (context.signal?.aborted || truncated) return
        const st = await lstat(curPath).catch(() => null)
        if (!st || st.isSymbolicLink()) return

        if (st.isFile()) {
          const name = path.basename(curPath)
          const ext = path.extname(name).toLowerCase()
          if (BINARY_EXTS.has(ext)) return
          if (nameRegex && !nameRegex.test(name)) return
          if (extSet && !extSet.has(ext)) return
          if (st.size > MAX_TEXT_SEARCH_FILE_BYTES) return
          if (minBytes !== undefined && st.size < minBytes) return
          if (maxBytes !== undefined && st.size > maxBytes) return
          if (modifiedAfterMs !== undefined && st.mtimeMs < modifiedAfterMs) return
          if (await isBinaryContentSample(curPath).catch(() => true)) return

          searchedFiles += 1
          const text = await readFile(curPath, 'utf8').catch(() => null)
          if (text === null) return
          const lines = text.split(/\r?\n/)
          for (let i = 0; i < lines.length; i++) {
            const lineText = lines[i]
            let col = -1
            if (searchRegex) {
              const m = searchRegex.exec(lineText)
              if (m) col = m.index + 1
            } else {
              const idx = (caseSensitive ? lineText : lineText.toLowerCase()).indexOf(needle)
              if (idx >= 0) col = idx + 1
            }
            if (col > 0) {
              const previewRaw = lineText.length > 260 ? `${lineText.slice(0, 260)}...` : lineText
              matches.push({
                path: curPath,
                line: i + 1,
                column: col,
                preview: redactSensitiveText(previewRaw)
              })
              if (matches.length >= maxResults) {
                truncated = true
                return
              }
            }
          }
          return
        }

        if (!st.isDirectory()) return
        if (depth > 0) {
          const dirName = path.basename(curPath)
          if (!includeHidden && (dirName.startsWith('.') || SKIP_DIRS.has(dirName.toLowerCase()))) return
        }
        if (depth >= maxDepth) return
        const entries = await readdir(curPath, { withFileTypes: true }).catch(() => [])
        for (const entry of entries) {
          if (context.signal?.aborted || truncated) break
          await walkText(path.join(curPath, entry.name), depth + 1)
        }
      }

      await walkText(targetPath, 0)
      return {
        output: {
          root: targetPath,
          query,
          searchedFiles,
          totalMatches: matches.length,
          truncated,
          matches
        }
      }
    }
  }

  const fsWriteTool: AssistantToolDefinition = {
    name: 'fs_write',
    title: '创建、写入与建目录',
    description:
      '在已授权办公目录内创建目录（mkdir）、创建新文本文件（create，默认拒绝覆盖已有文件）、追加写入（append）或原子覆写文本文件（overwrite）。',
    pluginId: 'ai-assistant',
    riskClass: 'write',
    trustBoundary: 'trusted_meta',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['mkdir', 'create', 'append', 'overwrite'] },
        path: { type: 'string', minLength: 1, maxLength: 600 },
        content: { type: 'string', maxLength: 2_000_000 },
        createParents: { type: 'boolean' },
        ensureNewline: { type: 'boolean' },
        mustExist: { type: 'boolean' }
      },
      required: ['action', 'path'],
      additionalProperties: false
    },
    execute: async (args, context) => {
      const allowedDirs = mergeAuthorizedDirs(deps.getAuthorizedDirs(), context.workspaceDir)
      const action = String(args.action) as 'mkdir' | 'create' | 'append' | 'overwrite'
      const rawPath = String(args.path ?? '').trim()
      const auth = await assertPathInsideAuthorizedDirs(rawPath, allowedDirs, deps.protectedPaths)
      const targetPath = auth.canonical
      const createParents = args.createParents !== false

      if (action === 'mkdir') {
        await mkdir(targetPath, { recursive: true })
        return { output: { action: 'mkdir', path: targetPath } }
      }

      if (typeof args.content !== 'string') {
        throw new AssistantToolError('INVALID_ARGS', `${action} 操作必须提供字符串类型的 content 参数`)
      }
      const byteLen = Buffer.byteLength(args.content, 'utf8')
      if (byteLen > MAX_WRITE_BYTES) {
        throw new AssistantToolError('CONTENT_TOO_LARGE', `写入内容超过单次 2MB 上限（当前 ${byteLen} 字节）`)
      }

      const parentDir = path.dirname(targetPath)
      if (createParents) {
        await assertPathInsideAuthorizedDirs(parentDir, allowedDirs, deps.protectedPaths)
        await mkdir(parentDir, { recursive: true })
      }

      if (action === 'create') {
        const existing = await lstat(targetPath).catch((err: NodeJS.ErrnoException) => {
          if (err?.code === 'ENOENT') return null
          throw err
        })
        if (existing) {
          throw new AssistantToolError('FILE_EXISTS', `目标已存在，create 模式拒绝覆盖：${targetPath}`)
        }
        await writeFile(targetPath, args.content, { encoding: 'utf8', flag: 'wx' })
      } else if (action === 'append') {
        const existing = await lstat(targetPath).catch((err: NodeJS.ErrnoException) => {
          if (err?.code === 'ENOENT') return null
          throw err
        })
        if (args.mustExist && !existing) {
          throw new AssistantToolError('NOT_FOUND', `目标文件不存在，mustExist=true 拒绝新建：${targetPath}`)
        }
        let chunk = args.content
        if (args.ensureNewline && existing && existing.isFile() && existing.size > 0 && chunk.length > 0) {
          const fh = await open(targetPath, 'r')
          try {
            const tail = Buffer.alloc(1)
            await fh.read(tail, 0, 1, existing.size - 1)
            if (tail[0] !== 0x0a && !chunk.startsWith('\n')) {
              chunk = `\n${chunk}`
            }
          } finally {
            await fh.close()
          }
        }
        await appendFile(targetPath, chunk, 'utf8')
      } else {
        // overwrite: write sibling temp file then atomic rename
        const tmpPath = `${targetPath}.tmp-${randomUUID().slice(0, 8)}`
        try {
          await writeFile(tmpPath, args.content, 'utf8')
          await rename(tmpPath, targetPath)
        } catch (err) {
          await unlink(tmpPath).catch(() => {})
          throw err
        }
      }

      const finalStat = await stat(targetPath)
      return {
        output: {
          action,
          path: targetPath,
          bytesWritten: byteLen,
          sizeBytes: finalStat.size
        },
        artifacts: [
          {
            kind: inferArtifactKindFromPath(targetPath),
            title: path.basename(targetPath),
            path: targetPath,
            preview: args.content.slice(0, 200)
          }
        ]
      }
    }
  }

  const fsManageTool: AssistantToolDefinition = {
    name: 'fs_manage',
    title: '移动、复制与移入回收站',
    description:
      '在已授权办公目录内移动或重命名（move）、复制（copy）文件或文件夹，或将不需要的文件安全移入系统回收站（trash，可恢复，严禁永久删除）。',
    pluginId: 'ai-assistant',
    riskClass: 'write',
    trustBoundary: 'trusted_meta',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['move', 'copy', 'trash'] },
        sourcePath: { type: 'string', minLength: 1, maxLength: 600 },
        destPath: { type: 'string', maxLength: 600 },
        overwrite: { type: 'boolean' }
      },
      required: ['action', 'sourcePath'],
      additionalProperties: false
    },
    execute: async (args, context) => {
      const allowedDirs = mergeAuthorizedDirs(deps.getAuthorizedDirs(), context.workspaceDir)
      const action = String(args.action) as 'move' | 'copy' | 'trash'
      const srcAuth = await assertPathInsideAuthorizedDirs(
        String(args.sourcePath ?? '').trim(),
        allowedDirs,
        deps.protectedPaths
      )
      const sourcePath = srcAuth.canonical
      const srcStat = await lstat(sourcePath).catch((err: NodeJS.ErrnoException) => {
        if (err?.code === 'ENOENT') return null
        throw err
      })
      if (!srcStat) {
        throw new AssistantToolError('NOT_FOUND', `源路径不存在：${sourcePath}`)
      }
      if (srcStat.isSymbolicLink()) {
        throw new AssistantToolError('SYMLINK_FORBIDDEN', `拒绝操作符号链接：${sourcePath}`)
      }
      if (srcStat.isDirectory()) {
        await assertNoSymlinksRecursive(sourcePath)
      }

      if (action === 'trash') {
        if (sourcePath.toLowerCase().replace(/\\+$/, '') === srcAuth.matchedRoot.toLowerCase().replace(/\\+$/, '')) {
          throw new AssistantToolError('FORBIDDEN_ROOT', '禁止将已授权根目录本身移入回收站')
        }
        await deps.trashItem(sourcePath)
        return {
          output: {
            action: 'trash',
            sourcePath,
            trashed: true
          }
        }
      }

      const rawDest = typeof args.destPath === 'string' ? args.destPath.trim() : ''
      if (!rawDest) {
        throw new AssistantToolError('INVALID_ARGS', `${action} 操作必须提供 destPath 参数`)
      }
      const dstAuth = await assertPathInsideAuthorizedDirs(rawDest, allowedDirs, deps.protectedPaths)
      const destPath = dstAuth.canonical

      if (isSameOrSubPathWin(destPath, sourcePath)) {
        throw new AssistantToolError('INVALID_TARGET', '不能将目录移动或复制到自身及其子目录中')
      }

      const overwrite = Boolean(args.overwrite)
      const dstExists = await lstat(destPath).catch((err: NodeJS.ErrnoException) => {
        if (err?.code === 'ENOENT') return null
        throw err
      })
      if (dstExists && !overwrite) {
        throw new AssistantToolError('DEST_EXISTS', `目标已存在且 overwrite=false：${destPath}`)
      }

      const destParent = path.dirname(destPath)
      await assertPathInsideAuthorizedDirs(destParent, allowedDirs, deps.protectedPaths)
      await mkdir(destParent, { recursive: true })

      if (action === 'copy') {
        await cp(sourcePath, destPath, {
          recursive: true,
          force: overwrite,
          errorOnExist: !overwrite,
          verbatimSymlinks: false
        })
      } else {
        if (dstExists && overwrite) {
          await deps.trashItem(destPath)
        }
        try {
          await rename(sourcePath, destPath)
        } catch (err: unknown) {
          const code = (err as NodeJS.ErrnoException)?.code
          if (code !== 'EXDEV') throw err
          await cp(sourcePath, destPath, {
            recursive: true,
            force: overwrite,
            errorOnExist: !overwrite,
            verbatimSymlinks: false
          })
          await rm(sourcePath, { recursive: true, force: true })
        }
      }

      const dstStat = await stat(destPath)
      const isFile = dstStat.isFile()
      return {
        output: {
          action,
          sourcePath,
          destPath,
          type: isFile ? 'file' : 'directory',
          ...(isFile ? { sizeBytes: dstStat.size } : {})
        },
        ...(isFile
          ? {
              artifacts: [
                {
                  kind: inferArtifactKindFromPath(destPath),
                  title: path.basename(destPath),
                  path: destPath
                }
              ]
            }
          : {})
      }
    }
  }

  const archiveWriteTool: AssistantToolDefinition = {
    name: 'archive_write',
    title: '压缩打包与安全解压',
    description:
      '在已授权办公目录内打包生成 .zip 压缩包（pack），或将 .zip 压缩包安全解压到目标目录（extract，内置 ZipSlip 路径逃逸与解压炸弹防护）。',
    pluginId: 'ai-assistant',
    riskClass: 'write',
    trustBoundary: 'trusted_meta',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['pack', 'extract'] },
        sourcePaths: { type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, maxItems: 50 },
        outputPath: { type: 'string', maxLength: 600 },
        archivePath: { type: 'string', maxLength: 600 },
        destDir: { type: 'string', maxLength: 600 },
        overwrite: { type: 'boolean' }
      },
      required: ['action'],
      additionalProperties: false
    },
    execute: async (args, context) => {
      const allowedDirs = mergeAuthorizedDirs(deps.getAuthorizedDirs(), context.workspaceDir)
      const action = String(args.action) as 'pack' | 'extract'
      const overwrite = Boolean(args.overwrite)

      if (action === 'pack') {
        const rawSources = Array.isArray(args.sourcePaths) ? args.sourcePaths.map((s) => String(s).trim()).filter(Boolean) : []
        const rawOutput = typeof args.outputPath === 'string' ? args.outputPath.trim() : ''
        if (rawSources.length === 0 || !rawOutput) {
          throw new AssistantToolError('INVALID_ARGS', 'pack 操作必须提供 sourcePaths 和 outputPath')
        }
        if (path.extname(rawOutput).toLowerCase() !== '.zip') {
          throw new AssistantToolError('UNSUPPORTED_ARCHIVE', 'outputPath 必须以 .zip 结尾')
        }

        const outAuth = await assertPathInsideAuthorizedDirs(rawOutput, allowedDirs, deps.protectedPaths)
        const outputPath = outAuth.canonical
        const outExists = await lstat(outputPath).catch((err: NodeJS.ErrnoException) => {
          if (err?.code === 'ENOENT') return null
          throw err
        })
        if (outExists && !overwrite) {
          throw new AssistantToolError('DEST_EXISTS', `压缩包已存在且 overwrite=false：${outputPath}`)
        }

        const validatedSources: Array<{ path: string; isDir: boolean; name: string }> = []
        for (const s of rawSources) {
          const auth = await assertPathInsideAuthorizedDirs(s, allowedDirs, deps.protectedPaths)
          const st = await lstat(auth.canonical).catch(() => null)
          if (!st) throw new AssistantToolError('NOT_FOUND', `待打包路径不存在：${auth.canonical}`)
          if (st.isSymbolicLink()) throw new AssistantToolError('SYMLINK_FORBIDDEN', `拒绝打包符号链接：${auth.canonical}`)
          if (st.isDirectory()) await assertNoSymlinksRecursive(auth.canonical)
          validatedSources.push({
            path: auth.canonical,
            isDir: st.isDirectory(),
            name: path.basename(auth.canonical)
          })
        }

        await assertPathInsideAuthorizedDirs(path.dirname(outputPath), allowedDirs, deps.protectedPaths)
        await mkdir(path.dirname(outputPath), { recursive: true })

        const tmpZip = `${outputPath}.part-${randomUUID().slice(0, 8)}`
        const archive = new ZipArchive({ zlib: { level: 6 } })
        archive.on('warning', (warning) => archive.destroy(warning))
        const writeStream = createWriteStream(tmpZip)
        const writing = pipeline(archive, writeStream)

        let entriesCount = 0
        let totalSourceBytes = 0
        try {
          for (const src of validatedSources) {
            if (src.isDir) {
              const res = await addDirectoryToZip(archive, src.path, src.name)
              entriesCount += res.entries
              totalSourceBytes += res.bytes
            } else {
              const st = await stat(src.path)
              archive.file(src.path, { name: src.name })
              entriesCount += 1
              totalSourceBytes += st.size
            }
          }
          await Promise.all([writing, archive.finalize()])
          await rename(tmpZip, outputPath)
        } catch (err) {
          archive.destroy()
          await writing.catch(() => {})
          await unlink(tmpZip).catch(() => {})
          throw err
        }

        const outStat = await stat(outputPath)
        return {
          output: {
            action: 'pack',
            outputPath,
            entriesCount,
            totalSourceBytes,
            archiveBytes: outStat.size
          },
          artifacts: [
            {
              kind: 'archive',
              title: path.basename(outputPath),
              path: outputPath
            }
          ]
        }
      }

      // action === 'extract'
      const rawArchive = typeof args.archivePath === 'string' ? args.archivePath.trim() : ''
      const rawDestDir = typeof args.destDir === 'string' ? args.destDir.trim() : ''
      if (!rawArchive || !rawDestDir) {
        throw new AssistantToolError('INVALID_ARGS', 'extract 操作必须提供 archivePath 和 destDir')
      }
      const arcAuth = await assertPathInsideAuthorizedDirs(rawArchive, allowedDirs, deps.protectedPaths)
      const destAuth = await assertPathInsideAuthorizedDirs(rawDestDir, allowedDirs, deps.protectedPaths)
      const archivePath = arcAuth.canonical
      const destDir = destAuth.canonical

      if (path.extname(archivePath).toLowerCase() !== '.zip') {
        throw new AssistantToolError('UNSUPPORTED_ARCHIVE', '目前仅支持解压 .zip 压缩包')
      }
      const arcStat = await stat(archivePath).catch(() => null)
      if (!arcStat || !arcStat.isFile()) {
        throw new AssistantToolError('NOT_FOUND', `压缩包不存在：${archivePath}`)
      }
      await mkdir(destDir, { recursive: true })

      const zipfile = await openZipReadonly(archivePath)
      let extractedCount = 0
      let skippedSymlinks = 0
      let totalBytes = 0
      const sampleFiles: string[] = []

      await new Promise<void>((resolve, reject) => {
        let settled = false
        let entryCount = 0

        const fail = (err: unknown) => {
          if (settled) return
          settled = true
          zipfile.close()
          reject(err instanceof Error ? err : new Error(String(err)))
        }

        zipfile.on('entry', (entry: Entry) => {
          void (async () => {
            if (settled) return
            if (context.signal?.aborted) {
              throw new AssistantToolError('CANCELED', '解压已取消')
            }
            entryCount += 1
            if (entryCount > MAX_EXTRACT_ENTRIES) {
              throw new AssistantToolError('ZIP_LIMIT_EXCEEDED', `压缩包条目数超过安全上限（>${MAX_EXTRACT_ENTRIES}）`)
            }
            if (isUnixSymlinkEntry(entry)) {
              skippedSymlinks += 1
              zipfile.readEntry()
              return
            }

            const check = isUnsafeZipEntryName(entry.fileName)
            if (!check.safe) {
              throw new AssistantToolError('ZIP_SLIP_BLOCKED', `${check.reason}: ${entry.fileName}`)
            }

            const resolvedDest = path.resolve(destDir, ...check.normalized.split('/'))
            const destBaseWithSep = destDir.endsWith(path.sep) ? destDir : destDir + path.sep
            const inside =
              process.platform === 'win32'
                ? resolvedDest.toLowerCase().startsWith(destBaseWithSep.toLowerCase())
                : resolvedDest.startsWith(destBaseWithSep)
            if (!inside) {
              throw new AssistantToolError('ZIP_SLIP_BLOCKED', `路径逃逸出目标目录：${entry.fileName}`)
            }

            if (/\/$/.test(entry.fileName)) {
              await mkdir(resolvedDest, { recursive: true })
              zipfile.readEntry()
              return
            }

            if (totalBytes + entry.uncompressedSize > MAX_EXTRACT_BYTES) {
              throw new AssistantToolError('ZIP_LIMIT_EXCEEDED', '压缩包解压体积超过 512MB 安全上限')
            }

            const existing = await lstat(resolvedDest).catch((err: NodeJS.ErrnoException) => {
              if (err?.code === 'ENOENT') return null
              throw err
            })
            if (existing && !overwrite) {
              throw new AssistantToolError('DEST_EXISTS', `目标文件已存在且 overwrite=false：${resolvedDest}`)
            }

            await mkdir(path.dirname(resolvedDest), { recursive: true })
            const readStream = await extractZipEntryStream(zipfile, entry)
            const counter = new Transform({
              transform(chunk: Buffer, _enc, cb) {
                totalBytes += chunk.length
                if (totalBytes > MAX_EXTRACT_BYTES) {
                  cb(new AssistantToolError('ZIP_LIMIT_EXCEEDED', '解压过程实际字节超过 512MB 安全上限'))
                  return
                }
                cb(null, chunk)
              }
            })
            await pipeline(readStream, counter, createWriteStream(resolvedDest))
            extractedCount += 1
            if (sampleFiles.length < 20) sampleFiles.push(resolvedDest)
            zipfile.readEntry()
          })().catch(fail)
        })

        zipfile.once('end', () => {
          if (settled) return
          settled = true
          zipfile.close()
          resolve()
        })

        zipfile.once('error', fail)
        zipfile.readEntry()
      })

      return {
        output: {
          action: 'extract',
          archivePath,
          destDir,
          extractedCount,
          skippedSymlinks,
          totalBytes,
          sampleFiles
        }
      }
    }
  }

  return [fsSearchTool, fsWriteTool, fsManageTool, archiveWriteTool]
}
