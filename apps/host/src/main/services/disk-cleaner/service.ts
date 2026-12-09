import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFile, lstat, mkdir, readFile, statfs } from 'node:fs/promises'
import path from 'node:path'
import { app, dialog, shell, type BrowserWindow, type WebContents } from 'electron'
import type {
  DiskCleanElevatedActionId,
  DiskCleanExecutionResult,
  DiskCleanHistoryEntry,
  DiskCleanHistoryResponse,
  DiskCleanRuleHit,
  DiskCleanSkippedItem,
  DiskCleanSystemSettingTarget,
  DiskDriveInfo,
  DiskDriveOverview,
  DiskLargeFileItem,
  DiskMigrationCandidate,
  DiskMigrationRecord,
  DiskOverviewDistribution,
  DiskScanProgressEvent,
  DiskScanResult,
  DiskTaskProgressEvent,
} from '@doujiao/plugin-sdk'
import { adviseLargeFile } from './advisor.ts'
import { ELEVATED_ACTION_META, runElevatedActions, validateElevatedActionIds } from './elevated.ts'
import { DiskMigrator } from './migrator.ts'
import {
  isProtectedPathAsync,
  normalizeWinPath,
  safeDeletePath,
  verifyFileUnchanged,
} from './path-guard.ts'
import {
  CLEAN_RULES,
  MIGRATION_TEMPLATES,
  executeCommandClean,
  expandEnvAndWildcards,
  type CleanRule,
} from './rules.ts'
import {
  getOneDriveSkipRoots,
  measurePathSize,
  scanRulesPhase,
  type ScannedLargeFileRaw,
} from './scanner-core.ts'
import { detectCloudOnlyPaths, runScanInWorker, type WorkerScanHandle } from './scanner-worker.ts'
import { SCAN_SESSION_TTL_MS, ScanSessionStore, type StoredScanEntry } from './session-store.ts'
import { canDeliver } from '../../ipc/plugin-sender.ts'

const ALLOWED_SYSTEM_SETTINGS = new Set<DiskCleanSystemSettingTarget>([
  'ms-settings:storagesense',
  'ms-settings:appsfeatures',
])

function formatBytesHuman(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let val = bytes / 1024
  let idx = 0
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024
    idx += 1
  }
  return `${val.toFixed(val >= 100 ? 0 : 1)} ${units[idx]}`
}

async function listRunningProcesses(): Promise<Set<string>> {
  if (process.platform !== 'win32') return new Set()
  return new Promise((resolve) => {
    const child = spawn('tasklist.exe', ['/FO', 'CSV', '/NH'], {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    let out = ''
    child.stdout.on('data', (c) => {
      out += String(c)
    })
    child.on('error', () => resolve(new Set()))
    child.on('close', () => {
      const set = new Set<string>()
      for (const line of out.split(/\r?\n/)) {
        const match = /^"([^"]+)"/.exec(line.trim())
        if (match) set.add(match[1].toLowerCase())
      }
      resolve(set)
    })
  })
}

async function runFixedPowerShellJson<T>(script: string, timeoutMs = 12_000): Promise<T | null> {
  if (process.platform !== 'win32') return null
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  return new Promise((resolve) => {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
    )
    let out = ''
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {}
      resolve(null)
    }, timeoutMs)

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (c) => {
      out += String(c)
    })
    child.on('error', () => {
      clearTimeout(timer)
      resolve(null)
    })
    child.on('close', () => {
      clearTimeout(timer)
      try {
        const trimmed = out.trim()
        if (!trimmed) return resolve(null)
        resolve(JSON.parse(trimmed) as T)
      } catch {
        resolve(null)
      }
    })
  })
}

async function queryDrivesWindows(systemDrive: string): Promise<DiskDriveInfo[]> {
  const script = `
$disks = Get-CimInstance Win32_LogicalDisk | ForEach-Object {
  @{
    letter = $_.DeviceID
    label = if ($_.VolumeName) { $_.VolumeName } else { '' }
    fileSystem = if ($_.FileSystem) { $_.FileSystem } else { '' }
    driveTypeCode = [int]$_.DriveType
    totalBytes = if ($_.Size) { [double]$_.Size } else { 0 }
    freeBytes = if ($_.FreeSpace) { [double]$_.FreeSpace } else { 0 }
  }
}
@($disks) | ConvertTo-Json -Compress
`.trim()

  const raw = await runFixedPowerShellJson<any>(script)
  const list = Array.isArray(raw) ? raw : raw ? [raw] : []
  const sysUpper = systemDrive.toUpperCase()

  return list
    .filter((d) => d && typeof d.letter === 'string' && d.totalBytes > 0)
    .map((d) => {
      const letter = String(d.letter).toUpperCase()
      const driveType: DiskDriveInfo['driveType'] =
        d.driveTypeCode === 3
          ? 'fixed'
          : d.driveTypeCode === 2
            ? 'removable'
            : d.driveTypeCode === 4
              ? 'network'
              : 'unknown'
      const fileSystem = String(d.fileSystem || '')
      const isSystemDrive = letter === sysUpper
      const eligibleForMigration =
        !isSystemDrive &&
        driveType === 'fixed' &&
        (fileSystem.toUpperCase() === 'NTFS' || fileSystem.toUpperCase() === 'REFS')
      const totalBytes = Number(d.totalBytes) || 0
      const freeBytes = Number(d.freeBytes) || 0
      return {
        letter,
        label: String(d.label || (isSystemDrive ? '本地磁盘' : '数据盘')),
        fileSystem,
        driveType,
        totalBytes,
        freeBytes,
        usedBytes: Math.max(0, totalBytes - freeBytes),
        isSystemDrive,
        eligibleForMigration,
      }
    })
}

async function queryRecycleBinByDrive(): Promise<Array<{ drive: string; sizeBytes: number; itemCount: number }>> {
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
$shell = New-Object -ComObject Shell.Application
$rb = $shell.NameSpace(0xa)
$map = @{}
if ($rb) {
  foreach ($item in $rb.Items()) {
    $orig = $rb.GetDetailsOf($item, 1)
    $drive = if ($orig -and $orig.Length -ge 2 -and $orig[1] -eq ':') { $orig.Substring(0, 2).ToUpper() } else { 'C:' }
    if (-not $map.ContainsKey($drive)) { $map[$drive] = @{ drive = $drive; sizeBytes = 0.0; itemCount = 0 } }
    $map[$drive].sizeBytes += [double]$item.Size
    $map[$drive].itemCount += 1
  }
}
@($map.Values) | ConvertTo-Json -Compress
`.trim()

  const raw = await runFixedPowerShellJson<any>(script, 10_000)
  const list = Array.isArray(raw) ? raw : raw ? [raw] : []
  return list
    .filter((x) => x && typeof x.drive === 'string')
    .map((x) => ({
      drive: String(x.drive).toUpperCase(),
      sizeBytes: Number(x.sizeBytes) || 0,
      itemCount: Number(x.itemCount) || 0,
    }))
    .sort((a, b) => a.drive.localeCompare(b.drive))
}

async function clearRecycleBinDrives(drives: string[]): Promise<void> {
  const safeDrives = drives
    .map((d) => d.trim().toUpperCase())
    .filter((d) => /^[A-Z]:$/.test(d))
  if (safeDrives.length === 0) return

  const driveArgs = safeDrives.map((d) => `'${d[0]}'`).join(',')
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
foreach ($d in @(${driveArgs})) {
  Clear-RecycleBin -DriveLetter $d -Force -ErrorAction SilentlyContinue
}
`.trim()
  await runFixedPowerShellJson(script, 30_000)
}

async function getDriveFreeBytes(driveLetter: string): Promise<number> {
  try {
    const info = await statfs(`${driveLetter.slice(0, 2)}\\`)
    return Number(info.bavail) * Number(info.bsize)
  } catch {
    return 0
  }
}

export class DiskCleanerService {
  private static instance: DiskCleanerService | null = null

  private readonly systemDrive: string
  private readonly userDataDir: string
  private readonly userProfileDir?: string
  private readonly dataDir: string
  private readonly historyFile: string
  private readonly migrator: DiskMigrator
  private readonly sessions = new ScanSessionStore()

  private activeScan: {
    scanId: string
    phase1Abort: AbortController
    worker?: WorkerScanHandle
  } | null = null

  private writeLocked = false
  private readonly lockedPaths = new Set<string>()
  private recoveryNotices: string[] = []
  private readonly listeners = new Set<WebContents>()

  private constructor() {
    this.systemDrive = (process.env.SystemDrive || 'C:').slice(0, 2).toUpperCase()
    this.userDataDir = app.getPath('userData')
    const profileEnv = process.env.USERPROFILE?.trim()
    this.userProfileDir = profileEnv ? profileEnv : undefined
    this.dataDir = path.win32.join(this.userDataDir, 'plugin-data', 'disk-cleaner')
    this.historyFile = path.win32.join(this.dataDir, 'history.jsonl')
    this.migrator = new DiskMigrator(this.dataDir, {
      userDataDir: this.userDataDir,
      userProfileDir: this.userProfileDir,
      systemDrive: this.systemDrive,
    })
  }

  static getInstance(): DiskCleanerService {
    if (!DiskCleanerService.instance) {
      DiskCleanerService.instance = new DiskCleanerService()
    }
    return DiskCleanerService.instance
  }

  registerListener(wc: WebContents): void {
    if (this.listeners.has(wc)) return
    this.listeners.add(wc)
    wc.once('destroyed', () => this.listeners.delete(wc))
  }

  private broadcast(channel: 'plugin:disk-cleaner:scan-progress' | 'plugin:disk-cleaner:task-progress', payload: unknown): void {
    for (const wc of Array.from(this.listeners)) {
      if (wc.isDestroyed()) {
        this.listeners.delete(wc)
        continue
      }
      if (canDeliver(wc, 'plugin:disk-cleaner:get-drive-overview')) {
        try {
          wc.send(channel, payload)
        } catch {}
      }
    }
  }

  private recoveryPromise: Promise<void> | null = null

  recoverOnStartup(): Promise<void> {
    if (!this.recoveryPromise) {
      this.recoveryPromise = this.runStartupRecovery()
    }
    return this.recoveryPromise
  }

  /** 所有写操作与历史读取入口的就绪门闩：启动恢复未完成前不执行，避免与恢复流程并发改目录/台账 */
  private async ensureRecovered(): Promise<void> {
    await this.recoverOnStartup()
  }

  private async runStartupRecovery(): Promise<void> {
    try {
      const notices = await this.migrator.recoverIncompleteMigrations()
      if (notices.length > 0) {
        this.recoveryNotices = notices
        await this.appendHistory({
          id: `hist-${randomUUID().slice(0, 8)}`,
          timestamp: Date.now(),
          kind: 'startup-recovery',
          summary: notices.join('；'),
          ruleOrActionIds: ['startup-recovery'],
          itemCount: notices.length,
          estimatedFreedBytes: 0,
          actualFreedBytes: 0,
          skippedCount: 0,
        })
      }
    } catch (err) {
      console.error('[DiskCleaner] 启动恢复失败:', err)
    }
  }

  async shutdown(): Promise<void> {
    await this.cancelScan().catch(() => {})
  }

  getRecoveryNotices(): string[] {
    return [...this.recoveryNotices]
  }

  private async appendHistory(entry: DiskCleanHistoryEntry): Promise<void> {
    try {
      await mkdir(this.dataDir, { recursive: true })
      await appendFile(this.historyFile, JSON.stringify(entry) + '\n', 'utf8')
    } catch (err) {
      console.error('[DiskCleaner] 写入历史日志失败:', err)
    }
  }

  async getHistory(): Promise<DiskCleanHistoryResponse> {
    await this.ensureRecovered()
    let history: DiskCleanHistoryEntry[] = []
    try {
      const raw = await readFile(this.historyFile, 'utf8')
      history = raw
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => {
          try {
            return JSON.parse(line) as DiskCleanHistoryEntry
          } catch {
            return null
          }
        })
        .filter((x): x is DiskCleanHistoryEntry => x !== null)
        .reverse()
        .slice(0, 200)
    } catch {
      history = []
    }
    const migrations = await this.migrator.listRecords()
    return {
      history,
      migrations,
      recoveryNotices: [...this.recoveryNotices],
    }
  }

  async getDriveOverview(): Promise<DiskDriveOverview> {
    const [drives, recycleBinByDrive] = await Promise.all([
      queryDrivesWindows(this.systemDrive),
      queryRecycleBinByDrive(),
    ])
    const systemDrive = drives.find((d) => d.isSystemDrive) ?? null
    const latest = this.sessions.getLatest()
    return {
      drives,
      systemDrive,
      recycleBinByDrive,
      distribution: latest?.result.distribution,
    }
  }

  private async confirmNativeDialog(
    win: BrowserWindow | null,
    options: { title: string; message: string; detail: string; confirmLabel: string },
  ): Promise<boolean> {
    const choice = await dialog.showMessageBox(win ?? (undefined as any), {
      type: 'warning',
      title: options.title,
      message: options.message,
      detail: options.detail,
      buttons: ['取消', options.confirmLabel],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    })
    return choice.response === 1
  }

  private async withWriteLock<T>(pathsToLock: string[], fn: () => Promise<T>): Promise<T> {
    if (this.writeLocked) {
      throw new Error('当前已有清理或迁移任务正在执行，请等待完成后再试')
    }
    this.writeLocked = true
    const normalizedLocks = pathsToLock.map((p) => p.toLowerCase())
    for (const p of normalizedLocks) this.lockedPaths.add(p)
    try {
      return await fn()
    } finally {
      for (const p of normalizedLocks) this.lockedPaths.delete(p)
      this.writeLocked = false
    }
  }

  private buildDistribution(
    dirTree: DiskScanResult['dirTree'],
    rules: DiskCleanRuleHit[],
    systemDriveUsed: number,
  ): DiskOverviewDistribution {
    const findTop = (name: string) =>
      dirTree.find((n) => n.name.toLowerCase() === name.toLowerCase())?.sizeBytes ?? 0
    const systemBytes = findTop('Windows')
    const appsBytes = findTop('Program Files') + findTop('Program Files (x86)') + findTop('ProgramData')
    const cacheBytes = rules
      .filter((r) => r.risk === 'safe' || r.risk === 'caution')
      .reduce((acc, r) => acc + r.sizeBytes, 0)
    const usersTotal = findTop('Users')
    const userBytes = Math.max(0, usersTotal - cacheBytes)
    const known = systemBytes + appsBytes + cacheBytes + userBytes
    const otherBytes = Math.max(0, systemDriveUsed - known)
    return { systemBytes, appsBytes, cacheBytes, userBytes, otherBytes }
  }

  async startScan(options?: { minFileBytes?: number }): Promise<{ scanId: string }> {
    if (this.activeScan) {
      throw new Error('已有扫描任务正在进行，请先等待完成或取消当前扫描')
    }

    const rawMin = typeof options?.minFileBytes === 'number' ? options.minFileBytes : 100 * 1024 * 1024
    const minFileBytes = Math.max(10 * 1024 * 1024, Math.floor(rawMin))
    const scanId = `scan-${Date.now()}-${randomUUID().slice(0, 6)}`
    const phase1Abort = new AbortController()
    this.activeScan = { scanId, phase1Abort }

    const startedAt = Date.now()
    void this.runTwoPhaseScan(scanId, minFileBytes, startedAt, phase1Abort)
    return { scanId }
  }

  private async runTwoPhaseScan(
    scanId: string,
    minFileBytes: number,
    startedAt: number,
    phase1Abort: AbortController,
  ): Promise<void> {
    try {
      const [runningProcesses, recycleBins, drives] = await Promise.all([
        listRunningProcesses(),
        queryRecycleBinByDrive(),
        queryDrivesWindows(this.systemDrive),
      ])
      const rbTotalBytes = recycleBins.reduce((s, r) => s + r.sizeBytes, 0)
      const rbTotalCount = recycleBins.reduce((s, r) => s + r.itemCount, 0)
      const sysUsed = drives.find((d) => d.isSystemDrive)?.usedBytes ?? 0

      // 第 1 阶段：规则快扫
      this.broadcast('plugin:disk-cleaner:scan-progress', {
        scanId,
        phase: 'rules',
        currentPath: '正在扫描已知缓存规则…',
        scannedFiles: 0,
        scannedBytes: 0,
        inaccessibleDirs: 0,
      } satisfies DiskScanProgressEvent)

      const phase1 = await scanRulesPhase({
        runningProcesses,
        recycleBinBytes: rbTotalBytes,
        recycleBinCount: rbTotalCount,
        signal: phase1Abort.signal,
      })

      if (phase1Abort.signal.aborted) {
        this.broadcast('plugin:disk-cleaner:scan-progress', {
          scanId,
          phase: 'cancelled',
          currentPath: '',
          scannedFiles: 0,
          scannedBytes: 0,
          inaccessibleDirs: 0,
        } satisfies DiskScanProgressEvent)
        return
      }

      // 立即推送第 1 阶段缓存规则结果，让界面几秒内出数
      const interimSummary = {
        safeCleanBytes: phase1.hits
          .filter((r) => r.risk === 'safe' && r.cleanKind !== 'guide')
          .reduce((a, b) => a + b.sizeBytes, 0),
        cautionBytes: phase1.hits
          .filter((r) => r.risk === 'caution' && r.cleanKind !== 'guide')
          .reduce((a, b) => a + b.sizeBytes, 0),
        migrateBytes: phase1.hits
          .filter((r) => r.risk === 'migrate')
          .reduce((a, b) => a + b.sizeBytes, 0),
        inaccessibleDirs: 0,
        scannedFiles: 0,
        phase1DurationMs: phase1.durationMs,
      }

      const interimResult: DiskScanResult = {
        scanId,
        startedAt,
        expiresAt: Date.now() + SCAN_SESSION_TTL_MS,
        phase: 'full',
        rules: phase1.hits,
        largeFiles: [],
        dirTree: [],
        summary: interimSummary,
        distribution: this.buildDistribution([], phase1.hits, sysUsed),
      }
      this.sessions.save({
        scanId,
        result: interimResult,
        largeFileRecords: [],
        ruleHitMap: new Map(phase1.hits.map((h) => [h.id, h])),
      })

      this.broadcast('plugin:disk-cleaner:scan-progress', {
        scanId,
        phase: 'full',
        currentPath: `${this.systemDrive}\\`,
        scannedFiles: 0,
        scannedBytes: 0,
        inaccessibleDirs: 0,
        rulesResult: phase1.hits,
      } satisfies DiskScanProgressEvent)

      // 第 2 阶段：Worker Thread 后台扫全盘
      const worker = runScanInWorker(
        {
          rootDir: `${this.systemDrive}\\`,
          minFileBytes,
          maxLargeFiles: 220, // 预留余量供云端占位过滤
          maxTreeDepth: 4,
          maxChildrenPerNode: 30,
          skipRoots: getOneDriveSkipRoots(process.env),
          progressIntervalMs: 250,
        },
        (sample) => {
          this.broadcast('plugin:disk-cleaner:scan-progress', {
            scanId,
            phase: 'full',
            currentPath: sample.currentPath,
            scannedFiles: sample.scannedFiles,
            scannedBytes: sample.scannedBytes,
            inaccessibleDirs: sample.inaccessibleDirs,
          } satisfies DiskScanProgressEvent)
        },
      )

      if (this.activeScan && this.activeScan.scanId === scanId) {
        this.activeScan.worker = worker
      }

      const phase2 = await worker.promise
      if (phase2.cancelled || phase1Abort.signal.aborted) {
        this.broadcast('plugin:disk-cleaner:scan-progress', {
          scanId,
          phase: 'cancelled',
          currentPath: '',
          scannedFiles: phase2.scannedFiles,
          scannedBytes: phase2.scannedBytes,
          inaccessibleDirs: phase2.inaccessibleDirs,
        } satisfies DiskScanProgressEvent)
        return
      }

      // 过滤 OneDrive 仅云端占位文件
      const cloudSet = await detectCloudOnlyPaths(phase2.largeFiles.map((f) => f.path))
      const localLarge: ScannedLargeFileRaw[] = phase2.largeFiles
        .filter((f) => !cloudSet.has(f.path.toLowerCase()))
        .slice(0, 200)

      const nowMs = Date.now()
      const downloadsDir = process.env.USERPROFILE ? path.win32.join(process.env.USERPROFILE, 'Downloads') : undefined
      const appDataDir = process.env.USERPROFILE ? path.win32.join(process.env.USERPROFILE, 'AppData') : undefined

      const largeFileRecords: StoredScanEntry['largeFileRecords'] = []
      const largeFiles: DiskLargeFileItem[] = []

      for (let i = 0; i < localLarge.length; i++) {
        const raw = localLarge[i]
        const lower = raw.path.toLowerCase()
        let matchedRule: CleanRule | undefined
        for (const [rulePathLower, rule] of phase1.matchedPathToRule) {
          if (lower === rulePathLower || lower.startsWith(rulePathLower + '\\')) {
            matchedRule = rule
            break
          }
        }

        const advice = adviseLargeFile(
          {
            path: raw.path,
            sizeBytes: raw.sizeBytes,
            mtimeMs: raw.mtimeMs,
            hasSiblingExtractedDir: raw.hasSiblingExtractedDir,
            matchedRule: matchedRule
              ? {
                  id: matchedRule.id,
                  risk: matchedRule.risk,
                  reason: matchedRule.reason,
                  openSettingTarget:
                    matchedRule.clean.kind === 'guide' ? matchedRule.clean.openTarget : undefined,
                }
              : undefined,
          },
          {
            nowMs,
            downloadsDir,
            appDataDir,
            userDataDir: this.userDataDir,
            userProfileDir: this.userProfileDir,
            systemDrive: this.systemDrive,
          },
        )

        const item: DiskLargeFileItem = {
          index: i,
          name: raw.name,
          displayPath: raw.path,
          sizeBytes: raw.sizeBytes,
          mtimeMs: raw.mtimeMs,
          extension: raw.extension,
          risk: advice.risk,
          reason: advice.reason,
          actions: advice.actions,
          matchedRuleId: advice.matchedRuleId,
          openSettingTarget: advice.openSettingTarget,
        }
        largeFiles.push(item)
        largeFileRecords.push({ path: raw.path, sizeBytes: raw.sizeBytes, mtimeMs: raw.mtimeMs, item })
      }

      const finalResult: DiskScanResult = {
        scanId,
        startedAt,
        completedAt: nowMs,
        expiresAt: nowMs + SCAN_SESSION_TTL_MS,
        phase: 'done',
        rules: phase1.hits,
        largeFiles,
        dirTree: phase2.dirTree,
        summary: {
          ...interimSummary,
          inaccessibleDirs: phase2.inaccessibleDirs,
          scannedFiles: phase2.scannedFiles,
          phase2DurationMs: phase2.durationMs,
        },
        distribution: this.buildDistribution(phase2.dirTree, phase1.hits, sysUsed),
      }

      this.sessions.save(
        {
          scanId,
          result: finalResult,
          largeFileRecords,
          ruleHitMap: new Map(phase1.hits.map((h) => [h.id, h])),
        },
        nowMs,
      )

      this.broadcast('plugin:disk-cleaner:scan-progress', {
        scanId,
        phase: 'done',
        currentPath: '',
        scannedFiles: phase2.scannedFiles,
        scannedBytes: phase2.scannedBytes,
        inaccessibleDirs: phase2.inaccessibleDirs,
        result: finalResult,
      } satisfies DiskScanProgressEvent)
    } catch (err) {
      this.broadcast('plugin:disk-cleaner:scan-progress', {
        scanId,
        phase: 'error',
        currentPath: '',
        scannedFiles: 0,
        scannedBytes: 0,
        inaccessibleDirs: 0,
        error: err instanceof Error ? err.message : String(err),
      } satisfies DiskScanProgressEvent)
    } finally {
      if (this.activeScan?.scanId === scanId) {
        this.activeScan = null
      }
    }
  }

  async cancelScan(): Promise<boolean> {
    const active = this.activeScan
    if (!active) return false
    active.phase1Abort.abort()
    if (active.worker) {
      await active.worker.cancel().catch(() => {})
    }
    this.activeScan = null
    return true
  }

  async cleanItems(
    win: BrowserWindow | null,
    request: {
      ruleIds?: string[]
      scanId?: string
      indices?: number[]
      mode?: 'trash' | 'permanent'
      recycleBinDrives?: string[]
    },
  ): Promise<DiskCleanExecutionResult> {
    await this.ensureRecovered()
    const ruleIds = Array.isArray(request.ruleIds) ? request.ruleIds.filter((x) => typeof x === 'string') : []
    const indices = Array.isArray(request.indices)
      ? request.indices.filter((x) => typeof x === 'number' && Number.isInteger(x) && x >= 0)
      : []

    if (ruleIds.length === 0 && indices.length === 0) {
      throw new Error('未选择任何待清理项')
    }

    // 1. 解析并校验所有目标（绝不接受前端任意路径）
    const selectedRules: Array<{ rule: CleanRule; hit?: DiskCleanRuleHit; paths: string[] }> = []
    let estimatedBytes = 0
    const riskPreview: Array<{ label: string; size: number; riskRank: number }> = []
    const runningProcs = await listRunningProcesses()

    const latestSession = request.scanId ? this.sessions.get(request.scanId) : this.sessions.getLatest()

    for (const rid of ruleIds) {
      const rule = CLEAN_RULES.find((r) => r.id === rid)
      if (!rule) throw new Error(`未知规则 ID: ${rid}`)
      if (rule.risk === 'protected' || rule.clean.kind === 'guide') {
        throw new Error(`规则「${rule.name}」为受保护或仅指引项，不允许自动删除`)
      }
      if (rule.clean.kind === 'elevated') {
        throw new Error(`规则「${rule.name}」需要管理员提权，请走提权清理通道`)
      }
      const blocked = (rule.lockedBy ?? []).filter((p) => runningProcs.has(p.toLowerCase()))
      if (blocked.length > 0) {
        throw new Error(`清理「${rule.name}」前请先关闭 ${blocked.join(' / ')}`)
      }
      const hit = latestSession?.ruleHitMap.get(rid)
      let paths: string[]
      if (rule.specialDetector) {
        // 探测器类规则没有可兜底展开的原始路径：无扫描命中时拒绝执行，
        // 绝不退回展开 rule.paths（占位路径会指向全部版本目录或用户根目录）
        if (!hit || hit.matchedPaths.length === 0) {
          throw new Error(
            `规则「${rule.name}」需要先完成扫描以确定目标列表，当前无有效扫描结果，已拒绝执行`,
          )
        }
        paths = hit.matchedPaths
      } else {
        paths = hit?.matchedPaths ?? (rule.paths.length > 0 ? await expandEnvAndWildcards(rule.paths) : [])
      }
      const sz = hit?.sizeBytes ?? 0
      estimatedBytes += sz
      selectedRules.push({ rule, hit, paths })
      riskPreview.push({ label: rule.name, size: sz, riskRank: rule.risk === 'caution' ? 2 : 1 })
    }

    const selectedLargeFiles: Array<{ path: string; sizeBytes: number; mtimeMs: number; item: DiskLargeFileItem }> = []
    if (indices.length > 0) {
      if (!request.scanId) throw new Error('清理大文件必须附带有效的扫描 ID')
      const session = this.sessions.get(request.scanId)
      for (const idx of indices) {
        const rec = session.largeFileRecords[idx]
        if (!rec) throw new Error(`无效的大文件序号: ${idx}`)
        if (rec.item.risk === 'protected') {
          throw new Error(`文件「${rec.item.name}」命中系统保护名单，禁止删除`)
        }
        selectedLargeFiles.push(rec)
        estimatedBytes += rec.sizeBytes
        riskPreview.push({
          label: `${rec.item.name} (${formatBytesHuman(rec.sizeBytes)})`,
          size: rec.sizeBytes,
          riskRank: rec.item.risk === 'migrate' ? 3 : 2,
        })
      }
    }

    // 回收站目标盘符：必须与宿主枚举到的真实磁盘交集，渲染进程无权指定任意盘符
    let resolvedRecycleDrives: string[] | undefined
    if (selectedRules.some((r) => r.rule.clean.kind === 'recycle-bin')) {
      const requested = Array.isArray(request.recycleBinDrives)
        ? request.recycleBinDrives.filter((d): d is string => typeof d === 'string')
        : []
      if (requested.length > 0) {
        const realDrives = new Set(
          (await queryDrivesWindows(this.systemDrive)).map((d) => d.letter.toUpperCase()),
        )
        resolvedRecycleDrives = requested
          .map((d) => d.trim().toUpperCase())
          .filter((d) => /^[A-Z]:$/.test(d) && realDrives.has(d))
        if (resolvedRecycleDrives.length === 0) {
          throw new Error('所选回收站盘符不存在或无效，已拒绝执行')
        }
      } else {
        resolvedRecycleDrives = [this.systemDrive]
      }
    }

    // 决定大文件清理方式：默认进回收站；规则缓存默认永久删除
    const largeFileMode: 'trash' | 'permanent' = request.mode === 'permanent' ? 'permanent' : 'trash'
    const hasPermanent = selectedRules.length > 0 || (selectedLargeFiles.length > 0 && largeFileMode === 'permanent')

    if (hasPermanent) {
      riskPreview.sort((a, b) => b.riskRank - a.riskRank || b.size - a.size)
      const top3 = riskPreview
        .slice(0, 3)
        .map((r, i) => `${i + 1}. ${r.label}`)
        .join('\n')
      const totalCount = selectedRules.length + selectedLargeFiles.length
      const confirmed = await this.confirmNativeDialog(win, {
        title: '确认永久清理',
        message: `确定永久清理这 ${totalCount} 项（预计 ${formatBytesHuman(estimatedBytes)}）吗？`,
        detail: `永久删除的内容无法从回收站还原。\n\n风险较高 / 体积最大的项目：\n${top3}`,
        confirmLabel: '确认永久清理',
      })
      if (!confirmed) {
        return {
          canceled: true,
          requestedCount: totalCount,
          deletedFiles: 0,
          estimatedFreedBytes: estimatedBytes,
          actualFreedBytes: 0,
          usedRecycleBin: false,
          skipped: [],
          errors: [],
        }
      }
    }

    const pathsToLock = [
      ...selectedRules.flatMap((r) => r.paths),
      ...selectedLargeFiles.map((f) => f.path),
    ]

    return this.withWriteLock(pathsToLock, async () => {
      const taskId = `clean-${randomUUID().slice(0, 6)}`
      const freeBefore = await getDriveFreeBytes(this.systemDrive)
      let deletedFiles = 0
      const skipped: DiskCleanSkippedItem[] = []
      const errors: string[] = []
      let usedRecycleBin = false
      const deletedLargeFileIndices: number[] = []
      const updatedRules: Array<{ id: string; sizeBytes: number; fileCount: number }> = []

      // 执行规则缓存清理
      for (let i = 0; i < selectedRules.length; i++) {
        const { rule, paths } = selectedRules[i]
        this.broadcast('plugin:disk-cleaner:task-progress', {
          taskType: 'clean',
          taskId,
          stage: 'cleaning',
          message: `正在清理：${rule.name}`,
          percent: Math.round((i / Math.max(1, selectedRules.length + selectedLargeFiles.length)) * 100),
        } satisfies DiskTaskProgressEvent)

        if (rule.clean.kind === 'recycle-bin') {
          await clearRecycleBinDrives(resolvedRecycleDrives ?? [this.systemDrive])
          deletedFiles += 1
        } else if (rule.clean.kind === 'command') {
          const cmdRes = await executeCommandClean(rule.clean, {
            resolvedPaths: paths,
            fallbackClean: async (fbPaths) => {
              let fDel = 0
              const fSkip: Array<{ path: string; reason: string }> = []
              const fErr: string[] = []
              for (const p of fbPaths) {
                const r = await safeDeletePath(p, {
                  keepRootDir: true,
                  userDataDir: this.userDataDir,
                  userProfileDir: this.userProfileDir,
                  systemDrive: this.systemDrive,
                })
                fDel += r.deletedFiles
                fSkip.push(...r.skipped)
                fErr.push(...r.errors)
              }
              return { deletedFiles: fDel, skipped: fSkip, errors: fErr }
            },
          })
          deletedFiles += cmdRes.deletedFiles
          for (const s of cmdRes.skipped) skipped.push({ displayPath: s.path, reason: s.reason })
          errors.push(...cmdRes.errors)
        } else if (rule.clean.kind === 'contents') {
          const fileRe = rule.clean.filePattern ? new RegExp(rule.clean.filePattern, 'i') : null
          const cleanOlderThanDays = rule.clean.olderThanDays
          for (const p of paths) {
            if (fileRe) {
              // 仅删匹配正则的文件
              const { readdir } = await import('node:fs/promises')
              const walkFilter = async (dir: string): Promise<void> => {
                let entries
                try {
                  entries = await readdir(dir, { withFileTypes: true })
                } catch {
                  return
                }
                for (const entry of entries) {
                  const full = path.win32.join(dir, entry.name)
                  try {
                    const st = await lstat(full)
                    if (st.isSymbolicLink()) continue
                    if (st.isDirectory()) {
                      await walkFilter(full)
                    } else if (st.isFile() && fileRe.test(entry.name)) {
                      const r = await safeDeletePath(full, {
                        keepRootDir: false,
                        olderThanDays: cleanOlderThanDays,
                        userDataDir: this.userDataDir,
                        userProfileDir: this.userProfileDir,
                        systemDrive: this.systemDrive,
                      })
                      deletedFiles += r.deletedFiles
                      for (const s of r.skipped) skipped.push({ displayPath: s.path, reason: s.reason })
                    }
                  } catch {}
                }
              }
              await walkFilter(p)
            } else {
              const r = await safeDeletePath(p, {
                keepRootDir: rule.specialDetector ? false : true,
                olderThanDays: rule.clean.olderThanDays,
                userDataDir: this.userDataDir,
                userProfileDir: this.userProfileDir,
                systemDrive: this.systemDrive,
              })
              deletedFiles += r.deletedFiles
              for (const s of r.skipped) skipped.push({ displayPath: s.path, reason: s.reason })
              errors.push(...r.errors)
            }
          }
        }
      }

      // 执行大文件清理（删除前复核大小、修改时间和链接属性）
      for (const fileRec of selectedLargeFiles) {
        if (
          await isProtectedPathAsync(fileRec.path, {
            userDataDir: this.userDataDir,
            userProfileDir: this.userProfileDir,
            systemDrive: this.systemDrive,
          })
        ) {
          skipped.push({ displayPath: fileRec.path, reason: '命中系统保护名单，已跳过' })
          continue
        }
        const check = await verifyFileUnchanged(fileRec.path, {
          size: fileRec.sizeBytes,
          mtimeMs: fileRec.mtimeMs,
        })
        if (!check.ok) {
          skipped.push({ displayPath: fileRec.path, reason: check.reason ?? '文件已变化，已跳过' })
          continue
        }

        if (largeFileMode === 'trash') {
          try {
            await shell.trashItem(fileRec.path)
            deletedFiles += 1
            usedRecycleBin = true
            deletedLargeFileIndices.push(fileRec.item.index)
          } catch (err) {
            skipped.push({
              displayPath: fileRec.path,
              reason: `移入回收站失败：${err instanceof Error ? err.message : String(err)}`,
            })
          }
        } else {
          const r = await safeDeletePath(fileRec.path, {
            keepRootDir: false,
            userDataDir: this.userDataDir,
            userProfileDir: this.userProfileDir,
            systemDrive: this.systemDrive,
          })
          deletedFiles += r.deletedFiles
          if (r.deletedFiles > 0) deletedLargeFileIndices.push(fileRec.item.index)
          for (const s of r.skipped) skipped.push({ displayPath: s.path, reason: s.reason })
          errors.push(...r.errors)
        }
      }

      // 重新统计已清理规则的实际剩余大小（快速局部复测，反映跳过/锁定文件）
      if (selectedRules.length > 0) {
        const latestRb = selectedRules.some((r) => r.rule.clean.kind === 'recycle-bin')
          ? await queryRecycleBinByDrive()
          : null
        for (const { rule, paths } of selectedRules) {
          if (rule.clean.kind === 'recycle-bin' && latestRb) {
            updatedRules.push({
              id: rule.id,
              sizeBytes: latestRb.reduce((s, r) => s + r.sizeBytes, 0),
              fileCount: latestRb.reduce((s, r) => s + r.itemCount, 0),
            })
            continue
          }
          let remBytes = 0
          let remFiles = 0
          const measureOpts =
            rule.clean.kind === 'contents'
              ? { olderThanDays: rule.clean.olderThanDays, filePattern: rule.clean.filePattern }
              : {}
          for (const p of paths) {
            const m = await measurePathSize(p, measureOpts)
            remBytes += m.sizeBytes
            remFiles += m.fileCount
          }
          updatedRules.push({ id: rule.id, sizeBytes: remBytes, fileCount: remFiles })
        }
      }

      // 若清理缓存同时移除了大文件列表里的文件，同步标记为已删
      if (latestSession && selectedRules.length > 0) {
        const cleanedRuleIdSet = new Set(selectedRules.map((r) => r.rule.id))
        const alreadyMarked = new Set(deletedLargeFileIndices)
        for (const rec of latestSession.largeFileRecords) {
          if (alreadyMarked.has(rec.item.index)) continue
          if (rec.item.matchedRuleId && cleanedRuleIdSet.has(rec.item.matchedRuleId)) {
            try {
              await lstat(rec.path)
            } catch {
              deletedLargeFileIndices.push(rec.item.index)
            }
          }
        }
      }

      // 同步更新宿主内存中的扫描快照
      if (latestSession) {
        if (updatedRules.length > 0) {
          const updMap = new Map(updatedRules.map((u) => [u.id, u]))
          for (const hit of latestSession.result.rules) {
            const u = updMap.get(hit.id)
            if (u) {
              hit.sizeBytes = u.sizeBytes
              hit.fileCount = u.fileCount
              hit.defaultChecked = hit.defaultChecked && u.sizeBytes > 0
            }
          }
        }
        if (deletedLargeFileIndices.length > 0) {
          const delSet = new Set(deletedLargeFileIndices)
          latestSession.result.largeFiles = latestSession.result.largeFiles.filter((f) => !delSet.has(f.index))
        }
      }

      const freeAfter = await getDriveFreeBytes(this.systemDrive)
      const actualFreedBytes = Math.max(0, freeAfter - freeBefore)

      let discrepancyNote: string | undefined
      if (usedRecycleBin) {
        discrepancyNote = '大文件已移入回收站，清空回收站后才会真正腾出 C 盘空间。'
      } else if (estimatedBytes > 50 * 1024 * 1024 && actualFreedBytes < estimatedBytes * 0.5) {
        discrepancyNote = '实际腾出空间低于估算，常见原因：部分文件正被占用已跳过、存在硬链接共享占用，或系统同步写入了新数据。'
      }

      await this.appendHistory({
        id: `hist-${randomUUID().slice(0, 8)}`,
        timestamp: Date.now(),
        kind: 'clean',
        summary: `清理 ${selectedRules.length} 类缓存 / ${selectedLargeFiles.length} 个大文件${usedRecycleBin ? '（大文件进回收站）' : ''}`,
        ruleOrActionIds: [
          ...selectedRules.map((r) => r.rule.id),
          ...selectedLargeFiles.map((f) => f.item.matchedRuleId || 'large-file'),
        ],
        itemCount: deletedFiles,
        estimatedFreedBytes: estimatedBytes,
        actualFreedBytes,
        skippedCount: skipped.length,
        skippedSample: skipped.slice(0, 10),
      })

      this.broadcast('plugin:disk-cleaner:task-progress', {
        taskType: 'clean',
        taskId,
        stage: 'done',
        message: '清理完成',
        percent: 100,
        done: true,
      } satisfies DiskTaskProgressEvent)

      return {
        requestedCount: selectedRules.length + selectedLargeFiles.length,
        deletedFiles,
        estimatedFreedBytes: estimatedBytes,
        actualFreedBytes,
        usedRecycleBin,
        discrepancyNote,
        skipped: skipped.slice(0, 100),
        errors,
        deletedLargeFileIndices,
        updatedRules,
      }
    })
  }

  async cleanElevated(
    win: BrowserWindow | null,
    request: { actionIds: DiskCleanElevatedActionId[] },
  ): Promise<DiskCleanExecutionResult> {
    await this.ensureRecovered()
    const actionIds = validateElevatedActionIds(request.actionIds)

    const lines = actionIds.map((id, i) => {
      const meta = ELEVATED_ACTION_META[id]
      return `${i + 1}. ${meta.name}${meta.warning ? `（注意：${meta.warning}）` : ''}`
    })

    const confirmed = await this.confirmNativeDialog(win, {
      title: '确认管理员提权清理',
      message: `即将请求一次 Windows 管理员权限（UAC），执行以下 ${actionIds.length} 项系统级清理：`,
      detail: lines.join('\n'),
      confirmLabel: '请求管理员权限并清理',
    })
    if (!confirmed) {
      return {
        canceled: true,
        requestedCount: actionIds.length,
        deletedFiles: 0,
        estimatedFreedBytes: 0,
        actualFreedBytes: 0,
        usedRecycleBin: false,
        skipped: [],
        errors: [],
      }
    }

    return this.withWriteLock([], async () => {
      const taskId = `elev-${randomUUID().slice(0, 6)}`
      this.broadcast('plugin:disk-cleaner:task-progress', {
        taskType: 'elevated',
        taskId,
        stage: 'elevating',
        message: '等待 UAC 授权并执行系统级清理…',
        percent: 30,
      } satisfies DiskTaskProgressEvent)

      const freeBefore = await getDriveFreeBytes(this.systemDrive)
      const batch = await runElevatedActions(actionIds, this.dataDir)
      const freeAfter = await getDriveFreeBytes(this.systemDrive)
      const actualFreedBytes = Math.max(0, freeAfter - freeBefore)

      if (batch.canceled) {
        this.broadcast('plugin:disk-cleaner:task-progress', {
          taskType: 'elevated',
          taskId,
          stage: 'canceled',
          message: '用户取消了管理员授权',
          done: true,
        } satisfies DiskTaskProgressEvent)
        return {
          canceled: true,
          requestedCount: actionIds.length,
          deletedFiles: 0,
          estimatedFreedBytes: 0,
          actualFreedBytes: 0,
          usedRecycleBin: false,
          skipped: [],
          errors: [],
        }
      }

      const deletedFiles = batch.items.reduce((s, it) => s + it.deleted, 0)
      const skipped: DiskCleanSkippedItem[] = batch.items.flatMap((it) =>
        it.skipped.map((s) => ({ displayPath: s.path, reason: s.reason })),
      )
      const errors: string[] = []
      if (batch.error) errors.push(batch.error)
      for (const it of batch.items) {
        if (!it.ok && it.error) errors.push(`${ELEVATED_ACTION_META[it.actionId].name}: ${it.error}`)
      }

      const allFailed =
        Boolean(batch.error) || (batch.items.length > 0 && batch.items.every((it) => !it.ok))
      const someFailed = !allFailed && batch.items.some((it) => !it.ok)
      const failureDetail =
        batch.error || batch.items.find((it) => !it.ok && it.error)?.error || '全部清理动作执行失败'

      await this.appendHistory({
        id: `hist-${randomUUID().slice(0, 8)}`,
        timestamp: Date.now(),
        kind: 'elevated',
        summary: allFailed
          ? `管理员提权清理失败（${actionIds.length} 项）：${failureDetail}`
          : someFailed
            ? `管理员提权清理部分失败（${actionIds.length} 项）`
            : `管理员提权清理 ${actionIds.length} 项系统缓存`,
        ruleOrActionIds: actionIds,
        itemCount: deletedFiles,
        estimatedFreedBytes: actualFreedBytes,
        actualFreedBytes,
        skippedCount: skipped.length,
        skippedSample: skipped.slice(0, 10),
      })

      this.broadcast('plugin:disk-cleaner:task-progress', {
        taskType: 'elevated',
        taskId,
        stage: allFailed ? 'failed' : 'done',
        message: allFailed
          ? `系统级清理失败：${failureDetail}`
          : someFailed
            ? '系统级清理部分完成'
            : '系统级清理完成',
        percent: allFailed ? undefined : 100,
        done: true,
        error: allFailed ? failureDetail : undefined,
      } satisfies DiskTaskProgressEvent)

      const updatedRules: Array<{ id: string; sizeBytes: number; fileCount: number }> = []
      const latestSession = this.sessions.getLatest()
      for (const actId of actionIds) {
        const rule = CLEAN_RULES.find((r) => r.clean.kind === 'elevated' && r.clean.action === actId)
        if (!rule) continue
        const paths =
          latestSession?.ruleHitMap.get(rule.id)?.matchedPaths ??
          (rule.paths.length > 0 ? await expandEnvAndWildcards(rule.paths) : [])
        let remBytes = 0
        let remFiles = 0
        for (const p of paths) {
          const m = await measurePathSize(p)
          remBytes += m.sizeBytes
          remFiles += m.fileCount
        }
        updatedRules.push({ id: rule.id, sizeBytes: remBytes, fileCount: remFiles })
        const hit = latestSession?.ruleHitMap.get(rule.id)
        if (hit) {
          hit.sizeBytes = remBytes
          hit.fileCount = remFiles
        }
      }

      return {
        requestedCount: actionIds.length,
        deletedFiles,
        estimatedFreedBytes: actualFreedBytes,
        actualFreedBytes,
        usedRecycleBin: false,
        skipped: skipped.slice(0, 100),
        errors,
        updatedRules,
      }
    })
  }

  async listMigrationCandidates(): Promise<{
    candidates: DiskMigrationCandidate[]
    eligibleDrives: DiskDriveInfo[]
  }> {
    const [drives, runningProcs] = await Promise.all([
      queryDrivesWindows(this.systemDrive),
      listRunningProcesses(),
    ])
    const eligibleDrives = drives
      .filter((d) => d.eligibleForMigration)
      .sort((a, b) => b.freeBytes - a.freeBytes)

    const candidates: DiskMigrationCandidate[] = []
    for (const tpl of MIGRATION_TEMPLATES) {
      const expanded = await expandEnvAndWildcards([tpl.sourcePattern])
      // 若源目录已变成目录联接，expandEnvAndWildcards 会跳过它；单独展开原始路径检查是否已迁移
      let rawPath = expanded[0]
      let alreadyLinked = false
      if (!rawPath) {
        const direct = tpl.sourcePattern.replace(/%([^%]+)%/g, (_m, k: string) => process.env[k] || '')
        if (direct && !direct.includes('%')) {
          try {
            const st = await lstat(direct)
            rawPath = direct
            alreadyLinked = st.isSymbolicLink()
          } catch {
            continue
          }
        } else {
          continue
        }
      }

      // 仅展示位于系统盘上的目录（已搬离到其他盘的无需再建议）
      if (!rawPath.toUpperCase().startsWith(this.systemDrive)) continue

      const measured = alreadyLinked ? { sizeBytes: 0, fileCount: 0 } : await measurePathSize(rawPath)
      const lockedByRunning = (tpl.lockedBy ?? []).filter((p) => runningProcs.has(p.toLowerCase()))

      candidates.push({
        id: tpl.id,
        name: tpl.name,
        kind: tpl.kind,
        sourceDisplayPath: rawPath,
        sizeBytes: measured.sizeBytes,
        fileCount: measured.fileCount,
        alreadyLinked,
        lockedByRunning,
        reason: tpl.reason,
        officialConfigHint: tpl.officialConfigHint,
        guideSteps: tpl.guideSteps,
        guideCommand: tpl.guideCommand,
      })
    }

    candidates.sort((a, b) => b.sizeBytes - a.sizeBytes)
    return { candidates, eligibleDrives }
  }

  async runMigration(
    win: BrowserWindow | null,
    request: { candidateId: string; targetDrive: string },
  ): Promise<{ canceled?: boolean; record?: DiskMigrationRecord; error?: string }> {
    await this.ensureRecovered()
    const tpl = MIGRATION_TEMPLATES.find((t) => t.id === request.candidateId)
    if (!tpl || tpl.kind !== 'junction') {
      throw new Error('该项不支持自动目录联接迁移，请按指引使用软件或系统原生方式迁移')
    }

    const expanded = await expandEnvAndWildcards([tpl.sourcePattern])
    if (expanded.length === 0) {
      throw new Error('未检测到源目录，或源目录已经是目录联接')
    }
    const sourcePath = normalizeWinPath(expanded[0])

    const drives = await queryDrivesWindows(this.systemDrive)
    const targetDriveRaw = typeof request.targetDrive === 'string' ? request.targetDrive.trim().toUpperCase() : ''
    const targetDrive = drives.find((d) => d.letter.toUpperCase() === targetDriveRaw)
    if (!targetDrive) {
      throw new Error(`未找到目标磁盘 ${String(request.targetDrive)}`)
    }

    const targetPath = normalizeWinPath(path.win32.join(`${targetDrive.letter}\\`, tpl.targetSubdir))
    const measured = await measurePathSize(sourcePath)

    const confirmed = await this.confirmNativeDialog(win, {
      title: '确认目录联接迁移',
      message: `确认将「${tpl.name}」（约 ${formatBytesHuman(measured.sizeBytes)}）迁移到 ${targetPath} 吗？`,
      detail:
        '迁移流程：复制到目标盘 → 校验文件与抽样哈希 → 原目录改名保留备份 → 在原路径建立 NTFS 目录联接。\n\n注意：迁移完成后 C 盘备份会暂时保留，需你在确认软件正常后点击「删除 C 盘备份」才会真正腾出空间，期间可随时一键回滚。',
      confirmLabel: '开始迁移',
    })
    if (!confirmed) return { canceled: true }

    return this.withWriteLock([sourcePath, targetPath], async () => {
      const taskId = `mig-${randomUUID().slice(0, 6)}`
      const runningProcesses = await listRunningProcesses()
      try {
        const record = await this.migrator.migrate({
          candidateId: tpl.id,
          name: tpl.name,
          sourcePath,
          targetPath,
          targetDrive,
          lockedBy: tpl.lockedBy,
          runningProcesses,
          onStage: (stage, message, percent) => {
            this.broadcast('plugin:disk-cleaner:task-progress', {
              taskType: 'migrate',
              taskId,
              stage,
              message,
              percent,
              done: stage === 'pending-cleanup',
            } satisfies DiskTaskProgressEvent)
          },
        })
        await this.appendHistory({
          id: `hist-${randomUUID().slice(0, 8)}`,
          timestamp: Date.now(),
          kind: 'migrate',
          summary: `迁移「${tpl.name}」至 ${targetPath}（C 盘备份待确认删除）`,
          ruleOrActionIds: [tpl.id],
          itemCount: record.fileCount,
          estimatedFreedBytes: record.sizeBytes,
          actualFreedBytes: 0,
          skippedCount: 0,
        })
        return { record }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        this.broadcast('plugin:disk-cleaner:task-progress', {
          taskType: 'migrate',
          taskId,
          stage: 'failed',
          message: msg,
          done: true,
          error: msg,
        } satisfies DiskTaskProgressEvent)
        return { error: msg }
      }
    })
  }

  async rollbackMigration(
    win: BrowserWindow | null,
    request: { migrationId: string },
  ): Promise<{ canceled?: boolean; record?: DiskMigrationRecord; error?: string }> {
    await this.ensureRecovered()
    const records = await this.migrator.listRecords()
    const target = records.find((r) => r.id === request.migrationId)
    if (!target) throw new Error('未找到对应的迁移记录')

    const confirmed = await this.confirmNativeDialog(win, {
      title: '确认回滚迁移',
      message: `确定将「${target.name}」回滚到迁移前的 C 盘目录吗？`,
      detail: `将移除目录联接并恢复原始目录（目标盘 ${target.targetPath} 上的文件不会被删除）。`,
      confirmLabel: '确认回滚',
    })
    if (!confirmed) return { canceled: true }

    return this.withWriteLock([target.sourcePath, target.targetPath], async () => {
      try {
        const record = await this.migrator.rollback(request.migrationId)
        await this.appendHistory({
          id: `hist-${randomUUID().slice(0, 8)}`,
          timestamp: Date.now(),
          kind: 'rollback',
          summary: `回滚迁移「${record.name}」`,
          ruleOrActionIds: [record.candidateId],
          itemCount: record.fileCount,
          estimatedFreedBytes: 0,
          actualFreedBytes: 0,
          skippedCount: 0,
        })
        return { record }
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) }
      }
    })
  }

  async cleanupMigrationBackup(
    win: BrowserWindow | null,
    request: { migrationId: string },
  ): Promise<{ canceled?: boolean; record?: DiskMigrationRecord; actualFreedBytes?: number; error?: string }> {
    await this.ensureRecovered()
    const records = await this.migrator.listRecords()
    const target = records.find((r) => r.id === request.migrationId)
    if (!target) throw new Error('未找到对应的迁移记录')

    const confirmed = await this.confirmNativeDialog(win, {
      title: '确认删除 C 盘迁移备份',
      message: `确认「${target.name}」运行正常，并永久删除 C 盘旧备份（约 ${formatBytesHuman(target.sizeBytes)}）吗？`,
      detail: `备份路径：${target.backupPath ?? '无'}\n删除后 C 盘空间将立刻释放，后续如需回滚仍可从目标盘复制还原。`,
      confirmLabel: '删除 C 盘备份',
    })
    if (!confirmed) return { canceled: true }

    return this.withWriteLock([target.backupPath ?? target.sourcePath], async () => {
      const freeBefore = await getDriveFreeBytes(this.systemDrive)
      try {
        const record = await this.migrator.cleanupBackup(request.migrationId)
        const freeAfter = await getDriveFreeBytes(this.systemDrive)
        const actualFreedBytes = Math.max(0, freeAfter - freeBefore)
        await this.appendHistory({
          id: `hist-${randomUUID().slice(0, 8)}`,
          timestamp: Date.now(),
          kind: 'cleanup-backup',
          summary: `删除「${record.name}」的 C 盘旧备份`,
          ruleOrActionIds: [record.candidateId],
          itemCount: record.fileCount,
          estimatedFreedBytes: record.sizeBytes,
          actualFreedBytes,
          skippedCount: 0,
        })
        return { record, actualFreedBytes }
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err) }
      }
    })
  }

  async openInExplorer(request: {
    scanId?: string
    index?: number
    ruleId?: string
    migrationId?: string
    candidateId?: string
  }): Promise<boolean> {
    let targetPath: string | null = null

    if (request.scanId && typeof request.index === 'number') {
      const session = this.sessions.get(request.scanId)
      targetPath = session.largeFileRecords[request.index]?.path ?? null
    } else if (request.ruleId) {
      const latest = this.sessions.getLatest()
      const hit = latest?.ruleHitMap.get(request.ruleId)
      targetPath = hit?.matchedPaths[0] ?? null
      if (!targetPath) {
        const rule = CLEAN_RULES.find((r) => r.id === request.ruleId)
        if (rule?.paths.length) {
          const expanded = await expandEnvAndWildcards(rule.paths)
          targetPath = expanded[0] ?? null
        }
      }
    } else if (request.candidateId) {
      const tpl = MIGRATION_TEMPLATES.find((t) => t.id === request.candidateId)
      if (tpl) {
        const expanded = await expandEnvAndWildcards([tpl.sourcePattern])
        targetPath = expanded[0] ?? null
      }
    } else if (request.migrationId) {
      const records = await this.migrator.listRecords()
      const rec = records.find((r) => r.id === request.migrationId)
      targetPath = rec?.targetPath ?? rec?.sourcePath ?? null
    }

    if (!targetPath) return false
    shell.showItemInFolder(targetPath)
    return true
  }

  async openSystemSetting(request: { target: DiskCleanSystemSettingTarget }): Promise<boolean> {
    if (!ALLOWED_SYSTEM_SETTINGS.has(request.target)) {
      throw new Error('不允许打开未登记的系统设置页')
    }
    await shell.openExternal(request.target)
    return true
  }
}
