import type { Readable } from 'node:stream'
import yauzl, { type Entry, type ZipFile } from 'yauzl'

export interface ZipSafetyLimits {
  maxEntries?: number
  maxUncompressedBytes?: number
  maxRatio?: number
}

const DEFAULT_LIMITS: Required<ZipSafetyLimits> = {
  maxEntries: 2000,
  maxUncompressedBytes: 100 * 1024 * 1024,
  maxRatio: 100
}

const RATIO_CHECK_MIN_BYTES = 1024 * 1024

function formatByteLimit(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    const mb = bytes / (1024 * 1024)
    return `${Number.isInteger(mb) ? mb : mb.toFixed(1)}MB`
  }
  if (bytes >= 1024) {
    const kb = bytes / 1024
    return `${Number.isInteger(kb) ? kb : kb.toFixed(1)}KB`
  }
  return `${bytes}B`
}

function inspectZipEntries(
  zipfile: ZipFile,
  cfg: Required<ZipSafetyLimits>
): Promise<{ entryCount: number; totalUncompressedBytes: number }> {
  return new Promise((resolve, reject) => {
    let entryCount = 0
    let declaredUncompressed = 0
    let actualUncompressed = 0
    let totalCompressed = 0
    let settled = false
    let activeStream: Readable | null = null

    const fail = (message: string) => {
      if (settled) return
      settled = true
      const stream = activeStream
      activeStream = null
      if (stream && !stream.destroyed) stream.destroy()
      zipfile.close()
      reject(new Error(message))
    }

    const checkBudget = (uncompressedBytes: number): boolean => {
      if (uncompressedBytes > cfg.maxUncompressedBytes) {
        fail(`压缩包解压后总大小超过安全上限（>${formatByteLimit(cfg.maxUncompressedBytes)}）`)
        return false
      }
      if (
        uncompressedBytes > RATIO_CHECK_MIN_BYTES &&
        (totalCompressed === 0 || uncompressedBytes / totalCompressed > cfg.maxRatio)
      ) {
        fail('压缩包压缩比异常，疑似压缩炸弹，已拒绝解析')
        return false
      }
      return true
    }

    zipfile.on('entry', (entry: Entry) => {
      if (settled) return
      entryCount += 1
      declaredUncompressed += entry.uncompressedSize
      totalCompressed += entry.compressedSize
      if (entryCount > cfg.maxEntries) {
        fail(`压缩包条目数超过安全上限（>${cfg.maxEntries}）`)
        return
      }
      if (!checkBudget(declaredUncompressed)) return
      if (/\/$/.test(entry.fileName)) {
        zipfile.readEntry()
        return
      }
      zipfile.openReadStream(entry, (streamErr, stream) => {
        if (settled) return
        if (streamErr || !stream) {
          fail('压缩包结构异常，已拒绝解析')
          return
        }
        activeStream = stream
        stream.on('data', (chunk: Buffer) => {
          if (settled) return
          actualUncompressed += chunk.length
          checkBudget(actualUncompressed)
        })
        stream.on('error', () => fail('压缩包结构异常，已拒绝解析'))
        stream.on('end', () => {
          if (activeStream === stream) activeStream = null
          if (settled) return
          zipfile.readEntry()
        })
      })
    })

    zipfile.on('end', () => {
      if (settled) return
      settled = true
      resolve({ entryCount, totalUncompressedBytes: actualUncompressed })
    })

    zipfile.on('error', () => fail('压缩包结构异常，已拒绝解析'))
    zipfile.readEntry()
  })
}

function openAndValidateZip(
  open: (cb: (err: Error | null, zipfile?: ZipFile) => void) => void,
  limits?: ZipSafetyLimits
): Promise<{ entryCount: number; totalUncompressedBytes: number }> {
  const cfg = { ...DEFAULT_LIMITS, ...limits }
  return new Promise((resolve, reject) => {
    open((err, zipfile) => {
      if (err || !zipfile) {
        reject(new Error('压缩包文件损坏或无法打开'))
        return
      }
      inspectZipEntries(zipfile, cfg).then(resolve, reject)
    })
  })
}

/** Validate a ZIP file against entry count, real decompressed byte size, and compression ratio limits. */
export function validateZipArchive(
  filePath: string,
  limits?: ZipSafetyLimits
): Promise<{ entryCount: number; totalUncompressedBytes: number }> {
  return openAndValidateZip(
    (cb) => yauzl.open(filePath, { lazyEntries: true, validateEntrySizes: false }, cb),
    limits
  )
}

/** Validate an in-memory ZIP buffer against the same ZIP-bomb limits. */
export function validateZipBuffer(
  bytes: Buffer,
  limits?: ZipSafetyLimits
): Promise<{ entryCount: number; totalUncompressedBytes: number }> {
  return openAndValidateZip(
    (cb) => yauzl.fromBuffer(bytes, { lazyEntries: true, validateEntrySizes: false }, cb),
    limits
  )
}
