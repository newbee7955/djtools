import React, { useMemo, useState } from 'react'
import type {
  KbEntryTypeConfig,
  KbJobRecord,
  KbPendingEntry,
  KbRemapRootSelectionResult,
  KbSourceEntryStatus,
  KbSourceRemapApplyResult,
  KbSourceRemapMapping,
  KbSourceRemapPreview,
  KbSourceSyncOptions,
  KbSourceSyncResult
} from '@doujiao/plugin-sdk'
import {
  JOB_STATE_META,
  SOURCE_SYNC_STATE_META,
  SOURCE_TYPE_LABELS,
  formatBytes,
  formatDateTime,
  getEntryTypeLabel,
  isJobUndoable
} from '../utils/format'

type SourceFilterStatus = 'all' | 'modified' | 'missing' | 'synced'

const INITIAL_VISIBLE_SOURCES = 50
const INITIAL_VISIBLE_PENDING = 30
const INITIAL_VISIBLE_JOBS = 30

interface RecordsTabProps {
  entryTypes?: KbEntryTypeConfig[]
  pendingEntries: KbPendingEntry[]
  jobs: KbJobRecord[]
  recordSource: '' | 'agent' | 'confluence' | 'jira'
  onRecordSourceChange: (source: RecordsTabProps['recordSource']) => void
  sourceStatuses: KbSourceEntryStatus[]
  busy: boolean
  onRefresh: () => Promise<void>
  onRefreshSources: (force?: boolean) => Promise<void>
  onSyncSourceEntry: (relativePath: string, options?: KbSourceSyncOptions) => Promise<KbSourceSyncResult>
  onSyncSourcesBatch: (relativePaths: string[], options?: KbSourceSyncOptions) => Promise<KbSourceSyncResult[]>
  onPreviewSourceRemap: () => Promise<KbRemapRootSelectionResult>
  onApplySourceRemap: (mappings: KbSourceRemapMapping[]) => Promise<KbSourceRemapApplyResult>
  onOpenSourceFile: (relativePath: string) => Promise<void>
  onRevealSourceFile: (relativePath: string) => Promise<void>
  onCaptureClipboard: () => Promise<void>
  onCaptureScreenshot: () => Promise<void>
  onSelectDirectoryForIngest: () => Promise<void>
  onReprocessEntry: (relativePath: string) => Promise<void>
  onUndoJob: (jobId: string) => Promise<void>
  onOpenEntry: (relativePath: string, heading?: string) => Promise<void>
}

export function RecordsTab({
  entryTypes,
  pendingEntries,
  jobs,
  recordSource,
  onRecordSourceChange,
  sourceStatuses,
  busy,
  onRefresh,
  onRefreshSources,
  onSyncSourceEntry,
  onSyncSourcesBatch,
  onPreviewSourceRemap,
  onApplySourceRemap,
  onOpenSourceFile,
  onRevealSourceFile,
  onCaptureClipboard,
  onCaptureScreenshot,
  onSelectDirectoryForIngest,
  onReprocessEntry,
  onUndoJob,
  onOpenEntry
}: RecordsTabProps) {
  const [reprocessingPath, setReprocessingPath] = useState<string | null>(null)
  const [undoingJobId, setUndoingJobId] = useState<string | null>(null)

  // Source sync & directory list UI state
  const [checkingSources, setCheckingSources] = useState(false)
  const [reprocessAiOnSync, setReprocessAiOnSync] = useState(false)
  const [syncingSourcePath, setSyncingSourcePath] = useState<string | null>(null)
  const [batchSyncing, setBatchSyncing] = useState(false)
  const [sourceFilterText, setSourceFilterText] = useState('')
  const [sourceStatusFilter, setSourceStatusFilter] = useState<SourceFilterStatus>('all')
  const [showAllSources, setShowAllSources] = useState(false)
  const [showAllPending, setShowAllPending] = useState(false)
  const [showAllJobs, setShowAllJobs] = useState(false)
  const [syncNotice, setSyncNotice] = useState<{ type: 'success' | 'warn' | 'error'; text: string } | null>(null)

  // Broken source-link batch remap UI state
  const [previewingRemap, setPreviewingRemap] = useState(false)
  const [applyingRemap, setApplyingRemap] = useState(false)
  const [remapPreview, setRemapPreview] = useState<KbSourceRemapPreview | null>(null)
  const [selectedRemapPaths, setSelectedRemapPaths] = useState<Record<string, boolean>>({})

  const modifiedSources = useMemo(
    () => sourceStatuses.filter((item) => item.state === 'modified'),
    [sourceStatuses]
  )
  const missingSources = useMemo(
    () => sourceStatuses.filter((item) => item.state === 'missing'),
    [sourceStatuses]
  )
  const syncedSources = useMemo(
    () => sourceStatuses.filter((item) => item.state === 'synced'),
    [sourceStatuses]
  )

  const orderedSources = useMemo(
    () => [...modifiedSources, ...missingSources, ...syncedSources],
    [modifiedSources, missingSources, syncedSources]
  )

  const filteredSources = useMemo(() => {
    const query = sourceFilterText.trim().toLowerCase()
    return orderedSources.filter((item) => {
      if (sourceStatusFilter !== 'all' && item.state !== sourceStatusFilter) {
        return false
      }
      if (!query) return true
      return (
        item.title.toLowerCase().includes(query) ||
        item.sourcePath.toLowerCase().includes(query) ||
        item.relativePath.toLowerCase().includes(query) ||
        item.space.toLowerCase().includes(query) ||
        (item.category ? item.category.toLowerCase().includes(query) : false)
      )
    })
  }, [orderedSources, sourceStatusFilter, sourceFilterText])

  const visibleSources = useMemo(
    () => (showAllSources ? filteredSources : filteredSources.slice(0, INITIAL_VISIBLE_SOURCES)),
    [filteredSources, showAllSources]
  )

  const visiblePendingEntries = useMemo(
    () => (showAllPending ? pendingEntries : pendingEntries.slice(0, INITIAL_VISIBLE_PENDING)),
    [pendingEntries, showAllPending]
  )

  const visibleJobs = useMemo(
    () => (showAllJobs ? jobs : jobs.slice(0, INITIAL_VISIBLE_JOBS)),
    [jobs, showAllJobs]
  )

  const selectedRemapMappings = useMemo<KbSourceRemapMapping[]>(() => {
    if (!remapPreview) return []
    return remapPreview.matched
      .filter((item) => selectedRemapPaths[item.relativePath] !== false)
      .map((item) => ({
        relativePath: item.relativePath,
        newSourcePath: item.newSourcePath
      }))
  }, [remapPreview, selectedRemapPaths])

  const handlePreviewRemap = async () => {
    setPreviewingRemap(true)
    setSyncNotice(null)
    try {
      const res = await onPreviewSourceRemap()
      if (!res.canceled && res.preview) {
        const initialSelection: Record<string, boolean> = {}
        for (const match of res.preview.matched) {
          initialSelection[match.relativePath] = true
        }
        setSelectedRemapPaths(initialSelection)
        setRemapPreview(res.preview)
      }
    } catch (err) {
      setSyncNotice({
        type: 'error',
        text: `扫描新根目录失败：${err instanceof Error ? err.message : String(err)}`
      })
    } finally {
      setPreviewingRemap(false)
    }
  }

  const handleToggleRemapItem = (relativePath: string, checked: boolean) => {
    setSelectedRemapPaths((prev) => ({
      ...prev,
      [relativePath]: checked
    }))
  }

  const handleToggleAllRemapItems = (checked: boolean) => {
    if (!remapPreview) return
    const next: Record<string, boolean> = {}
    for (const item of remapPreview.matched) {
      next[item.relativePath] = checked
    }
    setSelectedRemapPaths(next)
  }

  const handleCancelRemap = () => {
    setRemapPreview(null)
    setSelectedRemapPaths({})
  }

  const handleApplyRemap = async () => {
    if (selectedRemapMappings.length === 0) return
    setApplyingRemap(true)
    setSyncNotice(null)
    try {
      const result = await onApplySourceRemap(selectedRemapMappings)
      setRemapPreview(null)
      setSelectedRemapPaths({})
      const firstErr = result.items.find((item) => !item.updated && item.error)?.error
      if (result.failedCount === 0) {
        setSyncNotice({
          type: 'success',
          text: `批量重映射完成：成功修复 ${result.updatedCount} 条失效源文件引用，索引将自动刷新`
        })
      } else if (result.updatedCount > 0) {
        setSyncNotice({
          type: 'warn',
          text: `批量重映射完成：成功 ${result.updatedCount} 条，失败 ${result.failedCount} 条${firstErr ? `（${firstErr}）` : ''}`
        })
      } else {
        setSyncNotice({
          type: 'error',
          text: `批量重映射失败（${result.failedCount} 条未更新）${firstErr ? `：${firstErr}` : ''}`
        })
      }
    } catch (err) {
      setSyncNotice({
        type: 'error',
        text: `应用重映射失败：${err instanceof Error ? err.message : String(err)}`
      })
    } finally {
      setApplyingRemap(false)
    }
  }

  const handleCheckSources = async () => {
    setCheckingSources(true)
    setSyncNotice(null)
    try {
      await onRefreshSources(true)
    } catch (err) {
      setSyncNotice({
        type: 'error',
        text: `检查源文件状态失败：${err instanceof Error ? err.message : String(err)}`
      })
    } finally {
      setCheckingSources(false)
    }
  }

  const handleSyncSingle = async (item: KbSourceEntryStatus) => {
    setSyncingSourcePath(item.relativePath)
    setSyncNotice(null)
    try {
      const res = await onSyncSourceEntry(item.relativePath, { reprocessAi: reprocessAiOnSync })
      if (res.error) {
        setSyncNotice({ type: 'error', text: `《${item.title}》同步失败：${res.error}` })
      } else if (res.updated) {
        setSyncNotice({
          type: 'success',
          text: `已同步《${item.title}》${res.aiReprocessed ? '（已重跑 AI 摘要）' : ''}，索引将自动刷新`
        })
      } else {
        setSyncNotice({
          type: 'warn',
          text: `《${item.title}》当前状态为「${SOURCE_SYNC_STATE_META[res.state]?.label ?? res.state}」，未修改正文`
        })
      }
    } catch (err) {
      setSyncNotice({
        type: 'error',
        text: `同步《${item.title}》失败：${err instanceof Error ? err.message : String(err)}`
      })
    } finally {
      setSyncingSourcePath(null)
    }
  }

  const handleSyncBatch = async () => {
    if (modifiedSources.length === 0) return
    setBatchSyncing(true)
    setSyncNotice(null)
    try {
      const paths = modifiedSources.map((s) => s.relativePath)
      const results = await onSyncSourcesBatch(paths, { reprocessAi: reprocessAiOnSync })
      const updatedCount = results.filter((r) => r.updated && !r.error).length
      const errorCount = results.filter((r) => Boolean(r.error)).length
      const aiCount = results.filter((r) => r.aiReprocessed).length
      if (errorCount > 0) {
        setSyncNotice({
          type: 'warn',
          text: `批量同步完成：成功更新 ${updatedCount} 条${aiCount > 0 ? `（含 AI 摘要 ${aiCount} 条）` : ''}，失败 ${errorCount} 条`
        })
      } else {
        setSyncNotice({
          type: 'success',
          text: `批量同步完成：共更新 ${updatedCount} 条已变更源文件${aiCount > 0 ? `（重跑 AI 摘要 ${aiCount} 条）` : ''}`
        })
      }
    } catch (err) {
      setSyncNotice({
        type: 'error',
        text: `批量同步失败：${err instanceof Error ? err.message : String(err)}`
      })
    } finally {
      setBatchSyncing(false)
    }
  }

  const handleReprocess = async (relativePath: string) => {
    setReprocessingPath(relativePath)
    try {
      await onReprocessEntry(relativePath)
    } finally {
      setReprocessingPath(null)
    }
  }

  const handleUndo = async (jobId: string) => {
    setUndoingJobId(jobId)
    try {
      await onUndoJob(jobId)
    } finally {
      setUndoingJobId(null)
    }
  }

  return (
    <div>
      {/* 快速收录工具栏 */}
      <div className="kb-card">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="!mb-1">快速收录</h2>
            <p className="m-0 text-xs" style={{ color: 'var(--kb-text-muted)' }}>
              直接捕获当前剪贴板文本/图片/文件或发起划选截图，自动提取并归类至知识库。
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button className="kb-btn kb-btn-primary" disabled={busy} onClick={() => void onCaptureClipboard()}>
              📋 收录剪贴板
            </button>
            <button className="kb-btn" disabled={busy} onClick={() => void onCaptureScreenshot()}>
              ✂️ 截图收录
            </button>
            <button className="kb-btn" disabled={busy} onClick={() => void onSelectDirectoryForIngest()}>
              📁 导入文件夹
            </button>
            <button className="kb-btn" disabled={busy} onClick={() => void onRefresh()}>
              刷新列表
            </button>
          </div>
        </div>
      </div>

      {/* 全部已收录文件位置与同步 */}
      <div className="kb-card">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="!mb-0">全部已收录文件位置与同步</h2>
            <span className="kb-badge kb-badge-info">共 {sourceStatuses.length} 个文件</span>
            <span className={`kb-badge ${modifiedSources.length > 0 ? 'kb-badge-warn' : 'kb-badge-ok'}`}>
              {modifiedSources.length} 个已更新
            </span>
            {missingSources.length > 0 && (
              <span className="kb-badge kb-badge-danger">{missingSources.length} 个失效</span>
            )}
            <span className="kb-badge kb-badge-muted">{syncedSources.length} 个已同步</span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="kb-btn kb-btn-sm"
              disabled={busy || batchSyncing || previewingRemap || applyingRemap}
              onClick={() => void onSelectDirectoryForIngest()}
            >
              📁 导入文件夹
            </button>

            <label
              className="flex cursor-pointer items-center gap-1.5 text-xs"
              style={{ color: 'var(--kb-text-secondary)' }}
              title="默认关闭，仅重新解析文档正文并刷新索引（零模型消耗）；勾选后会对非私密条目重新生成 AI 摘要"
            >
              <input
                type="checkbox"
                checked={reprocessAiOnSync}
                disabled={batchSyncing || Boolean(syncingSourcePath)}
                onChange={(e) => setReprocessAiOnSync(e.target.checked)}
                className="h-3.5 w-3.5 accent-sky-500"
              />
              <span>同步时同时重跑 AI 摘要</span>
            </label>

            <button
              type="button"
              className="kb-btn kb-btn-sm"
              disabled={busy || checkingSources || batchSyncing || previewingRemap || applyingRemap}
              onClick={() => void handleCheckSources()}
            >
              {checkingSources ? '检查中…' : '检查源文件更新'}
            </button>

            {modifiedSources.length > 0 && (
              <button
                type="button"
                className="kb-btn kb-btn-sm kb-btn-primary"
                disabled={busy || batchSyncing || Boolean(syncingSourcePath) || previewingRemap || applyingRemap}
                onClick={() => void handleSyncBatch()}
              >
                {batchSyncing ? '批量同步中…' : `批量同步全部已变更（${modifiedSources.length}）`}
              </button>
            )}

            {missingSources.length > 0 && (
              <button
                type="button"
                className="kb-btn kb-btn-sm kb-btn-warn"
                disabled={busy || batchSyncing || Boolean(syncingSourcePath) || previewingRemap || applyingRemap}
                onClick={() => void handlePreviewRemap()}
              >
                {previewingRemap ? '扫描匹配中…' : `选择新根目录批量修复失效引用（${missingSources.length}）`}
              </button>
            )}
          </div>
        </div>

        {syncNotice && (
          <div
            className={`kb-banner !mb-3 ${
              syncNotice.type === 'success'
                ? 'kb-banner-success'
                : syncNotice.type === 'warn'
                  ? 'kb-banner-warn'
                  : 'kb-banner-error'
            }`}
          >
            <span>{syncNotice.text}</span>
            <button type="button" className="kb-btn kb-btn-sm" onClick={() => setSyncNotice(null)}>
              关闭
            </button>
          </div>
        )}

        {remapPreview && (
          <div className="kb-remap-panel mb-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-bold" style={{ color: 'var(--kb-text-heading)' }}>
                    失效引用重映射预览
                  </span>
                  <span className="kb-badge kb-badge-ok">可匹配 {remapPreview.matched.length} 条</span>
                  {remapPreview.unmatched.length > 0 && (
                    <span className="kb-badge kb-badge-muted">未匹配 {remapPreview.unmatched.length} 条</span>
                  )}
                  <span className="kb-badge kb-badge-info">已扫描 {remapPreview.scannedFiles} 个文件</span>
                  {remapPreview.truncated && (
                    <span className="kb-badge kb-badge-warn">已达扫描上限，结果可能不完整</span>
                  )}
                </div>
                <div className="mt-1 font-mono text-[11px] break-all" style={{ color: 'var(--kb-text-muted)' }}>
                  搜索根目录：{remapPreview.searchRoot}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {remapPreview.matched.length > 0 && (
                  <button
                    type="button"
                    className="kb-btn kb-btn-sm kb-btn-primary"
                    disabled={busy || applyingRemap || selectedRemapMappings.length === 0}
                    onClick={() => void handleApplyRemap()}
                  >
                    {applyingRemap
                      ? '应用中…'
                      : `应用重映射（${selectedRemapMappings.length} 条）`}
                  </button>
                )}
                <button
                  type="button"
                  className="kb-btn kb-btn-sm"
                  disabled={applyingRemap}
                  onClick={handleCancelRemap}
                >
                  取消
                </button>
              </div>
            </div>

            {remapPreview.matched.length > 0 ? (
              <div className="mt-3">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <label
                    className="flex cursor-pointer items-center gap-1.5 text-xs"
                    style={{ color: 'var(--kb-text-secondary)' }}
                  >
                    <input
                      type="checkbox"
                      checked={selectedRemapMappings.length === remapPreview.matched.length}
                      disabled={applyingRemap}
                      onChange={(e) => handleToggleAllRemapItems(e.target.checked)}
                      className="h-3.5 w-3.5 accent-sky-500"
                    />
                    <span>
                      全选可匹配项（已选 {selectedRemapMappings.length} / {remapPreview.matched.length} 条）
                    </span>
                  </label>
                  <span className="text-[11px]" style={{ color: 'var(--kb-text-subtle)' }}>
                    仅更新条目的源文件引用路径与修改时间，应用前会再次复核文件大小与 SHA-256
                  </span>
                </div>

                <div className="flex flex-col gap-2">
                  {remapPreview.matched.map((item) => {
                    const checked = selectedRemapPaths[item.relativePath] !== false
                    return (
                      <label key={item.relativePath} className="kb-row !py-2.5 flex cursor-pointer items-start gap-2.5">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={applyingRemap}
                          onChange={(e) => handleToggleRemapItem(item.relativePath, e.target.checked)}
                          className="mt-1 h-3.5 w-3.5 shrink-0 accent-sky-500"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-xs font-semibold" style={{ color: 'var(--kb-text-heading)' }}>
                              {item.title}
                            </span>
                            <span className="kb-badge kb-badge-ok">大小 + SHA-256 校验通过</span>
                            <span className="text-[11px]" style={{ color: 'var(--kb-text-subtle)' }}>
                              {formatBytes(item.size)}
                            </span>
                          </div>
                          <div className="mt-1 font-mono text-[11px] break-all" style={{ color: 'var(--kb-text-subtle)' }}>
                            原路径：{item.oldSourcePath}
                          </div>
                          <div className="mt-0.5 font-mono text-[11px] break-all" style={{ color: 'var(--kb-green)' }}>
                            新路径：{item.newSourcePath}
                          </div>
                        </div>
                      </label>
                    )
                  })}
                </div>
              </div>
            ) : (
              <div className="mt-3 text-xs" style={{ color: 'var(--kb-text-muted)' }}>
                未在所选目录中找到与失效条目大小和 SHA-256 完全一致的文件。
              </div>
            )}

            {remapPreview.unmatched.length > 0 && (
              <div className="mt-3 border-t pt-3" style={{ borderColor: 'var(--kb-border)' }}>
                <div className="mb-2 text-xs font-semibold" style={{ color: 'var(--kb-text-secondary)' }}>
                  未匹配条目（{remapPreview.unmatched.length}）
                </div>
                <div className="flex flex-col gap-1.5">
                  {remapPreview.unmatched.map((item) => (
                    <div key={item.relativePath} className="kb-row !py-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-semibold" style={{ color: 'var(--kb-text-heading)' }}>
                          {item.title}
                        </span>
                        <span className="kb-badge kb-badge-muted">{item.reason}</span>
                      </div>
                      <div className="mt-0.5 font-mono text-[11px] break-all" style={{ color: 'var(--kb-text-subtle)' }}>
                        原路径：{item.oldSourcePath}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Compact search & status filter toolbar */}
        {sourceStatuses.length > 0 && (
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <input
              type="text"
              className="kb-input min-w-[240px] flex-1"
              placeholder="搜索标题、源文件原路径或知识库位置…"
              value={sourceFilterText}
              onChange={(e) => {
                setSourceFilterText(e.target.value)
                setShowAllSources(false)
              }}
            />

            <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="源文件状态筛选">
              {(
                [
                  { id: 'all' as SourceFilterStatus, label: `全部 (${sourceStatuses.length})` },
                  { id: 'modified' as SourceFilterStatus, label: `已更新 (${modifiedSources.length})` },
                  { id: 'missing' as SourceFilterStatus, label: `失效 (${missingSources.length})` },
                  { id: 'synced' as SourceFilterStatus, label: `已同步 (${syncedSources.length})` }
                ] as const
              ).map((pill) => (
                <button
                  key={pill.id}
                  type="button"
                  role="tab"
                  aria-selected={sourceStatusFilter === pill.id}
                  className={`kb-filter-pill ${sourceStatusFilter === pill.id ? 'active' : ''}`}
                  onClick={() => {
                    setSourceStatusFilter(pill.id)
                    setShowAllSources(false)
                  }}
                >
                  {pill.label}
                </button>
              ))}
            </div>
          </div>
        )}

        {sourceStatuses.length === 0 ? (
          <div className="kb-empty !py-5">
            当前知识库中暂无关联本地源文件的文档条目，可点击「📁 导入文件夹」批量收录本地资料。
          </div>
        ) : filteredSources.length === 0 ? (
          <div className="kb-empty !py-5">
            没有匹配当前筛选条件的文件记录。
          </div>
        ) : (
          <>
            <div className="flex max-h-[460px] flex-col gap-2.5 overflow-y-auto pr-1">
              {visibleSources.map((item) => {
                const stateMeta = SOURCE_SYNC_STATE_META[item.state] ?? {
                  label: item.state,
                  badgeClass: 'kb-badge-muted'
                }
                const isModified = item.state === 'modified'
                const isMissing = item.state === 'missing'
                const isSynced = item.state === 'synced'
                const isSyncingThis = syncingSourcePath === item.relativePath
                const isRemote = /^https?:\/\//i.test(item.sourcePath)
                const scopeDisplay = item.category ? `${item.space} / ${item.category}` : item.space
                const displaySize = item.currentSize ?? item.recordedSize

                return (
                  <div key={item.relativePath} className="kb-row">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            className="text-left text-sm font-semibold hover:underline"
                            style={{ color: 'var(--kb-text-heading)' }}
                            onClick={() => void onOpenEntry(item.relativePath)}
                          >
                            {item.title}
                          </button>
                          <span className={`kb-badge ${stateMeta.badgeClass}`}>{stateMeta.label}</span>
                          <span className="kb-badge kb-badge-muted">
                            {isRemote ? '远程同步' : item.sourceMode === 'link' ? '引用源文件' : '副本归档'}
                          </span>
                          <span className="kb-badge kb-badge-info">{scopeDisplay}</span>
                          {item.privacy === 'private' && <span className="kb-badge kb-badge-purple">私密</span>}
                          <span className="text-[11px]" style={{ color: 'var(--kb-text-subtle)' }}>
                            {formatDateTime(item.updatedAt)}
                            {displaySize !== undefined ? ` · ${formatBytes(displaySize)}` : ''}
                          </span>
                        </div>

                        <div className="mt-1.5 flex flex-col gap-1">
                          <div className="kb-path-line">
                            <span className="kb-path-label">源文件：</span>
                            <span
                              className="min-w-0 flex-1 font-mono text-xs break-all select-text"
                              style={{ color: 'var(--kb-text-body)' }}
                              title={item.sourcePath}
                            >
                              {item.sourcePath}
                            </span>
                          </div>

                          <div className="kb-path-line">
                            <span className="kb-path-label">知识库：</span>
                            <button
                              type="button"
                              className="min-w-0 text-left font-mono text-xs break-all hover:underline"
                              style={{ color: 'var(--kb-sky)' }}
                              title={`点击打开知识库笔记：${item.relativePath}`}
                              onClick={() => void onOpenEntry(item.relativePath)}
                            >
                              {item.relativePath}
                            </button>
                          </div>
                        </div>

                        {isMissing && (
                          <div className="mt-1 text-[11px]" style={{ color: 'var(--kb-red)' }}>
                            原路径文件已移动、重命名或删除，可使用上方批量修复
                          </div>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        {isModified && (
                          <>
                            <button
                              type="button"
                              className="kb-btn kb-btn-sm kb-btn-warn"
                              disabled={busy || batchSyncing || isSyncingThis}
                              onClick={() => void handleSyncSingle(item)}
                            >
                              {isSyncingThis ? '同步中…' : '同步更新'}
                            </button>
                            <button
                              type="button"
                              className="kb-btn kb-btn-sm"
                              onClick={() => void onOpenSourceFile(item.relativePath)}
                            >
                              打开源文件
                            </button>
                            <button
                              type="button"
                              className="kb-btn kb-btn-sm"
                              onClick={() => void onRevealSourceFile(item.relativePath)}
                            >
                              定位
                            </button>
                          </>
                        )}
                        {isSynced && (
                          <>
                            <button
                              type="button"
                              className="kb-btn kb-btn-sm"
                              onClick={() => void onOpenSourceFile(item.relativePath)}
                            >
                              打开源文件
                            </button>
                            <button
                              type="button"
                              className="kb-btn kb-btn-sm"
                              onClick={() => void onRevealSourceFile(item.relativePath)}
                            >
                              定位
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          className="kb-btn kb-btn-sm"
                          onClick={() => void onOpenEntry(item.relativePath)}
                        >
                          查看笔记
                        </button>
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>

            {filteredSources.length > INITIAL_VISIBLE_SOURCES && (
              <div className="mt-3 flex items-center justify-between gap-2 border-t pt-2.5" style={{ borderColor: 'var(--kb-border)' }}>
                <span className="text-xs" style={{ color: 'var(--kb-text-muted)' }}>
                  当前显示 {visibleSources.length} / {filteredSources.length} 个文件
                </span>
                <button
                  type="button"
                  className="kb-btn kb-btn-sm"
                  onClick={() => setShowAllSources((prev) => !prev)}
                >
                  {showAllSources
                    ? `收起至前 ${INITIAL_VISIBLE_SOURCES} 条`
                    : `显示全部（共 ${filteredSources.length} 条）`}
                </button>
              </div>
            )}
          </>
        )}
      </div>

      {/* 待 AI 归类条目 (ai: pending / 收件箱) */}
      <div className="kb-card">
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h2 className="!mb-0">待 AI 归类条目</h2>
            <span className="kb-badge kb-badge-warn">{pendingEntries.length} 条</span>
          </div>
          <span className="text-xs" style={{ color: 'var(--kb-text-muted)' }}>
            收件箱或 AI 待处理条目（ai: pending）
          </span>
        </div>

        {pendingEntries.length === 0 ? (
          <div className="kb-empty !py-6">暂无待归类条目，所有内容均已整理完成。</div>
        ) : (
          <>
          <div className="flex flex-col gap-2.5">
            {visiblePendingEntries.map((entry) => {
              const isWorking = reprocessingPath === entry.relativePath
              return (
                <div key={entry.relativePath} className="kb-row">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          className="text-left text-sm font-semibold hover:underline"
                          style={{ color: 'var(--kb-text-heading)' }}
                          onClick={() => void onOpenEntry(entry.relativePath)}
                        >
                          {entry.title}
                        </button>
                        <span className="kb-badge kb-badge-warn">
                          {entry.aiStatus === 'pending' ? 'ai: pending' : entry.space}
                        </span>
                        <span className="kb-badge kb-badge-info">
                          {getEntryTypeLabel(entry.type, entryTypes)}
                        </span>
                        <span className="kb-badge kb-badge-muted">
                          {SOURCE_TYPE_LABELS[entry.sourceType] || entry.sourceType}
                        </span>
                        {entry.privacy === 'private' && <span className="kb-badge kb-badge-purple">私密</span>}
                      </div>

                      <div className="mt-1 text-xs" style={{ color: 'var(--kb-text-subtle)' }}>
                        {entry.relativePath} · {formatDateTime(entry.capturedAt)}
                      </div>

                      {entry.aiReason && (
                        <div className="mt-1 text-xs" style={{ color: 'var(--kb-amber)' }}>
                          原因：{entry.aiReason}
                        </div>
                      )}

                      {entry.snippet && (
                        <div className="mt-1.5 line-clamp-2 text-xs" style={{ color: 'var(--kb-text-body)' }}>
                          {entry.snippet}
                        </div>
                      )}
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        className="kb-btn kb-btn-sm"
                        onClick={() => void onOpenEntry(entry.relativePath)}
                      >
                        查看
                      </button>
                      <button
                        className="kb-btn kb-btn-sm kb-btn-primary"
                        disabled={busy || isWorking}
                        onClick={() => void handleReprocess(entry.relativePath)}
                      >
                        {isWorking ? '归类中…' : '补做 AI 归类'}
                      </button>
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
          {pendingEntries.length > INITIAL_VISIBLE_PENDING && (
            <div className="mt-3 flex items-center justify-between gap-2 border-t pt-2.5" style={{ borderColor: 'var(--kb-border)' }}>
              <span className="text-xs" style={{ color: 'var(--kb-text-muted)' }}>
                当前显示 {visiblePendingEntries.length} / {pendingEntries.length} 条
              </span>
              <button
                type="button"
                className="kb-btn kb-btn-sm"
                onClick={() => setShowAllPending((prev) => !prev)}
              >
                {showAllPending
                  ? `收起至前 ${INITIAL_VISIBLE_PENDING} 条`
                  : `显示全部（共 ${pendingEntries.length} 条）`}
              </button>
            </div>
          )}
          </>
        )}
      </div>

      {/* 最近收录记录与 24h 撤销 */}
      <div className="kb-card">
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h2 className="!mb-0">最近收录记录</h2>
            <span className="kb-badge kb-badge-muted">{jobs.length} 条</span>
          </div>
          <select className="kb-select !h-8" aria-label="收录记录来源" value={recordSource}
            onChange={e => {
              setShowAllJobs(false)
              onRecordSourceChange(e.target.value as RecordsTabProps['recordSource'])
            }}>
            <option value="">全部来源</option>
            <option value="agent">AI 会话</option>
            <option value="confluence">Confluence</option>
            <option value="jira">Jira</option>
          </select>
        </div>
        <p className="kb-card-desc">显示最近 100 条记录。AI 会话和连接器条目在索引完成后显示。自动入库可在「AI 会话」中撤销，普通导入支持 24 小时内撤销。</p>

        {jobs.length === 0 ? (
          <div className="kb-empty !py-6">暂无收录历史记录。</div>
        ) : (
          <>
          <div className="flex flex-col gap-2">
            {visibleJobs.map((job) => {
              const stateMeta = JOB_STATE_META[job.state] ?? { label: job.state, badgeClass: 'kb-badge-muted' }
              const { undoable, expired24h } = isJobUndoable(job)
              const displayName =
                job.classification?.title || job.sourceName || job.writtenPath || job.sourcePath || job.id
              const canOpen = Boolean(job.writtenPath && job.state !== 'reverted' && job.state !== 'canceled')
              const isUndoing = undoingJobId === job.id

              return (
                <div key={job.id} className="kb-row">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className={`kb-badge ${job.indexedStatus === 'superseded' ? 'kb-badge-muted' : stateMeta.badgeClass}`}>
                          {job.indexedStatus === 'superseded' ? '已失效' : job.indexedStatus ? '已入库' : stateMeta.label}
                        </span>
                        <span className="kb-badge kb-badge-muted">
                          {SOURCE_TYPE_LABELS[job.sourceType] || job.sourceType}
                        </span>
                        {job.privacy === 'private' && <span className="kb-badge kb-badge-purple">私密</span>}
                        {canOpen && job.writtenPath ? (
                          <button
                            className="truncate text-left text-xs font-semibold hover:underline"
                            style={{ color: 'var(--kb-text-heading)' }}
                            onClick={() => void onOpenEntry(job.writtenPath!)}
                          >
                            {displayName}
                          </button>
                        ) : (
                          <span className="truncate text-xs font-semibold" style={{ color: 'var(--kb-text-heading)' }}>
                            {displayName}
                          </span>
                        )}
                      </div>

                      <div className="mt-1 flex flex-wrap items-center gap-2 text-xs" style={{ color: 'var(--kb-text-subtle)' }}>
                        <span>{formatDateTime(job.createdAt)}</span>
                        {job.indexedStatus && job.updatedAt > job.createdAt && <span>更新于 {formatDateTime(job.updatedAt)}</span>}
                        {job.writtenPath && <span className="font-mono">{job.writtenPath}</span>}
                        {job.duplicateOf && (
                          <span style={{ color: 'var(--kb-amber)' }}>
                            · 重复条目：《{job.duplicateOf.title}》
                          </span>
                        )}
                      </div>

                      {job.error && (
                        <div className="mt-1 text-xs" style={{ color: 'var(--kb-red)' }}>
                          错误：{job.error}
                        </div>
                      )}
                    </div>

                    <div className="flex items-center gap-2">
                      {canOpen && job.writtenPath && (
                        <button
                          className="kb-btn kb-btn-sm"
                          onClick={() => void onOpenEntry(job.writtenPath!)}
                        >
                          打开
                        </button>
                      )}
                      {undoable && (
                        <button
                          className="kb-btn kb-btn-sm kb-btn-danger"
                          disabled={busy || isUndoing}
                          onClick={() => void handleUndo(job.id)}
                        >
                          {isUndoing ? '撤销中…' : '撤销'}
                        </button>
                      )}
                      {expired24h && (
                        <span className="text-[11px]" style={{ color: 'var(--kb-text-subtle)' }}>
                          已超 24h
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
          {jobs.length > INITIAL_VISIBLE_JOBS && (
            <div className="mt-3 flex items-center justify-between gap-2 border-t pt-2.5" style={{ borderColor: 'var(--kb-border)' }}>
              <span className="text-xs" style={{ color: 'var(--kb-text-muted)' }}>
                当前显示 {visibleJobs.length} / {jobs.length} 条
              </span>
              <button
                type="button"
                className="kb-btn kb-btn-sm"
                onClick={() => setShowAllJobs((prev) => !prev)}
              >
                {showAllJobs
                  ? `收起至前 ${INITIAL_VISIBLE_JOBS} 条`
                  : `显示全部（共 ${jobs.length} 条）`}
              </button>
            </div>
          )}
          </>
        )}
      </div>
    </div>
  )
}
