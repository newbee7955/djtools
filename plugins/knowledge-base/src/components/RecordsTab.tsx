import React, { useState } from 'react'
import type { KbJobRecord, KbPendingEntry } from '@doujiao/plugin-sdk'
import {
  ENTRY_TYPE_LABELS,
  JOB_STATE_META,
  SOURCE_TYPE_LABELS,
  formatDateTime,
  isJobUndoable
} from '../utils/format'

interface RecordsTabProps {
  pendingEntries: KbPendingEntry[]
  jobs: KbJobRecord[]
  busy: boolean
  onRefresh: () => Promise<void>
  onCaptureClipboard: () => Promise<void>
  onCaptureScreenshot: () => Promise<void>
  onReprocessEntry: (relativePath: string) => Promise<void>
  onUndoJob: (jobId: string) => Promise<void>
  onOpenEntry: (relativePath: string, heading?: string) => Promise<void>
}

export function RecordsTab({
  pendingEntries,
  jobs,
  busy,
  onRefresh,
  onCaptureClipboard,
  onCaptureScreenshot,
  onReprocessEntry,
  onUndoJob,
  onOpenEntry
}: RecordsTabProps) {
  const [reprocessingPath, setReprocessingPath] = useState<string | null>(null)
  const [undoingJobId, setUndoingJobId] = useState<string | null>(null)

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
            <button className="kb-btn" disabled={busy} onClick={() => void onRefresh()}>
              刷新列表
            </button>
          </div>
        </div>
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
          <div className="flex flex-col gap-2.5">
            {pendingEntries.map((entry) => {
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
                          {ENTRY_TYPE_LABELS[entry.type] || entry.type}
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
        )}
      </div>

      {/* 最近收录记录与 24h 撤销 */}
      <div className="kb-card">
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h2 className="!mb-0">最近收录记录</h2>
            <span className="kb-badge kb-badge-muted">{jobs.length} 条</span>
          </div>
          <span className="text-xs" style={{ color: 'var(--kb-text-muted)' }}>
            已保存条目支持 24 小时内一键撤销（移入回收站）
          </span>
        </div>

        {jobs.length === 0 ? (
          <div className="kb-empty !py-6">暂无收录历史记录。</div>
        ) : (
          <div className="flex flex-col gap-2">
            {jobs.map((job) => {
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
                        <span className={`kb-badge ${stateMeta.badgeClass}`}>{stateMeta.label}</span>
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
        )}
      </div>
    </div>
  )
}
