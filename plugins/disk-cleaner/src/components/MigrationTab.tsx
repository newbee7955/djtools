import React, { useState } from 'react'
import type {
  DiskDriveInfo,
  DiskMigrationCandidate,
  DiskTaskProgressEvent,
} from '@doujiao/plugin-sdk'
import { formatBytes } from '../utils/format'

interface MigrationTabProps {
  candidates: DiskMigrationCandidate[]
  eligibleDrives: DiskDriveInfo[]
  loading: boolean
  busy: boolean
  taskProgress: DiskTaskProgressEvent | null
  onRefresh: () => void
  onRunMigration: (candidateId: string, targetDrive: string) => Promise<void>
  onOpenCandidate: (candidateId: string) => void
}

const KIND_TITLE = {
  junction: '目录联接一键迁移（支持回滚）',
  'known-folder-guide': 'Windows 已知文件夹（官方位置重定向指引）',
  'app-guide': '专有软件数据目录（官方设置 / 命令指引）',
} as const

export const MigrationTab: React.FC<MigrationTabProps> = ({
  candidates,
  eligibleDrives,
  loading,
  busy,
  taskProgress,
  onRefresh,
  onRunMigration,
  onOpenCandidate,
}) => {
  const [drawerCandidate, setDrawerCandidate] = useState<DiskMigrationCandidate | null>(null)
  const [selectedDrive, setSelectedDrive] = useState<string>('')
  const [copiedId, setCopiedId] = useState<string | null>(null)

  const openDrawer = (cand: DiskMigrationCandidate) => {
    setDrawerCandidate(cand)
    setSelectedDrive(eligibleDrives[0]?.letter ?? '')
  }

  const chosenDrive = eligibleDrives.find((d) => d.letter === selectedDrive) ?? eligibleDrives[0] ?? null
  const requiredFree = drawerCandidate ? Math.ceil(drawerCandidate.sizeBytes * 1.2) + 2 * 1024 ** 3 : 0
  const hasEnoughSpace = Boolean(chosenDrive && chosenDrive.freeBytes >= requiredFree)

  const copyCmd = async (id: string, cmd: string) => {
    try {
      await navigator.clipboard.writeText(cmd)
      setCopiedId(id)
      setTimeout(() => setCopiedId(null), 2000)
    } catch {}
  }

  const groups: Array<'junction' | 'known-folder-guide' | 'app-guide'> = [
    'junction',
    'known-folder-guide',
    'app-guide',
  ]

  return (
    <div>
      <div className="dc-toolbar">
        <div style={{ fontSize: 12, color: 'var(--dc-text-muted)' }}>
          共检测到 <strong>{candidates.length}</strong> 个可减压目录，按 C 盘占用从大到小排列。
          可用迁移目标盘：{eligibleDrives.length > 0 ? eligibleDrives.map((d) => `${d.letter} (${formatBytes(d.freeBytes)} 可用)`).join(' / ') : '暂无符合条件的本地 NTFS/ReFS 非系统盘'}
        </div>
        <button className="dc-btn dc-btn-sm" disabled={loading || busy} onClick={onRefresh}>
          {loading ? '检测中…' : '重新检测'}
        </button>
      </div>

      {loading && candidates.length === 0 ? (
        <div className="dc-card dc-empty">正在扫描本机可迁移目录…</div>
      ) : candidates.length === 0 ? (
        <div className="dc-card dc-empty">当前 C 盘未检测到可迁移的大型目录。</div>
      ) : (
        groups.map((kind) => {
          const list = candidates.filter((c) => c.kind === kind)
          if (list.length === 0) return null
          return (
            <div key={kind} className="dc-card">
              <h2>{KIND_TITLE[kind]}</h2>
              <div className="dc-list">
                {list.map((c) => (
                  <div key={c.id} className="dc-row">
                    <div className="dc-row-head">
                      <div style={{ minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <span className="dc-row-title">{c.name}</span>
                          {c.alreadyLinked && <span className="dc-badge dc-badge-safe">已建立目录联接</span>}
                          {c.lockedByRunning.length > 0 && (
                            <span className="dc-badge dc-badge-caution">
                              请先关闭 {c.lockedByRunning.join(' / ')}
                            </span>
                          )}
                        </div>
                        <div className="dc-row-path">{c.sourceDisplayPath}</div>
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>
                        <div style={{ textAlign: 'right' }}>
                          <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--dc-sky)' }}>
                            {c.alreadyLinked ? '已迁出' : formatBytes(c.sizeBytes)}
                          </div>
                          {!c.alreadyLinked && (
                            <div style={{ fontSize: 11, color: 'var(--dc-text-subtle)' }}>{c.fileCount.toLocaleString()} 文件</div>
                          )}
                        </div>
                        <button className="dc-btn dc-btn-sm" onClick={() => onOpenCandidate(c.id)}>
                          打开目录
                        </button>
                        {c.kind === 'junction' && !c.alreadyLinked && (
                          <button
                            className="dc-btn dc-btn-primary dc-btn-sm"
                            disabled={busy || c.lockedByRunning.length > 0 || eligibleDrives.length === 0}
                            onClick={() => openDrawer(c)}
                          >
                            一键迁移
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="dc-row-reason">
                      <div>{c.reason}</div>
                      {c.officialConfigHint && (
                        <div style={{ marginTop: 4, fontSize: 11, color: 'var(--dc-text-muted)' }}>
                          备选官方配置：{c.officialConfigHint}
                        </div>
                      )}
                      {c.guideSteps && c.guideSteps.length > 0 && (
                        <ol style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                          {c.guideSteps.map((s, idx) => (
                            <li key={idx}>{s}</li>
                          ))}
                        </ol>
                      )}
                      {c.guideCommand && (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6 }}>
                          <code className="dc-code" style={{ flex: 1, marginTop: 0 }}>{c.guideCommand}</code>
                          <button className="dc-btn dc-btn-sm" onClick={() => copyCmd(c.id, c.guideCommand!)}>
                            {copiedId === c.id ? '已复制' : '复制命令'}
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )
        })
      )}

      {/* 迁移确认与执行抽屉 */}
      {drawerCandidate && (
        <div className="dc-drawer-backdrop" onClick={() => !busy && setDrawerCandidate(null)}>
          <div className="dc-drawer" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <h2 style={{ margin: 0, fontSize: 16 }}>迁移：{drawerCandidate.name}</h2>
              <button className="dc-btn dc-btn-sm" disabled={busy} onClick={() => setDrawerCandidate(null)}>
                关闭
              </button>
            </div>

            <div className="dc-row">
              <div style={{ fontSize: 12, color: 'var(--dc-text-muted)' }}>源目录</div>
              <div className="dc-row-path" style={{ marginTop: 4, whiteSpace: 'normal' }}>
                {drawerCandidate.sourceDisplayPath}
              </div>
              <div style={{ marginTop: 6, fontSize: 12 }}>
                预计大小：<strong>{formatBytes(drawerCandidate.sizeBytes)}</strong>（{drawerCandidate.fileCount.toLocaleString()} 文件）
              </div>
            </div>

            <div>
              <label style={{ display: 'block', fontSize: 12, color: 'var(--dc-text-body)', marginBottom: 6 }}>
                选择目标磁盘（自动推荐剩余空间最大的本地 NTFS/ReFS 盘）
              </label>
              <select
                className="dc-select"
                style={{ width: '100%' }}
                value={selectedDrive}
                disabled={busy}
                onChange={(e) => setSelectedDrive(e.target.value)}
              >
                {eligibleDrives.map((d) => (
                  <option key={d.letter} value={d.letter}>
                    {d.letter} {d.label} ({d.fileSystem}) — 剩余 {formatBytes(d.freeBytes)}
                  </option>
                ))}
              </select>
            </div>

            <div className="dc-row" style={{ fontSize: 12, lineHeight: 1.7 }}>
              <strong>预检清单：</strong>
              <div>• 目标盘类型：{chosenDrive ? `${chosenDrive.letter} 本地固定 ${chosenDrive.fileSystem} 盘 ✓` : '无合格磁盘 ✗'}</div>
              <div>
                • 空间余量：需 ≥ {formatBytes(requiredFree)}，当前剩余{' '}
                {chosenDrive ? formatBytes(chosenDrive.freeBytes) : '0 B'}{' '}
                {hasEnoughSpace ? '✓' : '✗（空间不足）'}
              </div>
              <div>
                • 进程占用：{drawerCandidate.lockedByRunning.length === 0 ? '未检测到占用进程 ✓' : `需先关闭 ${drawerCandidate.lockedByRunning.join(' / ')} ✗`}
              </div>
              <div style={{ marginTop: 6, color: 'var(--dc-text-muted)' }}>
                执行步骤：robocopy 复制 → 文件数/字节数/抽样哈希校验 → 原目录改名备份 → 建立 NTFS 目录联接并读写探测 → 保留 C 盘备份待你验证后删除。
              </div>
            </div>

            {taskProgress && taskProgress.taskType === 'migrate' && (
              <div className="dc-banner dc-banner-info" style={{ marginBottom: 0 }}>
                <div style={{ width: '100%' }}>
                  <div>{taskProgress.message}</div>
                  {typeof taskProgress.percent === 'number' && (
                    <div className="dc-bar-track" style={{ marginTop: 8 }}>
                      <div className="dc-bar-fill" style={{ width: `${taskProgress.percent}%`, background: '#38bdf8' }} />
                    </div>
                  )}
                </div>
              </div>
            )}

            <div style={{ display: 'flex', gap: 10, marginTop: 'auto' }}>
              <button
                className="dc-btn dc-btn-primary"
                style={{ flex: 1 }}
                disabled={busy || !chosenDrive || !hasEnoughSpace || drawerCandidate.lockedByRunning.length > 0}
                onClick={async () => {
                  if (!chosenDrive) return
                  await onRunMigration(drawerCandidate.id, chosenDrive.letter)
                  setDrawerCandidate(null)
                }}
              >
                {busy ? '正在迁移…' : '开始受控迁移'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
