import { useEffect, useState } from 'react'
import type {
  AssistantCreateSessionInput,
  AssistantSessionWorkspaceAccessMode
} from '@doujiao/plugin-sdk'

interface NewSessionModalProps {
  open: boolean
  initialWorkspaceDir?: string
  recentDirs: string[]
  onPickWorkspaceDir: () => Promise<{ canceled: boolean; dirPath?: string; error?: string }>
  onConfirm: (input: AssistantCreateSessionInput) => Promise<void> | void
  onClose: () => void
}

function getDirBasename(dirPath: string): string {
  const cleaned = dirPath.replace(/[\\/]+$/, '')
  const parts = cleaned.split(/[\\/]/)
  return parts[parts.length - 1] || cleaned
}

export function NewSessionModal(props: NewSessionModalProps) {
  const [workspaceDir, setWorkspaceDir] = useState('')
  const [workspaceAccessMode, setWorkspaceAccessMode] =
    useState<AssistantSessionWorkspaceAccessMode>('approval')
  const [picking, setPicking] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!props.open) return
    setWorkspaceDir(props.initialWorkspaceDir?.trim() ?? '')
    setWorkspaceAccessMode('approval')
    setPicking(false)
    setSubmitting(false)
    setError(null)
  }, [props.open, props.initialWorkspaceDir])

  useEffect(() => {
    if (!props.open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        props.onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [props.open, submitting, props.onClose])

  if (!props.open) return null

  const normalizedSelected = workspaceDir.trim().replace(/[\\/]+$/, '').toLowerCase()

  const handlePick = async () => {
    setPicking(true)
    setError(null)
    try {
      const res = await props.onPickWorkspaceDir()
      if (res.error) {
        setError(res.error)
      } else if (!res.canceled && res.dirPath) {
        setWorkspaceDir(res.dirPath)
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : '选择工作目录失败')
    } finally {
      setPicking(false)
    }
  }

  const handleCreate = async () => {
    if (submitting) return
    setSubmitting(true)
    setError(null)
    try {
      const trimmedDir = workspaceDir.trim()
      await props.onConfirm(
        trimmedDir
          ? {
              workspaceDir: trimmedDir,
              workspaceAccessMode
            }
          : {}
      )
      props.onClose()
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : '创建会话失败')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      className="aa-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="aa-new-session-title"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) props.onClose()
      }}
    >
      <div className="aa-modal space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 id="aa-new-session-title" className="text-sm font-bold aa-text-heading">
              新建对话
            </h3>
            <p className="mt-1 text-xs aa-text-muted">
              可选择绑定本地工作目录，或在无目录模式下直接开始普通对话。
            </p>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={props.onClose}
            className="aa-btn aa-btn-sm aa-btn-ghost"
            aria-label="关闭弹窗"
          >
            关闭
          </button>
        </div>

        {/* 工作目录选择 */}
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold aa-text-secondary">工作目录（可选）</span>
            {workspaceDir.trim() && (
              <button
                type="button"
                onClick={() => {
                  setWorkspaceDir('')
                  setWorkspaceAccessMode('approval')
                  setError(null)
                }}
                className="aa-btn aa-btn-sm aa-btn-ghost"
              >
                清除绑定
              </button>
            )}
          </div>

          <div className="aa-dir-picker-box flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2.5">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <svg
                className="h-4 w-4 shrink-0 aa-text-primary"
                viewBox="0 0 20 20"
                fill="currentColor"
                aria-hidden="true"
              >
                <path d="M2 5.5A2.5 2.5 0 0 1 4.5 3h3.086a1.5 1.5 0 0 1 1.06.44l.915.914A.5.5 0 0 0 9.914 4.5H15.5A2.5 2.5 0 0 1 18 7v7.5a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 2 14.5v-9Z" />
              </svg>
              {workspaceDir.trim() ? (
                <span
                  className="truncate text-xs font-medium aa-text-heading"
                  title={workspaceDir.trim()}
                >
                  {workspaceDir.trim()}
                </span>
              ) : (
                <span className="text-xs aa-text-subtle">未绑定工作目录（普通对话）</span>
              )}
            </div>
            <button
              type="button"
              disabled={picking || submitting}
              onClick={() => void handlePick()}
              className="aa-btn aa-btn-sm"
            >
              {picking ? '选择中...' : workspaceDir.trim() ? '更换目录' : '选择文件夹...'}
            </button>
          </div>

          {props.recentDirs.length > 0 && (
            <div className="space-y-1.5 pt-0.5">
              <div className="text-[11px] aa-text-subtle">常用 / 已授权目录：</div>
              <div className="flex flex-wrap gap-1.5">
                {props.recentDirs.map((dir) => {
                  const active =
                    dir.trim().replace(/[\\/]+$/, '').toLowerCase() === normalizedSelected
                  return (
                    <button
                      key={dir}
                      type="button"
                      title={dir}
                      onClick={() => {
                        setWorkspaceDir(dir)
                        setError(null)
                      }}
                      className={`aa-dir-chip ${active ? 'aa-dir-chip-active' : ''}`}
                    >
                      <span>{getDirBasename(dir)}</span>
                    </button>
                  )
                })}
              </div>
            </div>
          )}
        </div>

        {/* 工作目录权限模式 */}
        {workspaceDir.trim() ? (
          <div className="space-y-2">
            <div className="text-xs font-semibold aa-text-secondary">工作目录权限模式</div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <button
                type="button"
                onClick={() => setWorkspaceAccessMode('approval')}
                className={`aa-perm-card ${workspaceAccessMode === 'approval' ? 'aa-perm-card-active' : ''}`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold aa-text-heading">标准确认</span>
                  <span className="aa-badge aa-badge-muted">默认</span>
                </div>
                <p className="mt-1 text-[11px] leading-relaxed aa-text-muted">
                  只读操作自动执行；文件写入、删除或命令/脚本运行前仍需手动确认。
                </p>
              </button>

              <button
                type="button"
                onClick={() => setWorkspaceAccessMode('full-access')}
                className={`aa-perm-card ${workspaceAccessMode === 'full-access' ? 'aa-perm-card-active' : ''}`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold aa-text-heading">完全访问权限</span>
                  <span className="aa-badge aa-badge-warn">免确认</span>
                </div>
                <p className="mt-1 text-[11px] leading-relaxed aa-text-muted">
                  工作目录内的读写、整理、下载与命令/脚本自动放行，无需手动点击授权；目录外与系统受保护路径仍受保护。
                </p>
              </button>
            </div>
          </div>
        ) : (
          <div className="aa-subcard rounded-xl px-3 py-2 text-[11px] leading-relaxed aa-text-subtle">
            未绑定工作目录时使用普通对话模式；绑定目录后可选择「完全访问权限」，目录内操作无需每次手动点击授权。
          </div>
        )}

        {error && <div className="aa-banner-danger rounded-xl px-3 py-2 text-xs">{error}</div>}

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            disabled={submitting}
            onClick={props.onClose}
            className="aa-btn aa-btn-sm"
          >
            取消
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={() => void handleCreate()}
            className="aa-btn aa-btn-sm aa-btn-primary"
          >
            {submitting ? '创建中...' : '创建对话'}
          </button>
        </div>
      </div>
    </div>
  )
}
