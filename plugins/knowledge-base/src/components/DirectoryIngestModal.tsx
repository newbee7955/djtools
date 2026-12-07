import React, { useEffect, useMemo, useRef, useState } from 'react'
import type {
  KbBatchIngestProgress,
  KbDirectoryBatchIngestRequest,
  KbDirectoryBatchIngestResult,
  KbDirectoryScanResult,
  KbFileIngestMode,
  KbSpaceConfig
} from '@doujiao/plugin-sdk'
import { formatBytes } from '../utils/format'

export interface DirectoryIngestModalProps {
  open: boolean
  loading: boolean
  scan: KbDirectoryScanResult | null
  error: string | null
  spaces: KbSpaceConfig[]
  defaultFileIngestMode: KbFileIngestMode
  progress: KbBatchIngestProgress | null
  result: KbDirectoryBatchIngestResult | null
  onConfirm: (req: KbDirectoryBatchIngestRequest) => Promise<void>
  onOpenEntry: (relativePath: string) => Promise<void>
  onClose: () => void
}

export function DirectoryIngestModal({
  open,
  loading,
  scan,
  error,
  spaces,
  defaultFileIngestMode,
  progress,
  result,
  onConfirm,
  onOpenEntry,
  onClose
}: DirectoryIngestModalProps) {
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(() => new Set())
  const [preferredSpace, setPreferredSpace] = useState('')
  const [fileIngestMode, setFileIngestMode] = useState<KbFileIngestMode>(defaultFileIngestMode)
  const [skipDuplicates, setSkipDuplicates] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [showFailedDetails, setShowFailedDetails] = useState(true)
  const userTouchedModeRef = useRef(false)
  const defaultModeRef = useRef<KbFileIngestMode>(defaultFileIngestMode)
  defaultModeRef.current = defaultFileIngestMode

  useEffect(() => {
    userTouchedModeRef.current = false
    if (!scan) {
      setSelectedPaths(new Set())
      return
    }
    setSelectedPaths(new Set(scan.files.filter((f) => !f.alreadyIngested).map((f) => f.path)))
    setPreferredSpace('')
    setFileIngestMode(defaultModeRef.current)
    setSkipDuplicates(true)
    setShowFailedDetails(true)
  }, [scan])

  useEffect(() => {
    if (!userTouchedModeRef.current) {
      setFileIngestMode(defaultFileIngestMode)
    }
  }, [defaultFileIngestMode])

  const isRunning = submitting || Boolean(progress && !progress.done)

  useEffect(() => {
    if (!open) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isRunning) {
        onClose()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [open, isRunning, onClose])

  const newFilesCount = useMemo(
    () => (scan ? scan.files.filter((f) => !f.alreadyIngested).length : 0),
    [scan]
  )

  const failedItems = useMemo(
    () => (result ? result.items.filter((item) => item.status === 'failed') : []),
    [result]
  )

  if (!open) return null

  const selectedCount = selectedPaths.size
  const controlsDisabled = isRunning || Boolean(result)
  const progressPct =
    progress && progress.total > 0
      ? Math.min(100, Math.round((progress.processed / progress.total) * 100))
      : 0

  const handleToggleFile = (filePath: string) => {
    if (controlsDisabled) return
    setSelectedPaths((prev) => {
      const next = new Set(prev)
      if (next.has(filePath)) {
        next.delete(filePath)
      } else {
        next.add(filePath)
      }
      return next
    })
  }

  const handleSelectNewOnly = () => {
    if (!scan || controlsDisabled) return
    setSelectedPaths(new Set(scan.files.filter((f) => !f.alreadyIngested).map((f) => f.path)))
  }

  const handleSelectAll = () => {
    if (!scan || controlsDisabled) return
    setSelectedPaths(new Set(scan.files.map((f) => f.path)))
  }

  const handleClearSelection = () => {
    if (controlsDisabled) return
    setSelectedPaths(new Set())
  }

  const handleSubmit = async () => {
    if (!scan || isRunning || selectedCount === 0) return
    const filePaths = scan.files.filter((f) => selectedPaths.has(f.path)).map((f) => f.path)
    if (filePaths.length === 0) return
    setSubmitting(true)
    try {
      await onConfirm({
        dirPath: scan.dirPath,
        filePaths,
        preferredSpace: preferredSpace || undefined,
        fileIngestMode,
        skipDuplicates
      })
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      className="kb-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="kb-dir-ingest-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isRunning) {
          onClose()
        }
      }}
    >
      <div className="kb-modal-card kb-modal-card-lg">
        {/* Header */}
        <div className="mb-3 flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h2
              id="kb-dir-ingest-modal-title"
              className="m-0 text-base font-bold"
              style={{ color: 'var(--kb-text-heading)' }}
            >
              📁 目录批量收录
            </h2>
            {scan && (
              <>
                <div
                  className="mt-1.5 font-mono text-xs break-all select-text"
                  style={{ color: 'var(--kb-text-secondary)' }}
                  title={scan.dirPath}
                >
                  {scan.dirPath}
                </div>
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  <span
                    className="kb-badge kb-badge-info"
                    title={`共扫描到 ${scan.files.length} 个支持文件，其中 ${newFilesCount} 个尚未收录`}
                  >
                    可收录 {newFilesCount} 个文件
                  </span>
                  {scan.duplicateCount > 0 && (
                    <span className="kb-badge kb-badge-ok">已收录跳过 {scan.duplicateCount} 个</span>
                  )}
                  {scan.skippedUnsupported > 0 && (
                    <span className="kb-badge kb-badge-muted">忽略不支持 {scan.skippedUnsupported} 个</span>
                  )}
                  {scan.skippedTooLarge > 0 && (
                    <span className="kb-badge kb-badge-warn">超大跳过 {scan.skippedTooLarge} 个</span>
                  )}
                  {scan.truncated && (
                    <span className="kb-badge kb-badge-warn">已达单次扫描上限，部分文件未完整列出</span>
                  )}
                </div>
              </>
            )}
          </div>

          <button
            type="button"
            className="kb-btn kb-btn-sm"
            disabled={isRunning}
            onClick={onClose}
            aria-label="关闭弹窗"
          >
            关闭
          </button>
        </div>

        {/* Error banner */}
        {error && (
          <div className="kb-banner kb-banner-error !mb-3" role="alert">
            <span>{error}</span>
          </div>
        )}

        {/* Loading state */}
        {loading ? (
          <div className="kb-empty !py-10">
            <div className="mb-2 flex items-center justify-center gap-2">
              <span className="kb-pulse-dot" />
              <span className="text-sm font-semibold" style={{ color: 'var(--kb-text-heading)' }}>
                正在扫描目录文件并校验去重…
              </span>
            </div>
            <div className="text-xs" style={{ color: 'var(--kb-text-muted)' }}>
              自动忽略隐藏目录、构建缓存、不支持格式与超大文件
            </div>
          </div>
        ) : scan ? (
          <div className="flex min-h-0 flex-1 flex-col gap-3">
            {/* Config bar */}
            <div className="kb-dir-config-bar">
              <div className="flex flex-wrap items-center gap-3">
                <label className="flex items-center gap-1.5 text-xs" style={{ color: 'var(--kb-text-secondary)' }}>
                  <span className="shrink-0">目标空间</span>
                  <select
                    className="kb-select"
                    value={preferredSpace}
                    disabled={controlsDisabled}
                    onChange={(e) => setPreferredSpace(e.target.value)}
                  >
                    <option value="">自动由 AI 归类（默认）</option>
                    {spaces.map((sp) => (
                      <option key={sp.name} value={sp.name}>
                        {sp.name}
                        {sp.defaultPrivacy === 'private' ? ' (私密)' : ''}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="flex items-center gap-1.5 text-xs" style={{ color: 'var(--kb-text-secondary)' }}>
                  <span className="shrink-0">文件收录方式</span>
                  <select
                    className="kb-select"
                    value={fileIngestMode}
                    disabled={controlsDisabled}
                    onChange={(e) => {
                      userTouchedModeRef.current = true
                      setFileIngestMode(e.target.value as KbFileIngestMode)
                    }}
                  >
                    <option value="link">引用源文件（推荐）</option>
                    <option value="copy">归档副本到 assets/</option>
                  </select>
                </label>

                <label
                  className="flex cursor-pointer items-center gap-1.5 text-xs"
                  style={{ color: 'var(--kb-text-secondary)' }}
                >
                  <input
                    type="checkbox"
                    checked={skipDuplicates}
                    disabled={controlsDisabled}
                    onChange={(e) => setSkipDuplicates(e.target.checked)}
                    className="h-3.5 w-3.5 accent-sky-500"
                  />
                  <span>跳过已收录重复文件</span>
                </label>
              </div>
            </div>

            {/* Live progress bar while running */}
            {isRunning && (
              <div className="kb-banner kb-banner-info !mb-0 flex-col !items-stretch">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-semibold">
                  <span className="flex items-center gap-2">
                    <span className="kb-pulse-dot" />
                    <span>
                      正在批量收录：{progress ? `${progress.processed} / ${progress.total}` : '准备中…'}（{progressPct}%）
                    </span>
                  </span>
                  <span>
                    成功 {progress?.succeeded ?? 0} · 跳过 {progress?.skipped ?? 0} · 失败 {progress?.failed ?? 0}
                  </span>
                </div>
                <div className="kb-bar-track">
                  <div
                    className="kb-bar-fill"
                    style={{ width: `${progressPct}%`, background: 'var(--kb-sky)' }}
                  />
                </div>
                {progress?.currentFile && (
                  <div
                    className="truncate font-mono text-[11px]"
                    style={{ color: 'var(--kb-text-secondary)' }}
                    title={progress.currentFile}
                  >
                    当前处理：{progress.currentFile}
                  </div>
                )}
              </div>
            )}

            {/* Completion summary */}
            {result && (
              <div
                className={`kb-banner !mb-0 flex-col !items-stretch ${
                  result.failed > 0 ? 'kb-banner-warn' : 'kb-banner-success'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold">
                    批量收录完成：成功 {result.succeeded} 条 · 跳过 {result.skipped} 条 · 失败 {result.failed} 条
                  </span>
                  {failedItems.length > 0 && (
                    <button
                      type="button"
                      className="kb-btn kb-btn-sm"
                      onClick={() => setShowFailedDetails((prev) => !prev)}
                    >
                      {showFailedDetails ? '收起失败详情' : `展开失败详情（${failedItems.length}）`}
                    </button>
                  )}
                </div>

                {failedItems.length > 0 && showFailedDetails && (
                  <div className="mt-2 flex max-h-[150px] flex-col gap-1.5 overflow-y-auto pr-1">
                    {failedItems.map((item) => (
                      <div key={item.path} className="kb-row !px-3 !py-2">
                        <div
                          className="font-mono text-[11px] break-all"
                          style={{ color: 'var(--kb-text-heading)' }}
                        >
                          {item.path}
                        </div>
                        {item.error && (
                          <div className="mt-0.5 text-[11px]" style={{ color: 'var(--kb-red)' }}>
                            失败原因：{item.error}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Checklist toolbar */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  className="kb-btn kb-btn-sm"
                  disabled={controlsDisabled || newFilesCount === 0}
                  onClick={handleSelectNewOnly}
                >
                  全选新文件
                </button>
                <button
                  type="button"
                  className="kb-btn kb-btn-sm"
                  disabled={controlsDisabled || scan.files.length === 0}
                  onClick={handleSelectAll}
                >
                  全选全部
                </button>
                <button
                  type="button"
                  className="kb-btn kb-btn-sm"
                  disabled={controlsDisabled || selectedCount === 0}
                  onClick={handleClearSelection}
                >
                  清空选择
                </button>
              </div>
              <span className="text-xs" style={{ color: 'var(--kb-text-muted)' }}>
                已选 {selectedCount} / {scan.files.length} 个文件
              </span>
            </div>

            {/* Scrollable file checklist */}
            {scan.files.length === 0 ? (
              <div className="kb-empty !py-8">
                未在该目录中发现可收录的支持文件（文档、代码、Markdown 或图片）。
              </div>
            ) : (
              <div className="kb-dir-file-list">
                {scan.files.map((item) => {
                  const checked = selectedPaths.has(item.path)
                  const extLabel = item.ext ? item.ext.replace(/^\./, '').toUpperCase() : 'FILE'
                  return (
                    <div
                      key={item.path}
                      className={`kb-dir-file-row ${item.alreadyIngested ? 'is-duplicate' : ''}`}
                    >
                      <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={controlsDisabled}
                          onChange={() => handleToggleFile(item.path)}
                          className="h-3.5 w-3.5 shrink-0 accent-sky-500"
                        />
                        <span
                          className="min-w-0 flex-1 truncate font-mono text-xs"
                          style={{ color: 'var(--kb-text-heading)' }}
                          title={item.relativePath}
                        >
                          {item.relativePath}
                        </span>
                      </label>

                      <div className="flex shrink-0 items-center gap-1.5">
                        <span className="text-[11px]" style={{ color: 'var(--kb-text-subtle)' }}>
                          {formatBytes(item.size)}
                        </span>
                        <span className={`kb-badge ${item.isImage ? 'kb-badge-info' : 'kb-badge-muted'}`}>
                          {item.isImage ? `图片 ${extLabel}` : extLabel}
                        </span>
                        {item.alreadyIngested &&
                          (item.existingPath ? (
                            <button
                              type="button"
                              className="kb-badge kb-badge-ok cursor-pointer hover:brightness-110"
                              title={`点击打开已收录笔记：${item.existingPath}`}
                              onClick={() => void onOpenEntry(item.existingPath!)}
                            >
                              已收录
                            </button>
                          ) : (
                            <span className="kb-badge kb-badge-ok">已收录</span>
                          ))}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}

            {/* Footer */}
            <div
              className="flex flex-wrap items-center justify-between gap-2 border-t pt-3"
              style={{ borderColor: 'var(--kb-border)' }}
            >
              <span className="text-[11px]" style={{ color: 'var(--kb-text-subtle)' }}>
                {result
                  ? '知识库列表与索引状态已自动刷新'
                  : isRunning
                    ? '请等待批量收录完成…'
                    : '批量收录将自动静默写入并触发增量索引，可在「收录记录」查看全部文件位置'}
              </span>

              <div className="flex items-center gap-2">
                {result ? (
                  <button type="button" className="kb-btn kb-btn-primary" onClick={onClose}>
                    完成并关闭
                  </button>
                ) : (
                  <>
                    <button type="button" className="kb-btn" disabled={isRunning} onClick={onClose}>
                      取消
                    </button>
                    <button
                      type="button"
                      className="kb-btn kb-btn-primary"
                      disabled={isRunning || selectedCount === 0}
                      onClick={() => void handleSubmit()}
                    >
                      {isRunning ? '批量收录中…' : `开始批量收录（${selectedCount}）`}
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div className="flex justify-end pt-2">
            <button type="button" className="kb-btn" onClick={onClose}>
              关闭
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
