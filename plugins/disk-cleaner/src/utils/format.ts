import type { DiskCleanCategory, DiskCleanRisk, DiskMigrationStatus } from '@doujiao/plugin-sdk'

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let v = bytes
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i += 1
  }
  return `${v.toFixed(i === 0 ? 0 : v >= 100 ? 0 : 1)} ${units[i]}`
}

export function formatDateTime(ms: number): string {
  if (!ms) return '-'
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function formatAgeDays(mtimeMs: number): string {
  const days = Math.max(0, Math.floor((Date.now() - mtimeMs) / (24 * 60 * 60 * 1000)))
  if (days === 0) return '今天'
  if (days < 30) return `${days} 天前`
  if (days < 365) return `${Math.floor(days / 30)} 个月前`
  return `${(days / 365).toFixed(1)} 年前`
}

export const RISK_LABEL: Record<DiskCleanRisk, string> = {
  safe: '安全清理',
  caution: '谨慎确认',
  migrate: '建议迁移',
  protected: '系统保护',
}

export const CATEGORY_LABEL: Record<DiskCleanCategory, string> = {
  system: '系统缓存',
  browser: '浏览器缓存',
  im: '聊天办公',
  dev: '开发工具',
  app: '应用数据',
}

export const MIGRATION_STATUS_LABEL: Record<DiskMigrationStatus, string> = {
  planned: '预检中',
  copying: '复制中',
  copied: '校验中',
  renamed: '切换中',
  linked: '联接验证中',
  'pending-cleanup': '已生效（待删 C 盘备份）',
  done: '已完成',
  'rolled-back': '已回滚',
  failed: '失败',
}
