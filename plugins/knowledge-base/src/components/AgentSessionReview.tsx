import React, { useEffect, useId, useRef, useState } from 'react'
import type { KbAgentReview, KbAgentTask, KbPrivacy } from '@doujiao/plugin-sdk'
import { AGENT_KIND_LABELS, canPublishAgentClaim, type AgentReviewDraft } from '../utils/agent-sessions'
import { formatDateTime } from '../utils/format'

const CLAIM_LABELS = { decision: '用户决策', fact: '观察事实', proposal: '设计方案（实施状态未核实）', unverified: '待核实' }
const EVIDENCE_LABELS = { user: '用户', assistant: '助手', tool: '工具结果', document: '设计文档（修改时间）' }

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
      {review.claims.length === 0 && <p className="kb-card-desc">没有通过证据检查的候选。可用模型重新分析，或导入原始文档。</p>}
      {review.claims.map((claim) => {
        const eligible = canPublishAgentClaim(claim)
        const at = formatDateTime(claim.at)
        return (
          <div className="kb-agent-claim kb-agent-flow" key={claim.id}>
            <div className="kb-agent-actions">
              <span className={`kb-badge ${eligible ? 'kb-badge-info' : 'kb-badge-warn'}`}>{CLAIM_LABELS[claim.kind]}</span>
              {claim.modelReviewed && <span className="kb-agent-meta">已由模型复核</span>}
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
          {canPublish ? '本版本不收录' : '暂不收录，忽略本版本'}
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
  onConfirm: (privacy: KbPrivacy, includeDocs: boolean) => void
}) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const headingId = useId()
  const [allowAi, setAllowAi] = useState(false)
  const [includeDocs, setIncludeDocs] = useState(false)
  const documentTask = details.type === 'ai' && details.tasks.length === 1 ? details.tasks[0] : undefined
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
        onConfirm(privacy, isAi && includeDocs)
      }}>
        <h2 className="kb-card-title" id={headingId}>{isAi ? '确认使用配置的模型' : '确认入库'}</h2>
        {details.type === 'ai' ? (
          <>
            <p className="kb-card-desc">模型 {details.model}</p>
            <p className="kb-card-desc">
              所选会话的必要对话和证据会在本机筛选、脱敏后发送至此模型。宿主会排除检测到的敏感内容。
            </p>
            <p className="kb-card-desc">
              模型先提炼知识，再独立复核候选与原始证据。有候选时至少调用两次，长会话可能分段计费。最终由你勾选入库。
            </p>
            {details.tasks.some(task => task.state === 'review') && <p className="kb-card-desc">
              重新分析会读取完整的可用对话，成功后替换旧候选，请重新勾选。
            </p>}
            {documentTask?.projectPath && !documentTask.projectPaths?.length && documentTask.kind !== 'chatgpt' &&
              <label className="kb-agent-check kb-agent-path">
                <input type="checkbox" checked={includeDocs} onChange={event => {
                  setIncludeDocs(event.currentTarget.checked)
                  setAllowAi(false)
                }} />
                同时读取并发送助手明确引用的设计文档（脱敏后，最多 3 份，每份不超过 1 MiB）。长文档分段发送，可能增加模型费用。超出总长度的文档会整份跳过并提示，会话继续解析。
                {documentTask.projectPath}/docs/design/*.md
              </label>}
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
