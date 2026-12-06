import React from 'react'
import type { DiskCleanHistoryEntry, DiskMigrationRecord } from '@doujiao/plugin-sdk'
import { MIGRATION_STATUS_LABEL, formatBytes, formatDateTime } from '../utils/format'

interface HistoryTabProps {
  history: DiskCleanHistoryEntry[]
  migrations: DiskMigrationRecord[]
  recoveryNotices: string[]
  busy: boolean
  onRefresh: () => void
  onRollback: (migrationId: string) => void
  onCleanupBackup: (migrationId: string) => void
  onOpenMigration: (migrationId: string) => void
}

export const HistoryTab: React.FC<HistoryTabProps> = ({
  history,
  migrations,
  recoveryNotices,
  busy,
  onRefresh,
  onRollback,
  onCleanupBackup,
  onOpenMigration,
}) => {
  const now = Date.now()

  return (
    <div>
      {recoveryNotices.length > 0 && (
        <div className="dc-banner dc-banner-warn">
          <div>
            <strong>启动自动恢复提示：</strong>
            {recoveryNotices.map((n, idx) => (
              <div key={idx}>• {n}</div>
            ))}
          </div>
        </div>
      )}

      {/* 迁移台账与回滚 */}
      <div className="dc-card">
        <div className="dc-toolbar" style={{ marginBottom: 10 }}>
          <h2 style={{ margin: 0 }}>目录迁移台账与回滚</h2>
          <button className="dc-btn dc-btn-sm" disabled={busy} onClick={onRefresh}>
            刷新记录
          </button>
        </div>
        {migrations.length === 0 ? (
          <div className="dc-empty" style={{ padding: '20px 10px' }}>暂无目录迁移记录。</div>
        ) : (
          <div className="dc-list">
            {migrations.map((m) => {
              const remindDue =
                m.status === 'pending-cleanup' && m.remindCleanupAt && now >= m.remindCleanupAt
              const canRollback = m.status === 'pending-cleanup' || m.status === 'done'
              return (
                <div key={m.id} className="dc-row">
                  <div className="dc-row-head">
                    <div style={{ minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <span className="dc-row-title">{m.name}</span>
                        <span
                          className={`dc-badge ${
                            m.status === 'done'
                              ? 'dc-badge-safe'
                              : m.status === 'pending-cleanup'
                                ? 'dc-badge-migrate'
                                : m.status === 'failed'
                                  ? 'dc-badge-caution'
                                  : 'dc-badge-protected'
                          }`}
                        >
                          {MIGRATION_STATUS_LABEL[m.status]}
                        </span>
                        {remindDue && (
                          <span className="dc-badge dc-badge-caution">已保留满 7 天，可删备份腾空间</span>
                        )}
                      </div>
                      <div className="dc-row-path">
                        {m.sourcePath}  →  {m.targetPath}
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--dc-text-subtle)', marginTop: 4 }}>
                        大小 {formatBytes(m.sizeBytes)} · 创建于 {formatDateTime(m.createdAt)}
                        {m.backupPath && m.status === 'pending-cleanup' && ` · C 盘备份：${m.backupPath}`}
                      </div>
                      {m.error && (
                        <div style={{ fontSize: 11, color: 'var(--dc-red)', marginTop: 4 }}>错误：{m.error}</div>
                      )}
                    </div>

                    <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
                      <button className="dc-btn dc-btn-sm" onClick={() => onOpenMigration(m.id)}>
                        打开目标
                      </button>
                      {m.status === 'pending-cleanup' && (
                        <button
                          className="dc-btn dc-btn-primary dc-btn-sm"
                          disabled={busy}
                          onClick={() => onCleanupBackup(m.id)}
                        >
                          确认无误，删除 C 盘备份
                        </button>
                      )}
                      {canRollback && (
                        <button
                          className="dc-btn dc-btn-warn dc-btn-sm"
                          disabled={busy}
                          onClick={() => onRollback(m.id)}
                        >
                          一键回滚
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* 清理日志 */}
      <div className="dc-card">
        <h2>本机清理与操作历史（仅保存在本机）</h2>
        {history.length === 0 ? (
          <div className="dc-empty" style={{ padding: '20px 10px' }}>暂无操作历史。</div>
        ) : (
          <div className="dc-list">
            {history.map((h) => (
              <div key={h.id} className="dc-row">
                <div className="dc-row-head">
                  <div>
                    <div className="dc-row-title">{h.summary}</div>
                    <div style={{ fontSize: 11, color: 'var(--dc-text-subtle)', marginTop: 3 }}>
                      {formatDateTime(h.timestamp)} · 处理 {h.itemCount} 项
                      {h.skippedCount > 0 ? ` · 跳过 ${h.skippedCount} 项` : ''}
                    </div>
                  </div>
                  <div style={{ textAlign: 'right', fontSize: 12 }}>
                    <div style={{ color: 'var(--dc-green)', fontWeight: 700 }}>
                      实释 {formatBytes(h.actualFreedBytes)}
                    </div>
                    {h.estimatedFreedBytes > 0 && (
                      <div style={{ color: 'var(--dc-text-subtle)', fontSize: 11 }}>
                        估算 {formatBytes(h.estimatedFreedBytes)}
                      </div>
                    )}
                  </div>
                </div>
                {h.skippedSample && h.skippedSample.length > 0 && (
                  <div className="dc-row-reason" style={{ fontSize: 11 }}>
                    跳过示例：{h.skippedSample.slice(0, 3).map((s) => `${s.displayPath} (${s.reason})`).join('；')}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
