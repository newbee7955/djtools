import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import path from 'node:path'
import { MAX_PARSE_FILE_BYTES } from '../../../shared/kb.ts'
import { detectImageMime, type SupportedImageMime } from '../image-prep.ts'
import { parseTextFile } from './text-parser.ts'
import { parsePdfFile } from './pdf-parser.ts'
import { parseDocxFile } from './docx-parser.ts'
import { parseXlsxFile } from './xlsx-parser.ts'
import { parsePptxFile } from './pptx-parser.ts'

const TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.json', '.csv', '.tsv', '.yaml', '.yml', '.toml', '.ini', '.xml',
  '.html', '.htm', '.css', '.scss', '.vue', '.svelte',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.java', '.go', '.rs', '.c', '.cpp', '.h', '.hpp',
  '.cs', '.rb', '.php', '.sql', '.sh', '.ps1', '.log'
])

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp'])

export type ParsedFileResult =
  | { kind: 'text'; text: string; size: number; sha256: string; fileName: string; rawBytes: Buffer }
  | { kind: 'image'; bytes: Buffer; mimeType: SupportedImageMime; size: number; sha256: string; fileName: string }

/** Race an async operation against a hard millisecond timeout. */
export function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`文件解析超时（>${Math.round(timeoutMs / 1000)}秒）`)), timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      }
    )
  })
}

/** Validate file safety (no symlinks/directories, <=100MB, 60s timeout) and parse text/office/PDF or pass images through. */
export async function parseFileForKb(
  filePath: string,
  options?: { timeoutMs?: number }
): Promise<ParsedFileResult> {
  const info = await lstat(filePath)
  if (info.isSymbolicLink()) {
    throw new Error('不支持解析符号链接文件')
  }
  if (!info.isFile()) {
    throw new Error('仅支持收录普通文件')
  }
  if (info.size > MAX_PARSE_FILE_BYTES) {
    throw new Error('文件大小超过 100MB 解析上限')
  }

  const ext = path.extname(filePath).toLowerCase()
  const isText = TEXT_EXTENSIONS.has(ext)
  const isImage = IMAGE_EXTENSIONS.has(ext)
  const isOfficeOrPdf = ext === '.pdf' || ext === '.docx' || ext === '.xlsx' || ext === '.xls' || ext === '.pptx'
  if (!isText && !isImage && !isOfficeOrPdf) {
    throw new Error(`不支持的文件格式：${ext || '(无扩展名)'}`)
  }

  const fileName = path.basename(filePath)
  const rawBytes = await readFile(filePath)
  if (rawBytes.length > MAX_PARSE_FILE_BYTES) {
    throw new Error('文件大小超过 100MB 解析上限')
  }
  const sha256 = createHash('sha256').update(rawBytes).digest('hex')
  const timeoutMs = options?.timeoutMs ?? 60_000

  if (isImage) {
    const mimeType = detectImageMime(rawBytes)
    if (!mimeType) throw new Error('图片文件格式无效或已损坏')
    return { kind: 'image', bytes: rawBytes, mimeType, size: rawBytes.length, sha256, fileName }
  }

  let textPromise: Promise<string>
  if (isText) {
    textPromise = parseTextFile(filePath, rawBytes)
  } else if (ext === '.pdf') {
    textPromise = parsePdfFile(filePath, rawBytes)
  } else if (ext === '.docx') {
    textPromise = parseDocxFile(filePath, rawBytes)
  } else if (ext === '.xlsx' || ext === '.xls') {
    textPromise = parseXlsxFile(filePath, rawBytes)
  } else {
    textPromise = parsePptxFile(filePath, rawBytes)
  }

  const text = await withTimeout(textPromise, timeoutMs)
  return { kind: 'text', text, size: rawBytes.length, sha256, fileName, rawBytes }
}
