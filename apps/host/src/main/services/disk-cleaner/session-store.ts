import type { DiskCleanRuleHit, DiskLargeFileItem, DiskScanResult } from '@doujiao/plugin-sdk'

export const SCAN_SESSION_TTL_MS = 10 * 60 * 1000 // 10 分钟

export interface StoredScanEntry {
  scanId: string
  expiresAt: number
  result: DiskScanResult
  largeFileRecords: Array<{ path: string; sizeBytes: number; mtimeMs: number; item: DiskLargeFileItem }>
  ruleHitMap: Map<string, DiskCleanRuleHit>
}

/**
 * 扫描会话仓库（纯内存 + 10 分钟 TTL 过期，无 Electron 依赖）。
 */
export class ScanSessionStore {
  private readonly sessions = new Map<string, StoredScanEntry>()
  private latestScanId: string | null = null
  private readonly ttlMs: number

  constructor(ttlMs = SCAN_SESSION_TTL_MS) {
    this.ttlMs = ttlMs
  }

  save(entry: Omit<StoredScanEntry, 'expiresAt'>, nowMs = Date.now()): StoredScanEntry {
    this.prune(nowMs)
    const stored: StoredScanEntry = { ...entry, expiresAt: nowMs + this.ttlMs }
    this.sessions.set(entry.scanId, stored)
    this.latestScanId = entry.scanId
    return stored
  }

  get(scanId: string, nowMs = Date.now()): StoredScanEntry {
    const entry = this.sessions.get(scanId)
    if (!entry) throw new Error('扫描结果不存在，请重新扫描')
    if (nowMs > entry.expiresAt) {
      this.sessions.delete(scanId)
      throw new Error('扫描结果已过期（超过 10 分钟），请重新扫描')
    }
    return entry
  }

  getLatest(nowMs = Date.now()): StoredScanEntry | null {
    if (!this.latestScanId) return null
    try {
      return this.get(this.latestScanId, nowMs)
    } catch {
      return null
    }
  }

  prune(nowMs = Date.now()): void {
    for (const [id, entry] of this.sessions) {
      if (nowMs > entry.expiresAt) this.sessions.delete(id)
    }
  }
}
