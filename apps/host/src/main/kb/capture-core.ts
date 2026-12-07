import { lstat } from 'node:fs/promises'
import path from 'node:path'
import { MAX_INGEST_BATCH_FILES } from '../../shared/kb.ts'

function stripOuterQuotes(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

/** Extract `--kb-ingest <path>` and `--kb-ingest=<path>` arguments from an argv list. */
export function extractKbIngestArgs(argv: string[]): string[] {
  const paths: string[] = []
  let hasUnpairedBareFlag = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--kb-ingest') {
      const next = argv[i + 1]
      if (typeof next === 'string') {
        const cleaned = stripOuterQuotes(next)
        if (cleaned && !cleaned.startsWith('-')) {
          paths.push(cleaned)
          i += 1
          continue
        }
      }
      // Chromium reorders `second-instance` commandLine by inserting its own `--flags`
      // before trailing positional arguments; mark bare flag to collect positional paths below.
      hasUnpairedBareFlag = true
    } else if (typeof arg === 'string' && arg.startsWith('--kb-ingest=')) {
      const val = stripOuterQuotes(arg.slice('--kb-ingest='.length))
      if (val && !val.startsWith('-')) paths.push(val)
    }
  }

  if (hasUnpairedBareFlag) {
    for (let i = 1; i < argv.length; i += 1) {
      const arg = argv[i]
      if (typeof arg !== 'string') continue
      const cleaned = stripOuterQuotes(arg)
      if (!cleaned || cleaned.startsWith('-') || cleaned === '.') continue
      if (!paths.includes(cleaned)) paths.push(cleaned)
    }
  }

  return paths
}

export interface IngestArgBatcherOptions {
  windowMs?: number
  maxBatchSize?: number
  onBatch: (validPaths: string[], rejected: Array<{ path: string; reason: string }>) => void | Promise<void>
  onError?: (err: unknown) => void
}

function normalizeDedupeKey(filePath: string): string {
  const resolved = path.resolve(filePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/**
 * Debounces Explorer multi-select `--kb-ingest` invocations into a single validated batch,
 * filtering symlinks/directories/missing files and enforcing the per-batch file limit.
 */
export class IngestArgBatcher {
  private readonly windowMs: number
  private readonly maxBatchSize: number
  private readonly onBatch: IngestArgBatcherOptions['onBatch']
  private readonly onError?: IngestArgBatcherOptions['onError']
  private pending: string[] = []
  private pendingKeys = new Set<string>()
  private timer: ReturnType<typeof setTimeout> | null = null
  private disposed = false

  constructor(options: IngestArgBatcherOptions) {
    this.windowMs = options.windowMs ?? 500
    this.maxBatchSize = options.maxBatchSize ?? MAX_INGEST_BATCH_FILES
    this.onBatch = options.onBatch
    this.onError = options.onError
  }

  public push(filePaths: string[]): void {
    if (this.disposed) return
    for (const raw of filePaths) {
      const p = typeof raw === 'string' ? raw.trim() : ''
      if (!p) continue
      const key = normalizeDedupeKey(p)
      if (!this.pendingKeys.has(key)) {
        this.pendingKeys.add(key)
        this.pending.push(p)
      }
    }
    if (this.pending.length === 0) return
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      void this.flush().catch((err) => this.onError?.(err))
    }, this.windowMs)
  }

  public async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.disposed) return
    const batch = this.pending.splice(0, this.pending.length)
    this.pendingKeys.clear()
    if (batch.length === 0) return

    const validPaths: string[] = []
    const rejected: Array<{ path: string; reason: string }> = []

    for (const filePath of batch) {
      if (validPaths.length >= this.maxBatchSize) {
        rejected.push({ path: filePath, reason: `单批最多收录 ${this.maxBatchSize} 个文件` })
        continue
      }
      try {
        const info = await lstat(filePath)
        if (info.isSymbolicLink()) {
          rejected.push({ path: filePath, reason: '不支持符号链接' })
        } else if (!info.isFile()) {
          rejected.push({ path: filePath, reason: '仅支持普通文件' })
        } else {
          validPaths.push(filePath)
        }
      } catch {
        rejected.push({ path: filePath, reason: '文件不存在或无法访问' })
      }
    }

    if (this.disposed) return
    await this.onBatch(validPaths, rejected)
  }

  public dispose(): void {
    this.disposed = true
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.pending = []
    this.pendingKeys.clear()
  }
}
