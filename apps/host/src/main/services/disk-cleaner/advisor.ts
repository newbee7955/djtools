import path from 'node:path'
import type {
  DiskCleanAction,
  DiskCleanRisk,
  DiskCleanSystemSettingTarget,
} from '@doujiao/plugin-sdk'
import { isProtectedPath, normalizeWinPath } from './path-guard.ts'

export interface LargeFileCandidate {
  path: string
  sizeBytes: number
  mtimeMs: number
  hasSiblingExtractedDir?: boolean
  matchedRule?: {
    id: string
    risk: DiskCleanRisk
    reason: string
    openSettingTarget?: DiskCleanSystemSettingTarget
  }
}

export interface AdvisorContext {
  nowMs: number
  downloadsDir?: string
  appDataDir?: string
  userDataDir?: string
  systemDrive?: string
  userProfileDir?: string
}

export interface LargeFileAdvice {
  risk: DiskCleanRisk
  reason: string
  actions: DiskCleanAction[]
  matchedRuleId?: string
  openSettingTarget?: DiskCleanSystemSettingTarget
}

const DAY_MS = 24 * 60 * 60 * 1000

const INSTALLER_EXTS = new Set(['.exe', '.msi', '.iso', '.img'])
const ARCHIVE_EXTS = new Set(['.zip', '.rar', '.7z', '.tar', '.gz', '.tgz', '.xz', '.bz2'])
const TEMP_LOG_EXTS = new Set(['.log', '.dmp', '.etl', '.tmp'])
// .bak/.old 可能是用户手工备份（数据库/文档），只在缓存/系统类位置才给出删除建议
const BACKUP_EXTS = new Set(['.bak', '.old'])
const PERSONAL_MEDIA_DOC_EXTS = new Set([
  // 视频
  '.mp4', '.mkv', '.mov', '.avi', '.wmv', '.flv', '.webm', '.m4v', '.ts', '.mts',
  // 图片/照片
  '.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.heic', '.heif', '.tif', '.tiff', '.raw', '.cr2', '.nef', '.arw', '.dng', '.psd',
  // 文档
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.txt', '.md', '.csv', '.epub', '.pages', '.numbers', '.key',
  // 音乐/音频
  '.mp3', '.flac', '.wav', '.aac', '.m4a', '.ogg', '.wma', '.ape',
])
const VIRTUAL_DISK_EXTS = new Set(['.vhdx', '.vmdk', '.qcow2'])

function isInsideDir(fileLower: string, dirPath?: string): boolean {
  if (!dirPath) return false
  try {
    const norm = normalizeWinPath(dirPath).toLowerCase()
    return fileLower === norm || fileLower.startsWith(norm + '\\')
  } catch {
    return false
  }
}

/**
 * 大文件风险与处理建议评估（严格按设计文档第 4 节优先级，命中第一条即停）。
 * 约束：
 * - 启发式判断永不输出 'safe'
 * - 个人资料永不输出删除动作 ('trash' / 'permanent')
 */
export function adviseLargeFile(entry: LargeFileCandidate, ctx: AdvisorContext): LargeFileAdvice {
  let normalized: string
  try {
    normalized = normalizeWinPath(entry.path)
  } catch {
    return {
      risk: 'protected',
      reason: '路径格式异常或属于受保护位置，禁止操作。',
      actions: ['open'],
    }
  }

  const lower = normalized.toLowerCase()
  const sysDrive = (ctx.systemDrive || process.env.SystemDrive || 'C:').slice(0, 2).toLowerCase()

  // 1. 命中系统保护名单
  if (isProtectedPath(normalized, { userDataDir: ctx.userDataDir, systemDrive: ctx.systemDrive, userProfileDir: ctx.userProfileDir })) {
    if (
      lower.startsWith(`${sysDrive}\\program files\\`) ||
      lower.startsWith(`${sysDrive}\\program files (x86)\\`)
    ) {
      return {
        risk: 'protected',
        reason: '已安装程序目录，禁止直接删除文件，请前往系统「应用和功能」卸载不需要的软件。',
        actions: ['open'],
        openSettingTarget: 'ms-settings:appsfeatures',
      }
    }
    return {
      risk: 'protected',
      reason: '属于 Windows 系统或核心受保护路径，仅展示空间占用，禁止删除。',
      actions: ['open'],
    }
  }

  // 2. 命中内置规则
  if (entry.matchedRule) {
    const r = entry.matchedRule
    const actions: DiskCleanAction[] =
      r.risk === 'protected'
        ? ['open']
        : r.risk === 'migrate'
          ? ['migrate', 'open']
          : ['trash', 'permanent', 'open']
    return {
      risk: r.risk,
      reason: r.reason,
      actions,
      matchedRuleId: r.id,
      openSettingTarget: r.openSettingTarget,
    }
  }

  // 3. 按类型启发式判断（最多给到 caution，绝不给 safe）
  const ext = path.win32.extname(lower)

  // 3.1 下载目录内超过 30 天未修改的安装包/镜像
  if (
    INSTALLER_EXTS.has(ext) &&
    isInsideDir(lower, ctx.downloadsDir) &&
    ctx.nowMs - entry.mtimeMs > 30 * DAY_MS
  ) {
    return {
      risk: 'caution',
      reason: '位于「下载」目录且超过 30 天未修改的安装包或镜像，软件安装完成后通常不再需要。',
      actions: ['trash', 'permanent', 'open'],
    }
  }

  // 3.2 压缩包旁边有同名已解压目录
  if (ARCHIVE_EXTS.has(ext) && entry.hasSiblingExtractedDir) {
    return {
      risk: 'caution',
      reason: '该压缩包同目录下存在同名文件夹，看起来已经解压过，确认后可移入回收站。',
      actions: ['trash', 'permanent', 'open'],
    }
  }

  // 3.3 日志 / 转储 / 临时文件
  if (TEMP_LOG_EXTS.has(ext)) {
    return {
      risk: 'caution',
      reason: '日志、崩溃转储或临时文件，通常可以清理。',
      actions: ['trash', 'permanent', 'open'],
    }
  }

  // 3.3b 备份文件（.bak/.old）：个人目录里很可能是手工备份，只给定位不给删除建议；
  // 位于应用数据/下载/系统目录时才按缓存处理
  if (BACKUP_EXTS.has(ext)) {
    const inCacheOrSystem =
      isInsideDir(lower, ctx.appDataDir) ||
      isInsideDir(lower, ctx.downloadsDir) ||
      lower.startsWith(`${sysDrive}\\windows\\`) ||
      lower.startsWith(`${sysDrive}\\programdata\\`)
    if (inCacheOrSystem) {
      return {
        risk: 'caution',
        reason: '位于应用数据或系统目录的备份/旧版本文件，通常可以清理。',
        actions: ['trash', 'permanent', 'open'],
      }
    }
    return {
      risk: 'caution',
      reason: '该文件是备份文件且位于个人目录，可能是手动备份，未给出删除建议，请确认用途后自行处理。',
      actions: ['open'],
    }
  }

  // 3.4 个人资料（视频、照片、文档、音乐）—— 绝不建议删除
  if (PERSONAL_MEDIA_DOC_EXTS.has(ext)) {
    return {
      risk: 'migrate',
      reason: '个人资料（视频、照片、文档或音频），建议迁移至其他数据盘保存，不建议删除。',
      actions: ['migrate', 'open'],
    }
  }

  // 3.5 虚拟磁盘文件
  if (VIRTUAL_DISK_EXTS.has(ext)) {
    return {
      risk: 'migrate',
      reason: '虚拟机或 WSL/Docker 虚拟磁盘文件，请按对应软件的官方方式压缩或迁移，勿直接删除。',
      actions: ['migrate', 'open'],
    }
  }

  // 3.6 AppData 下未知厂商目录
  if (isInsideDir(lower, ctx.appDataDir)) {
    const normAppData = normalizeWinPath(ctx.appDataDir!).toLowerCase()
    const rel = normalized.slice(normAppData.length).replace(/^\\+/, '')
    const parts = rel.split('\\').filter(Boolean)
    // AppData\Local\<Vendor>\... -> 取厂商目录名
    const vendor = parts.length >= 2 ? parts[1] : parts[0] || '未知应用'
    return {
      risk: 'caution',
      reason: `位于应用数据目录（${vendor}），未命中内置安全规则，建议前往该软件内清理或核对后再处理。`,
      actions: ['open'],
    }
  }

  // 3.7 其他未知大文件
  return {
    risk: 'caution',
    reason: '未识别用途的大文件，建议先在资源管理器中查看后再决定是否移出或删除。',
    actions: ['open'],
  }
}
