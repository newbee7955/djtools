import React from 'react'
import type { DiskDriveOverview, DiskScanResult } from '@doujiao/plugin-sdk'
import { formatBytes } from '../utils/format'

interface OverviewTabProps {
  overview: DiskDriveOverview | null
  scanResult: DiskScanResult | null
  scanning: boolean
  showFirstRunGuide: boolean
  onDismissFirstRun: () => void
  onStartScan: () => void
  onGoTab: (tab: 'cache' | 'large' | 'migrate') => void
  onEmptyRecycleBin: (drives: string[]) => void
}

export const OverviewTab: React.FC<OverviewTabProps> = ({
  overview,
  scanResult,
  scanning,
  showFirstRunGuide,
  onDismissFirstRun,
  onStartScan,
  onGoTab,
  onEmptyRecycleBin,
}) => {
  const dist = scanResult?.distribution ?? overview?.distribution
  const distTotal = dist
    ? Math.max(1, dist.systemBytes + dist.appsBytes + dist.cacheBytes + dist.userBytes + dist.otherBytes)
    : 1

  const rbList = overview?.recycleBinByDrive ?? []
  const rbTotal = rbList.reduce((s, r) => s + r.sizeBytes, 0)

  return (
    <div>
      {showFirstRunGuide && (
        <div className="dc-banner dc-banner-info">
          <div>
            <strong>安全说明（首次使用提示）：</strong>
            <div>1. Windows 系统目录、Program Files、微信/QQ 聊天文件、视频/照片/文档等个人资料，本工具<strong>绝不会自动删除</strong>。</div>
            <div>2. 规则认定的无用缓存将永久删除以立即腾出空间；大文件默认<strong>移入回收站</strong>，清空回收站后 C 盘剩余空间才会增加。</div>
            <div>3. 仅在清理 Windows 更新、系统 Temp、休眠文件等系统项时才会触发一次管理员权限弹窗（UAC）。</div>
          </div>
          <button className="dc-btn dc-btn-sm" onClick={onDismissFirstRun}>知道了</button>
        </div>
      )}

      {/* 三项扫描结果汇总 */}
      <div className="dc-grid-3" style={{ marginBottom: 16 }}>
        <div className="dc-metric">
          <div className="dc-metric-label">可安全清理（缓存）</div>
          <div className="dc-metric-value" style={{ color: 'var(--dc-green)' }}>
            {scanResult ? formatBytes(scanResult.summary.safeCleanBytes) : '—'}
          </div>
          <div className="dc-metric-sub">系统 / 浏览器 / 开发工具安全缓存</div>
          {scanResult && (
            <button className="dc-btn dc-btn-sm" style={{ marginTop: 10 }} onClick={() => onGoTab('cache')}>
              去清理 →
            </button>
          )}
        </div>

        <div className="dc-metric">
          <div className="dc-metric-label">建议迁移（非删减压）</div>
          <div className="dc-metric-value" style={{ color: 'var(--dc-sky)' }}>
            {scanResult ? formatBytes(scanResult.summary.migrateBytes) : '—'}
          </div>
          <div className="dc-metric-sub">聊天文件、大模型、开发仓库与用户目录</div>
          <button className="dc-btn dc-btn-sm" style={{ marginTop: 10 }} onClick={() => onGoTab('migrate')}>
            查看迁移建议 →
          </button>
        </div>

        <div className="dc-metric">
          <div className="dc-metric-label">需谨慎确认</div>
          <div className="dc-metric-value" style={{ color: 'var(--dc-amber)' }}>
            {scanResult ? formatBytes(scanResult.summary.cautionBytes) : '—'}
          </div>
          <div className="dc-metric-sub">
            {scanResult
              ? `已扫 ${scanResult.summary.scannedFiles.toLocaleString()} 文件，${scanResult.summary.inaccessibleDirs} 个无权目录已跳过`
              : '点击右上角「一键扫描」开始体检'}
          </div>
          {scanResult && (
            <button className="dc-btn dc-btn-sm" style={{ marginTop: 10 }} onClick={() => onGoTab('large')}>
              查看大文件 →
            </button>
          )}
        </div>
      </div>

      {/* 各盘容量 */}
      <div className="dc-card">
        <div className="dc-toolbar" style={{ marginBottom: 10 }}>
          <h2 style={{ margin: 0 }}>本机磁盘容量</h2>
          {!scanResult && !scanning && (
            <button className="dc-btn dc-btn-primary dc-btn-sm" onClick={onStartScan}>
              立即扫描 C 盘
            </button>
          )}
        </div>
        {!overview ? (
          <div className="dc-empty">正在读取磁盘信息…</div>
        ) : (
          <div className="dc-grid-2">
            {overview.drives.map((d) => {
              const pct = d.totalBytes > 0 ? Math.min(100, (d.usedBytes / d.totalBytes) * 100) : 0
              const color = pct >= 90 ? '#ef4444' : pct >= 75 ? '#f59e0b' : '#0ea5e9'
              return (
                <div key={d.letter} className="dc-row">
                  <div className="dc-row-head" style={{ marginBottom: 8 }}>
                    <div className="dc-row-title">
                      {d.letter} {d.label}
                      {d.isSystemDrive && (
                        <span className="dc-badge dc-badge-caution" style={{ marginLeft: 8 }}>系统盘</span>
                      )}
                      {d.eligibleForMigration && (
                        <span className="dc-badge dc-badge-safe" style={{ marginLeft: 8 }}>可作迁移目标</span>
                      )}
                    </div>
                    <span style={{ fontSize: 12, color: 'var(--dc-text-muted)' }}>
                      {d.fileSystem || '未知'} · 可用 {formatBytes(d.freeBytes)} / {formatBytes(d.totalBytes)}
                    </span>
                  </div>
                  <div className="dc-bar-track">
                    <div className="dc-bar-fill" style={{ width: `${pct.toFixed(1)}%`, background: color }} />
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* C 盘占用分布 */}
      {dist && (
        <div className="dc-card">
          <h2>C 盘空间分布估算</h2>
          <div className="dc-bar-track" style={{ height: 14, marginBottom: 12 }}>
            <div className="dc-bar-fill" style={{ width: `${(dist.systemBytes / distTotal) * 100}%`, background: '#64748b' }} title="系统" />
            <div className="dc-bar-fill" style={{ width: `${(dist.appsBytes / distTotal) * 100}%`, background: '#6366f1' }} title="应用" />
            <div className="dc-bar-fill" style={{ width: `${(dist.cacheBytes / distTotal) * 100}%`, background: '#10b981' }} title="缓存" />
            <div className="dc-bar-fill" style={{ width: `${(dist.userBytes / distTotal) * 100}%`, background: '#0ea5e9' }} title="用户文件" />
            <div className="dc-bar-fill" style={{ width: `${(dist.otherBytes / distTotal) * 100}%`, background: '#334155' }} title="其他" />
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, fontSize: 12, color: 'var(--dc-text-secondary)' }}>
            <span>■ <span style={{ color: 'var(--dc-text-muted)' }}>系统</span> {formatBytes(dist.systemBytes)}</span>
            <span>■ <span style={{ color: 'var(--dc-indigo)' }}>应用</span> {formatBytes(dist.appsBytes)}</span>
            <span>■ <span style={{ color: 'var(--dc-green)' }}>缓存</span> {formatBytes(dist.cacheBytes)}</span>
            <span>■ <span style={{ color: 'var(--dc-sky)' }}>用户文件</span> {formatBytes(dist.userBytes)}</span>
            <span>■ <span style={{ color: 'var(--dc-text-subtle)' }}>其他/隐藏系统卷</span> {formatBytes(dist.otherBytes)}</span>
          </div>
        </div>
      )}

      {/* 回收站占用 */}
      <div className="dc-card">
        <div className="dc-toolbar" style={{ marginBottom: 8 }}>
          <h2 style={{ margin: 0 }}>回收站占用（共 {formatBytes(rbTotal)}）</h2>
          {rbTotal > 0 && (
            <button
              className="dc-btn dc-btn-warn dc-btn-sm"
              onClick={() => onEmptyRecycleBin(rbList.map((r) => r.drive))}
            >
              清空全部回收站
            </button>
          )}
        </div>
        {rbList.length === 0 ? (
          <div style={{ fontSize: 12, color: 'var(--dc-text-muted)' }}>各磁盘回收站当前为空。</div>
        ) : (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
            {rbList.map((r) => (
              <div key={r.drive} className="dc-row" style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                <span style={{ fontWeight: 700 }}>{r.drive}</span>
                <span style={{ fontSize: 12, color: 'var(--dc-text-secondary)' }}>
                  {formatBytes(r.sizeBytes)}（{r.itemCount} 项）
                </span>
                <button
                  className="dc-btn dc-btn-sm"
                  onClick={() => onEmptyRecycleBin([r.drive])}
                >
                  清空 {r.drive}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
