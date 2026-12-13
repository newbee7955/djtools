import React, { useEffect, useId, useRef, useState } from 'react'
import type { KbAgentReview, KbAgentTask, KbPrivacy } from '@doujiao/plugin-sdk'
import { AGENT_KIND_LABELS, canPublishAgentClaim, type AgentReviewDraft } from '../utils/agent-sessions'
import { formatDateTime } from '../utils/format'

const CLAIM_LABELS = { decision: '用户决策', fact: '观察事实', unverified: '未核实' }
const EVIDENCE_LABELS = { user: '用户', assistant: '助手', tool: '工具结果' }

export function AgentSessionReview({ draft, disabled, onApprove, onDiscard }: {
  draft: AgentReviewDraft
  disabled: boolean
  onApprove: (review: KbAgentReview, claimId: string, approved: boolean) => void
  onDiscard: () => void
}) {
  const { review, approved } = draft
  const canPublish = review.claims.some(canPublishAgentClaim)
  return (
    <section className="kb-agent-review kb-agent-flow" aria-label="结论与证据">
      {review.warnings.length > 0 && (
        <ul className="kb-agent-warnings">
          {review.warnings.map((warning, index) => <li key={index}>{warning}</li>)}
        </ul>
      )}
      {review.claims.length === 0 && <p className="kb-card-desc">本版本没有候选结论。</p>}
      {review.claims.map((claim) => {
        const eligible = canPublishAgentClaim(claim)
        const at = formatDateTime(claim.at)
        return (
          <div className="kb-agent-claim kb-agent-flow" key={claim.id}>
            <div className="kb-agent-actions">
              <span className={`kb-badge ${eligible ? 'kb-badge-info' : 'kb-badge-warn'}`}>{CLAIM_LABELS[claim.kind]}</span>
              {at && <span className="kb-agent-meta">{at}</span>}
            </div>
            <p className="kb-agent-excerpt">{claim.text}</p>
            {claim.evidence.length > 0 && (
              <ul className="kb-agent-evidence">
                {claim.evidence.map((evidence) => (
                  <li key={evidence.id}>
                    <div className="kb-agent-meta">
                      {EVIDENCE_LABELS[evidence.role]}{evidence.at && ` · ${formatDateTime(evidence.at)}`}
                    </div>
                    <blockquote className="kb-agent-excerpt">{evidence.text}</blockquote>
                  </li>
                ))}
              </ul>
            )}
            {Boolean(claim.reviewNotes?.length) && (
              <ul className="kb-agent-warnings kb-agent-meta">
                {claim.reviewNotes?.map((note, index) => <li key={index}>{note}</li>)}
              </ul>
            )}
            {eligible ? (
              <label className="kb-agent-check">
                <input type="checkbox" checked={approved.has(claim.id)} disabled={disabled}
                  onChange={(event) => onApprove(review, claim.id, event.currentTarget.checked)} />
                已核实这条结论，选中入库
              </label>
            ) : (
              <p className="kb-agent-meta">
                {claim.blockedReason || (claim.evidence.length === 0 ? '缺少证据，无法入库' : '尚未核实，无法入库')}
              </p>
            )}
          </div>
        )
      })}
      <div className="kb-agent-actions">
        <button type="button" className="kb-btn kb-btn-sm" disabled={disabled} onClick={onDiscard}>
          {canPublish ? '本版本不收录' : '忽略本版本（无可收录内容）'}
        </button>
      </div>
    </section>
  )
}

type ConfirmationDetails =
  | { type: 'ai'; model: string; tasks: KbAgentTask[] }
  | { type: 'publish'; claimCount: number; tasks: KbAgentTask[]; privateOnly: boolean }

export function AgentSessionConfirmation({ details, modelCurrent, onClose, onConfirm }: {
  details: ConfirmationDetails
  modelCurrent: boolean
  onClose: () => void
  onConfirm: (privacy: KbPrivacy) => void
}) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const headingId = useId()
  const [allowAi, setAllowAi] = useState(false)
  const [privacy, setPrivacy] = useState<KbPrivacy>('private')
  const isAi = details.type === 'ai'
  const modelChanged = isAi && !modelCurrent
  const countBySource = new Map<KbAgentTask['kind'], number>()
  for (const { kind } of details.tasks) {
    countBySource.set(kind, (countBySource.get(kind) ?? 0) + 1)
  }
  const scope = Array.from(countBySource, ([kind, count]) => `${AGENT_KIND_LABELS[kind]} ${count} 个`).join(' · ')

  useEffect(() => {
    const dialog = dialogRef.current
    dialog?.showModal()
    return () => dialog?.close()
  }, [])

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={headingId}
      className="kb-agent-dialog"
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
    >
      <form className="kb-agent-flow" onSubmit={(event) => {
        event.preventDefault()
        if (isAi && (!allowAi || modelChanged)) return
        onConfirm(privacy)
      }}>
        <h2 className="kb-card-title" id={headingId}>{isAi ? '确认使用配置的模型' : '确认入库'}</h2>
        {details.type === 'ai' ? (
          <>
            <p className="kb-card-desc">模型 {details.model}</p>
            <p className="kb-card-desc">
              所选会话的必要对话和证据会在本机筛选、脱敏后发送至此模型。宿主会排除检测到的敏感内容。
            </p>
            <label className="kb-agent-check">
              <input type="checkbox" checked={allowAi} onChange={(event) => setAllowAi(event.currentTarget.checked)} />
              同意为这批会话发送脱敏内容
            </label>
            {modelChanged && <p role="alert" className="kb-card-desc">模型配置已变化，请关闭后重新确认。</p>}
          </>
        ) : (
          <>
            <p className="kb-card-desc">将入库 {details.claimCount} 条已勾选的结论。</p>
            <label className="kb-field">
              <span>入库隐私</span>
              <select className="kb-select" value={privacy}
                onChange={(event) => setPrivacy(event.currentTarget.value as KbPrivacy)}>
                <option value="private">私密（默认）</option>
                <option value="normal" disabled={details.privateOnly}>普通</option>
              </select>
            </label>
            {details.privateOnly && <p className="kb-card-desc">本批包含仅允许私密入库的会话。</p>}
            {privacy === 'normal' && <p className="kb-card-desc">普通条目可能用于知识库 AI 功能。</p>}
          </>
        )}
        <details>
          <summary className="kb-section-title">本批次 · {details.tasks.length} 个会话</summary>
          <ul className="kb-agent-dialog-list">
            {details.tasks.map((task) => (
              <li key={task.key}>{AGENT_KIND_LABELS[task.kind]} · {task.title}</li>
            ))}
          </ul>
        </details>
        <p className="kb-card-desc">{scope}</p>
        <div className="kb-agent-actions justify-end">
          <button type="button" className="kb-btn" onClick={onClose}>返回</button>
          <button type="submit" className="kb-btn kb-btn-primary" disabled={isAi && (!allowAi || modelChanged)}>
            {isAi ? '确认并开始解析' : '确认入库'}
          </button>
        </div>
      </form>
    </dialog>
  )
}
