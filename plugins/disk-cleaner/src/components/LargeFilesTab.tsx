import React, { useMemo, useState } from 'react'
import type {
  DiskCleanRisk,
  DiskCleanSystemSettingTarget,
  DiskDirNode,
  DiskLargeFileItem,
} from '@doujiao/plugin-sdk'
import { RISK_LABEL, formatAgeDays, formatBytes } from '../utils/format'

interface LargeFilesTabProps {
  scanId: string | null
  largeFiles: DiskLargeFileItem[]
  dirTree: DiskDirNode[]
  scanningFull: boolean
  busy: boolean
  onDeleteFiles: (indices: number[], mode: 'trash' | 'permanent') => void
  onOpenFile: (index: number) => void
  onOpenSetting: (target: DiskCleanSystemSettingTarget) => void
  onGoMigrate: () => void
}

const DirTreeNodeRow: React.FC<{ node: DiskDirNode; depth: number; parentSize: number }> = ({
  node,
  depth,
  parentSize,
}) => {
  const [open, setOpen] = useState(depth === 0)
  const pct = parentSize > 0 ? Math.min(100, (node.sizeBytes / parentSize) * 100) : 0
  const hasChildren = node.children.length > 0

  return (
    <div style={{ marginLeft: depth * 18 }}>
      <div className="dc-row" style={{ marginBottom: 6, padding: '9px 12px' }}>
        <div className="dc-row-head">
          <div className="dc-row-left">
            <button
              className="dc-btn dc-btn-sm"
              style={{ width: 26, padding: '2px 0', textAlign: 'center' }}
              disabled={!hasChildren}
              onClick={() => setOpen((o) => !o)}
            >
              {hasChildren ? (open ? '▾' : '▸') : '·'}
            </button>
            <div style={{ minWidth: 0 }}>
              <div className="dc-row-title">{node.name}</div>
              <div className="dc-row-path">{node.displayPath}</div>
            </div>
          </div>
          <div style={{ width: 200, flexShrink: 0, textAlign: 'right' }}>
            <div style={{ fontSize: 12, fontWeight: 700 }}>
              {formatBytes(node.sizeBytes)}{' '}
              <span style={{ color: 'var(--dc-text-subtle)', fontWeight: 400 }}>
                ({node.fileCount.toLocaleString()} 文件)
              </span>
            </div>
            <div className="dc-bar-track" style={{ height: 5, marginTop: 4 }}>
              <div className="dc-bar-fill" style={{ width: `${pct.toFixed(1)}%`, background: '#38bdf8' }} />
            </div>
          </div>
        </div>
      </div>
      {open &&
        node.children.map((child) => (
          <DirTreeNodeRow
            key={child.displayPath}
            node={child}
            depth={depth + 1}
            parentSize={node.sizeBytes}
          />
        ))}
    </div>
  )
}

export const LargeFilesTab: React.FC<LargeFilesTabProps> = ({
  scanId,
  largeFiles,
  dirTree,
  scanningFull,
  busy,
  onDeleteFiles,
  onOpenFile,
  onOpenSetting,
  onGoMigrate,
}) => {
  const [view, setView] = useState<'files' | 'tree'>('files')
  const [riskFilter, setRiskFilter] = useState<'all' | DiskCleanRisk>('all')
  const [ageFilter, setAgeFilter] = useState<'all' | '30' | '90' | '365'>('all')
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<Set<number>>(new Set())

  React.useEffect(() => {
    setSelected(new Set())
  }, [scanId])

  React.useEffect(() => {
    const valid = new Set(largeFiles.map((f) => f.index))
    setSelected((prev) => {
      let changed = false
      const next = new Set<number>()
      for (const idx of prev) {
        if (valid.has(idx)) next.add(idx)
        else changed = true
      }
      return changed ? next : prev
    })
  }, [largeFiles])

  const filteredFiles = useMemo(() => {
    const now = Date.now()
    const q = query.trim().toLowerCase()
    return largeFiles.filter((f) => {
      if (riskFilter !== 'all' && f.risk !== riskFilter) return false
      if (ageFilter !== 'all') {
        const days = Number(ageFilter)
        if (now - f.mtimeMs < days * 24 * 60 * 60 * 1000) return false
      }
      if (q && !f.name.toLowerCase().includes(q) && !f.displayPath.toLowerCase().includes(q)) return false
      return true
    })
  }, [largeFiles, riskFilter, ageFilter, query])

  const selectedBytes = largeFiles
    .filter((f) => selected.has(f.index))
    .reduce((s, f) => s + f.sizeBytes, 0)

  const rootTotal = dirTree.reduce((s, n) => s + n.sizeBytes, 0)

  if (!scanId && !scanningFull) {
    return (
      <div className="dc-card dc-empty">
        请点击右上角「一键扫描」，全盘大文件分析会在后台线程中运行，切换页面也不会中断。
      </div>
    )
  }

  return (
    <div>
      <div className="dc-card">
        <div className="dc-toolbar">
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              className={`dc-btn dc-btn-sm ${view === 'files' ? 'dc-btn-primary' : ''}`}
              onClick={() => setView('files')}
            >
              大文件 Top {largeFiles.length}
            </button>
            <button
              className={`dc-btn dc-btn-sm ${view === 'tree' ? 'dc-btn-primary' : ''}`}
              onClick={() => setView('tree')}
            >
              目录占用树
            </button>
          </div>

          {view === 'files' && (
            <div className="dc-filters">
              <input
                className="dc-input"
                placeholder="按文件名或路径筛选…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <select
                className="dc-select"
                value={riskFilter}
                onChange={(e) => setRiskFilter(e.target.value as any)}
              >
                <option value="all">全部建议分级</option>
                <option value="safe">安全清理</option>
                <option value="caution">谨慎确认</option>
                <option value="migrate">建议迁移</option>
                <option value="protected">系统保护</option>
              </select>
              <select
                className="dc-select"
                value={ageFilter}
                onChange={(e) => setAgeFilter(e.target.value as any)}
              >
                <option value="all">全部修改时间</option>
                <option value="30">超过 30 天未改</option>
                <option value="90">超过 90 天未改</option>
                <option value="365">超过 1 年未改</option>
              </select>
            </div>
          )}
        </div>

        {view === 'files' && selected.size > 0 && (
          <div className="dc-banner dc-banner-warn" style={{ marginBottom: 12 }}>
            <div>
              已选 <strong>{selected.size}</strong> 个大文件（共 <strong>{formatBytes(selectedBytes)}</strong>）。
              默认操作为移入回收站，清空回收站后才会腾出 C 盘空间。
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                className="dc-btn dc-btn-primary dc-btn-sm"
                disabled={busy}
                onClick={() => onDeleteFiles(Array.from(selected), 'trash')}
              >
                移入回收站
              </button>
              <button
                className="dc-btn dc-btn-danger dc-btn-sm"
                disabled={busy}
                onClick={() => onDeleteFiles(Array.from(selected), 'permanent')}
              >
                永久删除
              </button>
            </div>
          </div>
        )}

        {scanningFull && largeFiles.length === 0 ? (
          <div className="dc-empty">后台线程正在遍历 C 盘目录，请稍候…</div>
        ) : view === 'tree' ? (
          dirTree.length === 0 ? (
            <div className="dc-empty">暂无目录占用树数据。</div>
          ) : (
            <div>
              {dirTree.map((node) => (
                <DirTreeNodeRow key={node.displayPath} node={node} depth={0} parentSize={rootTotal} />
              ))}
            </div>
          )
        ) : filteredFiles.length === 0 ? (
          <div className="dc-empty">当前筛选条件下没有匹配的大文件。</div>
        ) : (
          <div className="dc-list">
            {filteredFiles.map((f) => {
              const deletable = f.actions.includes('trash') || f.actions.includes('permanent')
              const checked = selected.has(f.index)
              return (
                <div key={f.index} className="dc-row">
                  <div className="dc-row-head">
                    <div className="dc-row-left">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={!deletable || busy}
                        onChange={() => {
                          if (!deletable) return
                          setSelected((prev) => {
                            const next = new Set(prev)
                            if (next.has(f.index)) next.delete(f.index)
                            else next.add(f.index)
                            return next
                          })
                        }}
                      />
                      <div style={{ minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <span className="dc-row-title">{f.name}</span>
                          <span className={`dc-badge dc-badge-${f.risk}`}>{RISK_LABEL[f.risk]}</span>
                          <span style={{ fontSize: 11, color: 'var(--dc-text-subtle)' }}>
                            修改于 {formatAgeDays(f.mtimeMs)}
                          </span>
                        </div>
                        <div className="dc-row-path">{f.displayPath}</div>
                      </div>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                      <strong style={{ fontSize: 13, marginRight: 4 }}>{formatBytes(f.sizeBytes)}</strong>
                      {f.actions.includes('trash') && (
                        <button
                          className="dc-btn dc-btn-sm"
                          disabled={busy}
                          onClick={() => onDeleteFiles([f.index], 'trash')}
                        >
                          进回收站
                        </button>
                      )}
                      {f.actions.includes('permanent') && (
                        <button
                          className="dc-btn dc-btn-danger dc-btn-sm"
                          disabled={busy}
                          onClick={() => onDeleteFiles([f.index], 'permanent')}
                        >
                          永久删除
                        </button>
                      )}
                      {f.actions.includes('migrate') && (
                        <button className="dc-btn dc-btn-sm" onClick={onGoMigrate}>
                          迁移建议
                        </button>
                      )}
                      {f.openSettingTarget && (
                        <button
                          className="dc-btn dc-btn-sm"
                          onClick={() => onOpenSetting(f.openSettingTarget!)}
                        >
                          应用卸载
                        </button>
                      )}
                      <button className="dc-btn dc-btn-sm" onClick={() => onOpenFile(f.index)}>
                        打开位置
                      </button>
                    </div>
                  </div>
                  <div className="dc-row-reason">{f.reason}</div>
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
