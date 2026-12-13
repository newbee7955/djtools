import { useEffect, useState } from 'react'
import type { AssistantApprovalDecisionInput, AssistantPendingApprovalRequest } from '@doujiao/plugin-sdk'

interface ApprovalCardProps {
  approval: AssistantPendingApprovalRequest
  contextTitle?: string
  minimized?: boolean
  onToggleMinimize?: (minimized: boolean) => void
  onDecision: (input: AssistantApprovalDecisionInput) => Promise<void>
}

export function ApprovalCard({
  approval,
  contextTitle,
  minimized = false,
  onToggleMinimize,
  onDecision
}: ApprovalCardProps) {
  const [editedCommand, setEditedCommand] = useState(approval.editableCommand?.command ?? '')
  const [trustWrite, setTrustWrite] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [copiedCwd, setCopiedCwd] = useState(false)

  useEffect(() => {
    setEditedCommand(approval.editableCommand?.command ?? '')
    setTrustWrite(false)
    setCopiedCwd(false)
  }, [approval.id, approval.editableCommand?.command])

  useEffect(() => {
    if (minimized || !onToggleMinimize) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onToggleMinimize(true)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [minimized, onToggleMinimize])

  const isHigh = approval.riskLevel === 'high' || approval.riskLevel === 'blocked'

  const submit = async (decision: 'approve' | 'deny') => {
    setSubmitting(true)
    try {
      await onDecision({
        runId: approval.runId,
        approvalId: approval.id,
        decision,
        ...(approval.editableCommand && decision === 'approve' ? { editedCommand } : {}),
        ...(approval.allowSessionWriteTrust && decision === 'approve' ? { trustWriteInSession: trustWrite } : {})
      })
    } finally {
      setSubmitting(false)
    }
  }

  if (minimized) {
    return (
      <div
        data-testid="approval-dock"
        className={`aa-approval-dock ${isHigh ? 'aa-approval-dock-high' : ''}`}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span className={`aa-badge ${isHigh ? 'aa-badge-danger' : 'aa-badge-warn'}`}>
            {isHigh ? '高危确认' : '待确认'}
          </span>
          <span className="truncate font-semibold">{approval.title}</span>
          <span className="hidden truncate text-[11px] opacity-80 sm:inline">
            ({approval.toolName})
            {contextTitle ? ` · ${contextTitle}` : ''}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            disabled={submitting}
            onClick={() => void submit('deny')}
            className="aa-btn aa-btn-sm"
          >
            拒绝
          </button>
          <button
            type="button"
            onClick={() => onToggleMinimize?.(false)}
            className={`aa-btn aa-btn-sm ${isHigh ? 'aa-btn-danger-solid' : 'aa-btn-primary'}`}
          >
            打开确认弹窗
          </button>
        </div>
      </div>
    )
  }

  const content = (
    <div
      data-testid="approval-card"
      className={`aa-modal ${isHigh ? 'aa-modal-high' : 'aa-modal-warn'}`}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className={`aa-badge ${isHigh ? 'aa-badge-danger' : 'aa-badge-warn'}`}>
              {isHigh ? '⚠ 高危操作确认' : '🛡️ 需要确认'}
            </span>
            <h3 className="m-0 text-sm font-semibold aa-text-heading">{approval.title}</h3>
            <span className="aa-badge aa-badge-muted font-mono">{approval.toolName}</span>
          </div>
          {contextTitle && (
            <div className="mt-1 truncate text-[11px] aa-text-muted">来源任务：{contextTitle}</div>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <span className="text-[11px] aa-text-muted">
            到期：{new Date(approval.expiresAt).toLocaleString()}
          </span>
          {onToggleMinimize && (
            <button
              type="button"
              onClick={() => onToggleMinimize(true)}
              className="aa-btn aa-btn-sm aa-btn-ghost"
            >
              收起查看上下文
            </button>
          )}
        </div>
      </div>

      {approval.triggeredAfterUntrustedData && (
        <div className="aa-banner-warn mt-3 rounded-lg px-3 py-2 text-xs leading-relaxed">
          提示：此操作紧接在读取外部日志/文档/命令输出之后触发，请仔细核对命令与目标路径是否符合你的真实意图。
        </div>
      )}

      {approval.reasons.length > 0 && (
        <ul className="mt-3 list-disc space-y-0.5 pl-5 text-xs aa-text-secondary">
          {approval.reasons.map((r, i) => (
            <li key={i}>{r}</li>
          ))}
        </ul>
      )}

      {approval.editableCommand ? (
        <div className="mt-3 space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs aa-text-muted">
            <span>
              {approval.editableCommand.shell === 'python' ? '脚本类型：' : 'Shell：'}
              <strong className="aa-text-heading">
                {approval.editableCommand.shell === 'python' ? 'Python' : approval.editableCommand.shell}
              </strong>
            </span>
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="truncate font-mono text-[11px]" title={approval.editableCommand.cwd}>
                工作目录：{approval.editableCommand.cwd}
              </span>
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard?.writeText(approval.editableCommand?.cwd ?? '').catch(() => {})
                  setCopiedCwd(true)
                  setTimeout(() => setCopiedCwd(false), 1500)
                }}
                className="aa-md-copy-btn"
              >
                {copiedCwd ? '已复制' : '复制'}
              </button>
            </div>
          </div>
          <textarea
            aria-label={approval.editableCommand.shell === 'python' ? '待审批 Python 脚本' : '待审批命令'}
            value={editedCommand}
            onChange={(e) => setEditedCommand(e.target.value)}
            rows={approval.editableCommand.shell === 'python' ? 8 : 4}
            className="aa-textarea w-full rounded-lg p-2.5 font-mono text-xs leading-relaxed"
          />
        </div>
      ) : (
        <pre className="aa-code-box mt-3 max-h-48 overflow-auto whitespace-pre-wrap text-xs">
          {approval.summary}
        </pre>
      )}

      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 pt-3" style={{ borderTop: '1px solid var(--aa-border)' }}>
        {approval.allowSessionWriteTrust ? (
          <label className="flex cursor-pointer items-center gap-2 text-xs aa-text-secondary">
            <input
              type="checkbox"
              checked={trustWrite}
              onChange={(e) => setTrustWrite(e.target.checked)}
            />
            本会话允许同类写入（{approval.toolName}）
          </label>
        ) : (
          <span className="text-[11px] aa-text-muted">
            {approval.editableCommand
              ? approval.editableCommand.shell === 'python'
                ? '编辑脚本后允许会重新经过 Python AST 安全校验'
                : '编辑命令后允许会重新经过 AST 安全校验'
              : '确认后将继续执行下一步'}
          </span>
        )}

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={submitting}
            onClick={() => void submit('deny')}
            className="aa-btn"
          >
            拒绝
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={() => void submit('approve')}
            className={`aa-btn ${isHigh ? 'aa-btn-danger-solid' : 'aa-btn-primary'}`}
          >
            {submitting ? '提交中...' : '允许本次'}
          </button>
        </div>
      </div>
    </div>
  )

  return (
    <div
      className="aa-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={approval.title}
      onClick={() => onToggleMinimize?.(true)}
    >
      {content}
    </div>
  )
}
