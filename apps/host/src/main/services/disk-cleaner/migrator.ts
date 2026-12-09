import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import {
  lstat,
  mkdir,
  opendir,
  readdir,
  readFile,
  realpath,
  rename,
  rmdir,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import type { DiskDriveInfo, DiskMigrationRecord, DiskMigrationStatus } from '@doujiao/plugin-sdk'
import { isProtectedPathAsync, normalizeWinPath, safeDeletePath } from './path-guard.ts'

export interface MigrationHooks {
  beforeCopy?: () => void | Promise<void>
  beforeVerify?: () => void | Promise<void>
  beforeRename?: () => void | Promise<void>
  beforeLink?: () => void | Promise<void>
}

export interface DiskMigratorOptions {
  minFreeBufferBytes?: number
  userDataDir?: string
  systemDrive?: string
  userProfileDir?: string
  hooks?: MigrationHooks
  copyDirectory?: (src: string, dst: string) => Promise<void>
}

export interface MigrateParams {
  candidateId: string
  name: string
  sourcePath: string
  targetPath: string
  targetDrive: DiskDriveInfo
  lockedBy?: string[]
  runningProcesses: Set<string>
  onStage?: (stage: DiskMigrationStatus, message: string, percent?: number) => void
}

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000
const TWO_GIB = 2 * 1024 * 1024 * 1024

interface DirInventory {
  files: Array<{ rel: string; size: number }>
  totalBytes: number
}

async function inventoryDirectory(root: string): Promise<DirInventory> {
  const files: Array<{ rel: string; size: number }> = []
  let totalBytes = 0

  async function walk(cur: string, relBase: string): Promise<void> {
    const handle = await opendir(cur)
    for await (const entry of handle) {
      const full = path.win32.join(cur, entry.name)
      const rel = relBase ? `${relBase}\\${entry.name}` : entry.name
      const st = await lstat(full)
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) {
        await walk(full, rel)
      } else if (st.isFile()) {
        files.push({ rel: rel.toLowerCase(), size: st.size })
        totalBytes += st.size
      }
    }
  }

  await walk(root, '')
  files.sort((a, b) => a.rel.localeCompare(b.rel))
  return { files, totalBytes }
}

function hashFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

async function verifyCopyIntegrity(sourceDir: string, targetDir: string): Promise<DirInventory> {
  const srcInv = await inventoryDirectory(sourceDir)
  const dstInv = await inventoryDirectory(targetDir)

  if (srcInv.files.length !== dstInv.files.length) {
    throw new Error(`复制校验失败：文件数量不一致 (${srcInv.files.length} vs ${dstInv.files.length})`)
  }
  if (srcInv.totalBytes !== dstInv.totalBytes) {
    throw new Error(`复制校验失败：总字节数不一致 (${srcInv.totalBytes} vs ${dstInv.totalBytes})`)
  }

  for (let i = 0; i < srcInv.files.length; i++) {
    if (srcInv.files[i].rel !== dstInv.files[i].rel || srcInv.files[i].size !== dstInv.files[i].size) {
      throw new Error(`复制校验失败：文件清单不匹配 (${srcInv.files[i].rel})`)
    }
  }

  // 均匀抽查最多 20 个文件的 SHA-256
  const sampleCount = Math.min(20, srcInv.files.length)
  if (sampleCount > 0) {
    const step = Math.max(1, Math.floor(srcInv.files.length / sampleCount))
    let checked = 0
    for (let i = 0; i < srcInv.files.length && checked < sampleCount; i += step) {
      const rel = srcInv.files[i].rel
      const [h1, h2] = await Promise.all([
        hashFileSha256(path.win32.join(sourceDir, rel)),
        hashFileSha256(path.win32.join(targetDir, rel)),
      ])
      if (h1 !== h2) {
        throw new Error(`复制校验失败：文件哈希不一致 (${rel})`)
      }
      checked += 1
    }
  }

  return srcInv
}

/**
 * 使用 Windows 原生 robocopy 复制目录（参数数组直启、不经 shell、/XJ 跳过联接、退出码 < 8 为成功）。
 */
export function robocopyDirectory(src: string, dst: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const args = [src, dst, '/E', '/COPY:DAT', '/DCOPY:DAT', '/XJ', '/R:1', '/W:1', '/NP', '/NFL', '/NDL', '/NJH', '/NJS']
    const child = spawn('robocopy.exe', args, {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stderr = ''
    child.stderr.on('data', (c) => {
      stderr += String(c)
    })
    child.on('error', (err) => reject(new Error(`无法启动 robocopy: ${err.message}`)))
    child.on('close', (code) => {
      if (typeof code === 'number' && code >= 0 && code < 8) {
        resolve()
      } else {
        reject(new Error(`robocopy 复制失败 (退出码 ${code}): ${stderr.trim().slice(0, 200)}`))
      }
    })
  })
}

async function removeJunctionOnly(linkPath: string): Promise<void> {
  const st = await lstat(linkPath)
  if (!st.isSymbolicLink()) {
    throw new Error(`安全中止：${linkPath} 不是目录联接，拒绝删除`)
  }
  try {
    await rmdir(linkPath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') return
    await unlink(linkPath)
  }
}

/**
 * 仅当路径是符号链接/目录联接时才删除，若是普通目录/文件则不触碰并明确报告。
 */
async function removeJunctionOnlyIfLink(linkPath: string): Promise<'removed' | 'not-link' | 'missing'> {
  let st
  try {
    st = await lstat(linkPath)
  } catch {
    return 'missing'
  }
  if (!st.isSymbolicLink()) return 'not-link'
  await removeJunctionOnly(linkPath)
  return 'removed'
}

async function probeJunctionReadWrite(linkPath: string, expectedTargetPath: string): Promise<void> {
  const st = await lstat(linkPath)
  if (!st.isSymbolicLink()) throw new Error('联接校验失败：源路径不是目录联接')

  const realLink = normalizeWinPath(await realpath(linkPath)).toLowerCase()
  const realTarget = normalizeWinPath(await realpath(expectedTargetPath)).toLowerCase()
  if (realLink !== realTarget) {
    throw new Error('联接校验失败：联接指向与目标目录不一致')
  }

  const probeName = `.dj-junction-probe-${randomUUID().slice(0, 8)}`
  const probeViaLink = path.win32.join(linkPath, probeName)
  const token = `ok-${Date.now()}`
  await writeFile(probeViaLink, token, 'utf8')
  try {
    const readBack = await readFile(path.win32.join(expectedTargetPath, probeName), 'utf8')
    if (readBack !== token) throw new Error('联接校验失败：读写探测内容不匹配')
  } finally {
    await unlink(probeViaLink).catch(() => {})
  }
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await lstat(p)
    return true
  } catch {
    return false
  }
}

export class DiskMigrator {
  private readonly ledgerPath: string
  private readonly dataDir: string
  private readonly minFreeBufferBytes: number
  private readonly userDataDir?: string
  private readonly systemDrive?: string
  private readonly userProfileDir?: string
  private readonly hooks: MigrationHooks
  private readonly copyDirectory: (src: string, dst: string) => Promise<void>

  constructor(dataDir: string, options: DiskMigratorOptions = {}) {
    this.dataDir = dataDir
    this.ledgerPath = path.win32.join(dataDir, 'migrations.json')
    this.minFreeBufferBytes = options.minFreeBufferBytes ?? TWO_GIB
    this.userDataDir = options.userDataDir
    this.systemDrive = options.systemDrive
    this.userProfileDir = options.userProfileDir?.trim() ? options.userProfileDir : undefined
    this.hooks = options.hooks ?? {}
    this.copyDirectory = options.copyDirectory ?? robocopyDirectory
  }

  async listRecords(): Promise<DiskMigrationRecord[]> {
    try {
      const raw = await readFile(this.ledgerPath, 'utf8')
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? (parsed as DiskMigrationRecord[]) : []
    } catch {
      return []
    }
  }

  private async saveRecords(records: DiskMigrationRecord[]): Promise<void> {
    await mkdir(this.dataDir, { recursive: true })
    const tmp = `${this.ledgerPath}.tmp-${randomUUID().slice(0, 8)}`
    await writeFile(tmp, JSON.stringify(records, null, 2), 'utf8')
    await rename(tmp, this.ledgerPath)
  }

  private async upsertRecord(record: DiskMigrationRecord): Promise<void> {
    const records = await this.listRecords()
    const idx = records.findIndex((r) => r.id === record.id)
    record.updatedAt = Date.now()
    if (idx >= 0) records[idx] = record
    else records.unshift(record)
    await this.saveRecords(records)
  }

  private async removeDirectorySafe(dirPath: string): Promise<void> {
    if (!(await pathExists(dirPath))) return
    await safeDeletePath(dirPath, {
      keepRootDir: false,
      userDataDir: this.userDataDir,
      systemDrive: this.systemDrive,
      userProfileDir: this.userProfileDir,
    })
  }

  /**
   * 6 步受控目录联接迁移：预检 → 复制 → 校验 → 改名备份 → 建联接探测 → 待确认。
   */
  async migrate(params: MigrateParams): Promise<DiskMigrationRecord> {
    const src = normalizeWinPath(params.sourcePath)
    const dst = normalizeWinPath(params.targetPath)

    // 第 0 步：预检
    params.onStage?.('planned', '正在执行迁移预检…', 5)
    if (await isProtectedPathAsync(src, { userDataDir: this.userDataDir, systemDrive: this.systemDrive, userProfileDir: this.userProfileDir })) {
      throw new Error('源路径命中系统保护名单，禁止迁移')
    }
    if (await isProtectedPathAsync(dst, { userDataDir: this.userDataDir, systemDrive: this.systemDrive, userProfileDir: this.userProfileDir })) {
      throw new Error('目标路径命中系统保护名单，禁止迁移')
    }

    const drive = params.targetDrive
    if (drive.isSystemDrive || drive.letter.toUpperCase() === (this.systemDrive || 'C:').toUpperCase()) {
      throw new Error('不能迁移到系统盘，请选择其他本地磁盘')
    }
    if (drive.driveType !== 'fixed') {
      throw new Error('仅允许迁移到本地固定磁盘，不支持 U 盘或网络盘')
    }
    const fsUpper = (drive.fileSystem || '').toUpperCase()
    if (fsUpper !== 'NTFS' && fsUpper !== 'REFS') {
      throw new Error(`目标盘文件系统为 ${drive.fileSystem || '未知'}，仅支持 NTFS 或 ReFS`)
    }

    const blockingProcs = (params.lockedBy ?? []).filter((p) => params.runningProcesses.has(p.toLowerCase()))
    if (blockingProcs.length > 0) {
      throw new Error(`迁移前请先关闭相关进程：${blockingProcs.join(' / ')}`)
    }

    let srcStat
    try {
      srcStat = await lstat(src)
    } catch {
      throw new Error('源目录不存在')
    }
    if (srcStat.isSymbolicLink()) {
      throw new Error('源目录已经是符号链接或目录联接，无需重复迁移')
    }
    if (!srcStat.isDirectory()) {
      throw new Error('仅支持对目录执行目录联接迁移')
    }

    if (await pathExists(dst)) {
      const dstStat = await lstat(dst)
      if (!dstStat.isDirectory()) throw new Error('目标路径已存在且不是目录')
      const existing = await readdir(dst)
      if (existing.length > 0) throw new Error('目标目录非空，请清空或更换路径后再试')
    }

    const srcInv = await inventoryDirectory(src)
    const requiredFree = Math.ceil(srcInv.totalBytes * 1.2) + this.minFreeBufferBytes
    if (drive.freeBytes < requiredFree) {
      throw new Error('目标盘剩余空间不足（需至少预留源目录 1.2 倍 + 2 GB 缓冲空间）')
    }

    const now = Date.now()
    const record: DiskMigrationRecord = {
      id: `mig-${now}-${randomUUID().slice(0, 6)}`,
      candidateId: params.candidateId,
      name: params.name,
      sourcePath: src,
      targetPath: dst,
      status: 'planned',
      sizeBytes: srcInv.totalBytes,
      fileCount: srcInv.files.length,
      createdAt: now,
      updatedAt: now,
    }
    await this.upsertRecord(record)

    // 第 1 步：复制中
    try {
      record.status = 'copying'
      await this.upsertRecord(record)
      params.onStage?.('copying', '正在复制目录到目标盘…', 25)
      await this.hooks.beforeCopy?.()
      await mkdir(dst, { recursive: true })
      await this.copyDirectory(src, dst)
    } catch (err) {
      await this.removeDirectorySafe(dst).catch(() => {})
      record.status = 'failed'
      record.error = err instanceof Error ? err.message : String(err)
      await this.upsertRecord(record)
      throw err
    }

    // 第 2 步：已复制 → 校验完整性
    try {
      record.status = 'copied'
      await this.upsertRecord(record)
      params.onStage?.('copied', '正在校验文件数、字节数与抽样哈希…', 60)
      await this.hooks.beforeVerify?.()
      await verifyCopyIntegrity(src, dst)
    } catch (err) {
      await this.removeDirectorySafe(dst).catch(() => {})
      record.status = 'failed'
      record.error = err instanceof Error ? err.message : String(err)
      await this.upsertRecord(record)
      throw err
    }

    // 第 3 步：原目录改名备份（兼作文件占用检测）
    const backupPath = `${src}.djbak-${now}`
    try {
      record.backupPath = backupPath
      record.status = 'renamed'
      await this.upsertRecord(record)
      params.onStage?.('renamed', '正在检测目录占用并重命名原目录为备份…', 78)
      await this.hooks.beforeRename?.()
      await rename(src, backupPath)
    } catch (err) {
      await this.removeDirectorySafe(dst).catch(() => {})
      record.status = 'failed'
      record.error = `原目录重命名失败（可能有程序正在占用文件）：${err instanceof Error ? err.message : String(err)}`
      await this.upsertRecord(record)
      throw new Error(record.error)
    }

    // 第 4 步：创建目录联接并读写探测
    try {
      record.status = 'linked'
      await this.upsertRecord(record)
      params.onStage?.('linked', '正在创建 NTFS 目录联接并验证读写…', 90)
      await this.hooks.beforeLink?.()
      await symlink(dst, src, 'junction')
      await probeJunctionReadWrite(src, dst)
    } catch (err) {
      // 紧急回滚：只删联接本身 → 恢复原名 → 清理副本
      if (await pathExists(src)) {
        await removeJunctionOnly(src).catch(() => {})
      }
      let restoreNote = ''
      if ((await pathExists(backupPath)) && !(await pathExists(src))) {
        try {
          await rename(backupPath, src)
        } catch {
          restoreNote = `；且原目录恢复失败，数据仍保留在备份目录 ${backupPath}，请手动改名恢复（目标副本保留在 ${dst}）`
        }
      }
      if (!restoreNote) {
        await this.removeDirectorySafe(dst).catch(() => {})
      }
      record.status = 'failed'
      record.error = (err instanceof Error ? err.message : String(err)) + restoreNote
      await this.upsertRecord(record)
      throw err
    }

    // 第 5 步：进入待确认（C 盘备份保留，等待用户验证后删除）
    record.status = 'pending-cleanup'
    record.remindCleanupAt = Date.now() + SEVEN_DAYS_MS
    await this.upsertRecord(record)
    params.onStage?.('pending-cleanup', '迁移已生效，C 盘备份保留待确认删除', 100)
    return record
  }

  /**
   * 确认无误后删除 C 盘备份目录，真正释放 C 盘空间。
   */
  async cleanupBackup(migrationId: string): Promise<DiskMigrationRecord> {
    const records = await this.listRecords()
    const record = records.find((r) => r.id === migrationId)
    if (!record) throw new Error('未找到对应的迁移记录')
    if (record.status !== 'pending-cleanup') {
      throw new Error(`当前状态 (${record.status}) 不支持清理备份`)
    }

    // 删备份前再次确认联接健康
    await probeJunctionReadWrite(record.sourcePath, record.targetPath)

    if (record.backupPath && (await pathExists(record.backupPath))) {
      const del = await safeDeletePath(record.backupPath, {
        keepRootDir: false,
        userDataDir: this.userDataDir,
        systemDrive: this.systemDrive,
        userProfileDir: this.userProfileDir,
      })
      if (del.skipped.length > 0 || del.errors.length > 0) {
        throw new Error(`备份目录部分文件无法删除：${del.skipped[0]?.reason ?? del.errors[0]}`)
      }
    }

    record.status = 'done'
    record.completedAt = Date.now()
    await this.upsertRecord(record)
    return record
  }

  /**
   * 一键回滚迁移：
   * - 备份还在：只删联接本身（严禁递归删除）→ 备份改回原名（不删目标盘数据）
   * - 备份已删：把目标盘数据复制回 <源>.djrestore → 校验 → 删联接 → 改回原名（不删目标盘数据）
   */
  async rollback(migrationId: string): Promise<DiskMigrationRecord> {
    const records = await this.listRecords()
    const record = records.find((r) => r.id === migrationId)
    if (!record) throw new Error('未找到对应的迁移记录')
    if (record.status !== 'pending-cleanup' && record.status !== 'done' && record.status !== 'linked') {
      throw new Error(`当前状态 (${record.status}) 不可回滚`)
    }

    const backupExists = Boolean(record.backupPath && (await pathExists(record.backupPath)))

    if (backupExists && record.backupPath) {
      const linkState = await removeJunctionOnlyIfLink(record.sourcePath)
      if (linkState === 'not-link') {
        // 源路径被普通目录占用（多为手动恢复残留）：绝不自动删除，明确告知处理方式，记录保持可重试
        throw new Error(
          `源路径当前是普通目录而非目录联接（可能是手动恢复导致的），备份仍完整保留在 ${record.backupPath}。请先将该普通目录改名移开，再重新回滚；系统不会自动删除该目录。`,
        )
      }
      await rename(record.backupPath, record.sourcePath)
    } else {
      // 备份已删：从目标盘还原到临时目录，校验通过后再切换
      const restoreTmp = `${record.sourcePath}.djrestore-${Date.now()}`
      try {
        await mkdir(restoreTmp, { recursive: true })
        await this.copyDirectory(record.targetPath, restoreTmp)
        await verifyCopyIntegrity(record.targetPath, restoreTmp)
        const linkState = await removeJunctionOnlyIfLink(record.sourcePath)
        if (linkState === 'not-link') {
          throw new Error(
            `源路径当前是普通目录而非目录联接（可能是手动恢复导致的），已中止回滚。目标盘副本仍完整保留在 ${record.targetPath}，请先将该普通目录改名移开，再重新回滚；系统不会自动删除该目录。`,
          )
        }
        await rename(restoreTmp, record.sourcePath)
      } catch (err) {
        await this.removeDirectorySafe(restoreTmp).catch(() => {})
        throw err
      }
    }

    record.status = 'rolled-back'
    await this.upsertRecord(record)
    return record
  }

  /**
   * 宿主启动时自动恢复未完成迁移（第 5.4 节）。
   */
  async recoverIncompleteMigrations(): Promise<string[]> {
    const records = await this.listRecords()
    const notices: string[] = []
    let changed = false

    for (const record of records) {
      if (record.status === 'planned' || record.status === 'copying' || record.status === 'copied') {
        await this.removeDirectorySafe(record.targetPath).catch(() => {})
        record.status = 'rolled-back'
        record.error = '上次迁移中途中断，已自动清理未完成副本'
        record.updatedAt = Date.now()
        notices.push(`「${record.name}」上次迁移中途中断，已自动回滚并清理副本，原目录未受影响。`)
        changed = true
      } else if (record.status === 'renamed') {
        const srcExists = await pathExists(record.sourcePath)
        const bakExists = Boolean(record.backupPath && (await pathExists(record.backupPath)))
        let restored = srcExists
        let restoreError = ''
        if (!srcExists && bakExists && record.backupPath) {
          try {
            await rename(record.backupPath, record.sourcePath)
            restored = true
          } catch (err) {
            restoreError = err instanceof Error ? err.message : String(err)
          }
        } else if (!srcExists && !bakExists) {
          restoreError = '源目录与备份目录均不存在'
        }
        if (restored) {
          await this.removeDirectorySafe(record.targetPath).catch(() => {})
          record.status = 'rolled-back'
          record.error = '上次迁移在切换阶段中断，已自动恢复原目录'
          record.updatedAt = Date.now()
          notices.push(`「${record.name}」上次迁移在切换阶段中断，已自动恢复原目录并清理副本。`)
        } else {
          // 恢复失败：不删除目标副本、不误报成功，记录置为 failed 并给出备份位置供手动恢复
          record.status = 'failed'
          record.error = `自动恢复原目录失败（${restoreError}），源数据仍保留在备份目录：${record.backupPath ?? '未知'}，目标副本已保留，请勿删除备份，可手动改名恢复`
          record.updatedAt = Date.now()
          notices.push(
            `「${record.name}」上次迁移在切换阶段中断且自动恢复失败！源数据仍保留在备份目录 ${record.backupPath ?? ''}，目标副本已保留，请手动处理。`,
          )
        }
        changed = true
      } else if (record.status === 'linked') {
        try {
          await probeJunctionReadWrite(record.sourcePath, record.targetPath)
          record.status = 'pending-cleanup'
          record.remindCleanupAt = Date.now() + SEVEN_DAYS_MS
          record.updatedAt = Date.now()
          notices.push(`「${record.name}」上次迁移已完成联接校验，已转为待确认状态（可删除 C 盘备份或回滚）。`)
          changed = true
        } catch {
          await removeJunctionOnlyIfLink(record.sourcePath).catch(() => {})
          let restored = false
          if (record.backupPath && (await pathExists(record.backupPath)) && !(await pathExists(record.sourcePath))) {
            try {
              await rename(record.backupPath, record.sourcePath)
              restored = true
            } catch {
              restored = false
            }
          } else if (await pathExists(record.sourcePath)) {
            // 源路径已是普通目录（手动恢复残留）且不是联接，视为已恢复原状，不再动目标副本
            const st = await lstat(record.sourcePath).catch(() => null)
            restored = Boolean(st && !st.isSymbolicLink())
          }
          if (restored) {
            await this.removeDirectorySafe(record.targetPath).catch(() => {})
            record.status = 'rolled-back'
            record.error = '上次迁移的目录联接校验异常，已自动回滚'
            record.updatedAt = Date.now()
            notices.push(`「${record.name}」上次迁移联接校验异常，已自动回滚到原始目录。`)
          } else {
            record.status = 'failed'
            record.error = `上次迁移的目录联接校验异常且自动回滚失败，备份仍保留在：${record.backupPath ?? '未知'}，目标副本已保留，请手动处理`
            record.updatedAt = Date.now()
            notices.push(
              `「${record.name}」上次迁移联接校验异常且自动回滚失败！备份仍保留在 ${record.backupPath ?? ''}，请手动处理。`,
            )
          }
          changed = true
        }
      }
    }

    if (changed) {
      await this.saveRecords(records)
    }
    return notices
  }
}
