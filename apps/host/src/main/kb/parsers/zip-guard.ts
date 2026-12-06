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

function inspectZipEntries(
  zipfile: ZipFile,
  cfg: Required<ZipSafetyLimits>
): Promise<{ entryCount: number; totalUncompressedBytes: number }> {
  return new Promise((resolve, reject) => {
    let entryCount = 0
    let totalUncompressed = 0
    let totalCompressed = 0
    let settled = false

    const fail = (message: string) => {
      if (settled) return
      settled = true
      zipfile.close()
      reject(new Error(message))
    }

    zipfile.on('entry', (entry: Entry) => {
      if (settled) return
      entryCount += 1
      totalUncompressed += entry.uncompressedSize
      totalCompressed += entry.compressedSize
      if (entryCount > cfg.maxEntries) {
        fail(`压缩包条目数超过安全上限（>${cfg.maxEntries}）`)
        return
      }
      if (totalUncompressed > cfg.maxUncompressedBytes) {
        fail('压缩包解压后总大小超过安全上限（100MB）')
        return
      }
      if (
        totalUncompressed > RATIO_CHECK_MIN_BYTES &&
        (totalCompressed === 0 || totalUncompressed / totalCompressed > cfg.maxRatio)
      ) {
        fail('压缩包压缩比异常，疑似压缩炸弹，已拒绝解析')
        return
      }
      zipfile.readEntry()
    })

    zipfile.on('end', () => {
      if (settled) return
      settled = true
      resolve({ entryCount, totalUncompressedBytes: totalUncompressed })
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

/** Validate a ZIP file against entry count, total uncompressed size, and compression ratio limits. */
export function validateZipArchive(
  filePath: string,
  limits?: ZipSafetyLimits
): Promise<{ entryCount: number; totalUncompressedBytes: number }> {
  return openAndValidateZip(
    (cb) => yauzl.open(filePath, { lazyEntries: true, validateEntrySizes: true }, cb),
    limits
  )
}

/** Validate an in-memory ZIP buffer against the same ZIP-bomb limits. */
export function validateZipBuffer(
  bytes: Buffer,
  limits?: ZipSafetyLimits
): Promise<{ entryCount: number; totalUncompressedBytes: number }> {
  return openAndValidateZip(
    (cb) => yauzl.fromBuffer(bytes, { lazyEntries: true, validateEntrySizes: true }, cb),
    limits
  )
}
