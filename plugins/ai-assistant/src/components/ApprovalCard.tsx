import { useEffect, useState } from 'react'
import type { AssistantApprovalDecisionInput, AssistantPendingApprovalRequest } from '@doujiao/plugin-sdk'

interface ApprovalCardProps {
  approval: AssistantPendingApprovalRequest
  onDecision: (input: AssistantApprovalDecisionInput) => Promise<void>
}

export function ApprovalCard({ approval, onDecision }: ApprovalCardProps) {
  const [editedCommand, setEditedCommand] = useState(approval.editableCommand?.command ?? '')
  const [trustWrite, setTrustWrite] = useState(false)
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    setEditedCommand(approval.editableCommand?.command ?? '')
    setTrustWrite(false)
  }, [approval.id, approval.editableCommand?.command])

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

  return (
    <div
      data-testid="approval-card"
      className={`rounded-xl border p-4 shadow-sm ${
        isHigh
          ? 'border-red-500/70 bg-red-950/30 text-red-100'
          : 'border-amber-500/60 bg-amber-950/25 text-amber-50'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span
            className={`rounded-md px-2 py-0.5 text-xs font-semibold ${
              isHigh ? 'bg-red-500/30 text-red-200' : 'bg-amber-500/30 text-amber-200'
            }`}
          >
            {isHigh ? '高危操作确认' : '需要确认'}
          </span>
          <span className="text-sm font-medium">{approval.title}</span>
          <span className="text-xs opacity-70">({approval.toolName})</span>
        </div>
        <span className="text-xs opacity-70">
          到期：{new Date(approval.expiresAt).toLocaleString()}
        </span>
      </div>

      {approval.triggeredAfterUntrustedData && (
        <div className="mt-2 rounded-lg border border-yellow-500/50 bg-yellow-500/15 px-3 py-1.5 text-xs text-yellow-200">
          提示：此操作紧接在读取外部日志/文档/命令输出之后触发，请仔细核对命令与目标路径是否符合你的真实意图。
        </div>
      )}

      {approval.reasons.length > 0 && (
        <ul className="mt-2 list-disc space-y-0.5 pl-5 text-xs opacity-90">
          {approval.reasons.map((r, i) => (
            <li key={i}>{r}</li>
          ))}
        </ul>
      )}

      {approval.editableCommand ? (
        <div className="mt-3 space-y-1.5">
          <div className="flex items-center justify-between text-xs opacity-80">
            <span>Shell：{approval.editableCommand.shell}</span>
            <span>工作目录：{approval.editableCommand.cwd}</span>
          </div>
          <textarea
            aria-label="待审批命令"
            value={editedCommand}
            onChange={(e) => setEditedCommand(e.target.value)}
            rows={3}
            className="w-full rounded-lg border border-slate-700 bg-slate-950/90 p-2.5 font-mono text-xs text-slate-100 focus:border-sky-500 focus:outline-none"
          />
        </div>
      ) : (
        <pre className="mt-2 overflow-x-auto rounded-lg bg-slate-950/70 p-2.5 text-xs text-slate-200">
          {approval.summary}
        </pre>
      )}

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        {approval.allowSessionWriteTrust ? (
          <label className="flex cursor-pointer items-center gap-2 text-xs opacity-90">
            <input
              type="checkbox"
              checked={trustWrite}
              onChange={(e) => setTrustWrite(e.target.checked)}
              className="rounded border-slate-600"
            />
            本会话允许同类写入（{approval.toolName}）
          </label>
        ) : (
          <span className="text-xs opacity-70">
            {approval.editableCommand ? '编辑命令后允许会重新经过 AST 安全校验' : ''}
          </span>
        )}

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={submitting}
            onClick={() => void submit('deny')}
            className="rounded-lg border border-slate-600 bg-slate-800/80 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
          >
            拒绝
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={() => void submit('approve')}
            className={`rounded-lg px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50 ${
              isHigh ? 'bg-red-600 hover:bg-red-500' : 'bg-sky-600 hover:bg-sky-500'
            }`}
          >
            {submitting ? '提交中...' : '允许本次'}
          </button>
        </div>
      </div>
    </div>
  )
}
