import { createWriteStream } from 'node:fs'
import { lstat, mkdir, open, realpath } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import type { ReadableStream as NodeWebStream } from 'node:stream/web'
import { pipeline } from 'node:stream/promises'
import yauzl, { type Entry } from 'yauzl'
import { isSafeSegment } from '../security/local-path.ts'

const MAX_ENTRIES = 2000
const MAX_FILE_BYTES = 25 * 1024 * 1024
const MAX_EXPANDED_BYTES = 100 * 1024 * 1024
const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024
const executable = /\.(exe|bat|cmd|dll|node|sh|vbs|ps1|msi|so|dylib)$/i

function checkSize(size: number) {
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_ARCHIVE_BYTES)
    throw new Error('插件 ZIP 大小无效或超限')
}

async function snapshot(input: AsyncIterable<Uint8Array>, size: number): Promise<Buffer> {
  const bytes = Buffer.allocUnsafe(size)
  let offset = 0
  for await (const chunk of input) {
    if (chunk.byteLength > size - offset) throw new Error('插件 ZIP 超过预期大小')
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  if (offset !== size) throw new Error('插件 ZIP 长度不符')
  return bytes
}

export async function readPluginArchive(file: string): Promise<Buffer> {
  const handle = await open(file, 'r')
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) throw new Error('插件 ZIP 必须是普通文件')
    checkSize(stat.size)
    return await snapshot(handle.createReadStream({ autoClose: false }), stat.size)
  } finally {
    await handle.close()
  }
}

export async function readPluginResponse(response: Response, size: number): Promise<Buffer> {
  if (!response.body) throw new Error('插件 ZIP 响应缺少内容')
  try {
    checkSize(size)
    if (!response.ok) throw new Error('插件源返回 HTTP ' + response.status)
    const length = response.headers.get('content-length')
    if (length !== null && !response.headers.has('content-encoding') && Number(length) !== size) {
      throw new Error('插件 ZIP 长度不符')
    }
    return await snapshot(Readable.fromWeb(response.body as unknown as NodeWebStream<Uint8Array>), size)
  } finally {
    await response.body.cancel().catch(() => {})
  }
}

type ZipMetadata = Pick<
  Entry,
  'fileName' | 'uncompressedSize' | 'externalFileAttributes' | 'generalPurposeBitFlag'
>

export function validateArchiveEntry(entry: ZipMetadata): { parts: string[]; directory: boolean } {
  const attrs = entry.externalFileAttributes
  const type = (attrs >>> 16) & 0xf000
  if (entry.generalPurposeBitFlag & 0x41 || attrs & 0x400 || (type && type !== 0x8000 && type !== 0x4000)) {
    throw new Error('插件包不能含有链接、设备或加密条目')
  }
  const directory = entry.fileName.endsWith('/') || type === 0x4000 || !!(attrs & 0x10)
  const name = entry.fileName.replace(/\/$/, '')
  const parts = name.split('/')
  if (!parts.every(isSafeSegment) || executable.test(name)) throw new Error('插件包包含无效名称或可执行文件')
  const size = entry.uncompressedSize
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_FILE_BYTES || (directory && size !== 0)) {
    throw new Error('插件 ZIP 条目大小无效或超限')
  }
  return { parts, directory }
}

/** Only stage directories created for this import are passed by the installation service. */
export async function extractPluginArchive(bytes: Buffer, stage: string): Promise<void> {
  checkSize(bytes.length)
  if (!(await lstat(stage)).isDirectory()) throw new Error('解压目录无效')
  const root = await realpath(stage)
  const zip = await yauzl.fromBufferPromise(bytes, { strictFileNames: true, validateEntrySizes: true })
  const names = new Set<string>()
  let expanded = 0
  try {
    if (zip.entryCount > MAX_ENTRIES) throw new Error('插件 ZIP 条目数量超限')
    for await (const entry of zip.eachEntry()) {
      const { parts, directory } = validateArchiveEntry(entry)
      const name = parts.join('/').toLowerCase()
      if (names.has(name)) throw new Error('插件 ZIP 含重复条目')
      names.add(name)
      expanded += entry.uncompressedSize
      if (names.size > MAX_ENTRIES || expanded > MAX_EXPANDED_BYTES)
        throw new Error('插件 ZIP 展开后超过限制')

      let parent = root
      for (const part of directory ? parts : parts.slice(0, -1)) {
        parent = path.join(parent, part)
        await mkdir(parent, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'EEXIST') throw error
        })
        if (!(await lstat(parent)).isDirectory()) throw new Error('解压路径包含非目录或链接')
      }
      if (!directory) {
        const input = await zip.openReadStreamPromise(entry)
        const output = createWriteStream(path.join(parent, parts[parts.length - 1]), {
          flags: 'wx',
          mode: 0o600
        })
        // yauzl verifies the decoded byte count while streaming, before it can exceed the admitted size.
        await pipeline(input, output)
      }
    }
  } finally {
    zip.close()
  }
}
