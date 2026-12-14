import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  KbAgentApi,
  KbAgentIgnore,
  KbAgentIngestion,
  KbAgentMode,
  KbAgentProgress,
  KbAgentPublish,
  KbAgentRef,
  KbAgentReview,
  KbAgentSnapshot,
  KbAgentTask,
  KbPrivacy
} from '@doujiao/plugin-sdk'
import {
  AGENT_BATCH_LIMIT,
  AGENT_KIND_LABELS,
  agentBatches,
  agentProjects,
  agentRef,
  agentTaskOutcome,
  filterAgentTasks,
  getAgentPublishItems,
  isAgentPending,
  isAgentReprocessable,
  reconcileAgentSelection,
  toggleAgentPage,
  type AgentReviewDraft,
  type AgentTaskFilters
} from '../utils/agent-sessions'
import { formatDateTime } from '../utils/format'
import { AGENT_STATE_META, AgentSessionFilters, AgentSessionSources } from './AgentSessionControls'
import { AgentSessionConfirmation, AgentSessionReview } from './AgentSessionReview'

const PAGE_SIZE = 20
const OUTCOME_LABELS = { published: '已入库', summary: '仅摘要', empty: '无有效知识', skipped: '已跳过' }
const ACTION_LABELS = {
  load: '加载会话清单',
  scan: '扫描会话来源',
  settings: '保存扫描设置',
  source: '更新来源目录',
  parse: '解析会话',
  review: '读取会话摘要',
  publish: '写入知识库',
  undo: '撤销自动入库',
  ignore: '更新会话处理状态'
}
const STAGE_LABELS: Record<NonNullable<KbAgentProgress['stage']>, string> = {
  prepare: '准备会话',
  filter: '筛选对话片段',
  extract: '提炼候选',
  synthesize: '生成摘要',
  verify: '独立复核',
  save: '保存处理结果',
  complete: '会话处理完成'
}
type Action = keyof typeof ACTION_LABELS
type ConfirmAction =
  | { type: 'ai'; tasks: KbAgentTask[]; model: string; modelToken: string }
  | { type: 'publish'; tasks: KbAgentTask[]; claimCount: number; items: KbAgentPublish[]; privateOnly: boolean }
  | { type: 'undo'; tasks: [KbAgentTask] }

export function AgentSessionsTab({ api, active, onPublished }: {
  api?: KbAgentApi
  active: boolean
  onPublished: () => void
}) {
  const [snapshot, setSnapshot] = useState<KbAgentSnapshot | null>(null)
  const [filters, setFilters] = useState<AgentTaskFilters>({ includeChildren: false })
  const [page, setPage] = useState(1)
  const [selected, setSelected] = useState<Map<string, KbAgentRef>>(() => new Map())
  const [drafts, setDrafts] = useState<Map<string, AgentReviewDraft>>(() => new Map())
  const [opened, setOpened] = useState<KbAgentRef | null>(null)
  const [confirmation, setConfirmation] = useState<ConfirmAction | null>(null)
  const [busy, setBusy] = useState<Action | null>(null)
  const [progress, setProgress] = useState<KbAgentProgress | null>(null)
  const [canceling, setCanceling] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const actionRef = useRef<Action | null>(null)
  const stopped = useRef(false)
  const batchDone = useRef(0)
  const [batchStatus, setBatchStatus] = useState<{ index: number; count: number; offset: number; total: number; size: number }>()
  const [progressAt, setProgressAt] = useState(0)
  const [startedAt, setStartedAt] = useState(0)
  const [now, setNow] = useState(0)

  const receiveSnapshot = useCallback((next: KbAgentSnapshot) => {
    setSnapshot(next)
    setSelected((prev) => reconcileAgentSelection(prev, next.tasks))
    setDrafts((prev) => new Map(next.tasks.flatMap((task) => {
      const draft = prev.get(task.key)
      return task.state === 'review' && draft?.review.revision === task.revision ? [[task.key, draft] as const] : []
    })))
  }, [])

  const run = useCallback(async (action: Action, operation: () => Promise<void>) => {
    if (actionRef.current) return
    actionRef.current = action
    stopped.current = false
    setBusy(action)
    setError('')
    setNotice('')
    setProgress(null)
    const start = Date.now()
    setStartedAt(start)
    setProgressAt(start)
    setNow(start)
    try {
      await operation()
    } catch (err) {
      setError(`${ACTION_LABELS[action]}失败。${err instanceof Error ? err.message : String(err)}`)
    } finally {
      actionRef.current = null
      setBatchStatus(undefined)
      setBusy(null)
      setCanceling(false)
    }
  }, [])

  const load = useCallback(() => {
    if (!api) return
    void run('load', async () => receiveSnapshot(await api.list()))
  }, [api, receiveSnapshot, run])

  useEffect(() => {
    if (active) load()
    else setConfirmation(null)
  }, [active, load])

  useEffect(() => {
    if (!busy) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [busy])

  useEffect(() => {
    if (!api) return
    return api.onProgress((event) => {
      if (actionRef.current === event.action) {
        batchDone.current = event.done
        setProgress(event)
        setProgressAt(Date.now())
      }
      if (active && event.action === 'scan' && event.done >= event.total && !actionRef.current) load()
    })
  }, [active, api, load])

  const filtered = useMemo(() => filterAgentTasks(snapshot?.tasks ?? [], filters), [snapshot, filters])
  const projects = useMemo(() => agentProjects(snapshot?.tasks ?? [], filters), [snapshot, filters])
  const reviews = useMemo(() => filterAgentTasks(snapshot?.tasks ?? [], { ...filters, state: 'review' }), [snapshot, filters])
  const publishItems = useMemo(() => getAgentPublishItems(reviews, drafts), [reviews, drafts])
  const reprocessing = filters.state === 'done' || filters.state === 'done-unpublished'
  const isSelectable = reprocessing ? isAgentReprocessable : isAgentPending
  const selectable = filtered.filter(isSelectable)
  const checkedTasks = selectable.filter(task => selected.has(task.key))
  const claimCount = publishItems.reduce((count, item) => count + item.claimIds.length, 0)
  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
  const visiblePage = Math.min(page, pageCount)
  const pageTasks = filtered.slice((visiblePage - 1) * PAGE_SIZE, visiblePage * PAGE_SIZE)
  const pageSelectable = pageTasks.filter(isSelectable)
  const pageSelected = pageSelectable.filter((task) => selected.has(task.key)).length
  const reviewCount = reviews.length
  const isCancelable = busy === 'parse' || busy === 'scan' || busy === 'publish'
  const progressTitle = progress?.key ? snapshot?.tasks.find(task => task.key === progress.key)?.title : undefined
  const progressDone = (batchStatus?.offset ?? 0) + (progress?.done ?? 0)
  const progressTotal = batchStatus?.total ?? progress?.total ?? 0
  const doneCount = filterAgentTasks(snapshot?.tasks ?? [], { ...filters, state: 'done' }).length
  const modelCurrent = confirmation?.type !== 'ai' ||
    (confirmation.model === snapshot?.model && confirmation.modelToken === snapshot?.modelToken)

  if (!api) {
    return <div className="kb-card kb-empty">当前宿主版本未提供 AI 会话接口。升级豆角后即可使用。</div>
  }

  const apply = (action: Action, operation: () => Promise<KbAgentSnapshot>, message?: string) => {
    void run(action, async () => {
      receiveSnapshot(await operation())
      if (message) setNotice(message)
    })
  }

  const ignore = (refs: KbAgentRef[], mode: KbAgentIgnore) => {
    apply('ignore', () => api.ignore(refs.map(agentRef), mode), mode === 'restore' ? '已恢复会话。' : '已更新忽略状态。')
  }

  const runBatches = <T extends KbAgentRef,>(action: 'parse' | 'publish', items: T[], send: (batch: T[]) => Promise<KbAgentSnapshot>) => {
    if (!items.length) return
    void run(action, async () => {
      const batches = agentBatches(items)
      const warnings = new Set<string>()
      const outcomes = { autoPublished: 0, published: 0, summary: 0, empty: 0, skipped: 0, review: 0, failed: 0 }
      const priorAutoCounts = new Map(snapshot?.tasks.map(task => [task.key, task.autoPublishedCount ?? 0]))
      for (const [index, batch] of batches.entries()) {
        if (stopped.current) break
        setBatchStatus({ index: index + 1, count: batches.length, offset: index * AGENT_BATCH_LIMIT, total: items.length, size: batch.length })
        batchDone.current = 0
        setProgress(null)
        setProgressAt(Date.now())
        const next = await send(batch)
        next.warnings.forEach(warning => warnings.add(warning))
        receiveSnapshot({ ...next, warnings: [...warnings] })
        if (action === 'publish') {
          onPublished()
          continue
        }
        const processed = stopped.current ? batch.slice(0, batchDone.current) : batch
        const refs = new Map(processed.map(task => [task.key, task.revision]))
        let newlyPublished = 0
        for (const task of next.tasks) {
          if (refs.get(task.key) !== task.revision) continue
          const outcome = agentTaskOutcome(task)
          if (outcome) outcomes[outcome]++
          if (task.state === 'review' || task.state === 'failed') outcomes[task.state]++
          newlyPublished += Math.max(0, (task.autoPublishedCount ?? 0) - (priorAutoCounts.get(task.key) ?? 0))
        }
        outcomes.autoPublished += newlyPublished
        if (newlyPublished) onPublished()
      }
      if (action === 'publish') {
        setNotice(stopped.current ? '批次已停止，请核对会话状态。' : '入库批次已结束。请查看会话状态和提示。')
      } else {
        setNotice(`${stopped.current ? '解析已停止' : '解析批次已结束'}。自动私密入库 ${outcomes.autoPublished} 条 · 已入库 ${outcomes.published} 个会话 · 仅摘要 ${outcomes.summary} 个 · 无有效知识 ${outcomes.empty} 个 · 已跳过 ${outcomes.skipped} 个 · 待审核 ${outcomes.review} 个 · 待重试 ${outcomes.failed} 个`)
      }
    })
  }

  const parse = (tasks: KbAgentTask[], mode: KbAgentMode, modelToken?: string, includeDocs = false, ingestion: KbAgentIngestion = 'auto') => {
    const eligible = mode === 'ai' ? tasks.filter(task => isAgentPending(task) || task.state === 'review' || isAgentReprocessable(task))
      : tasks.filter(isAgentPending)
    runBatches('parse', eligible, async batch => {
      const refresh = batch.filter(task => task.state === 'review' || task.state === 'done')
      const result = await api.parse(batch.map(task => ({
        ...agentRef(task),
        ...((task.state === 'review' || task.state === 'done') && { reanalyze: true as const }),
        ...(includeDocs && { includeDesignDocs: true as const }),
        ...(mode === 'ai' && { ingestion })
      })), mode, modelToken)
      if (refresh.length) {
        setOpened(null)
        setDrafts(prev => {
          const next = new Map(prev)
          refresh.forEach(task => next.delete(task.key))
          return next
        })
        setSelected(prev => {
          const next = new Map(prev)
          refresh.forEach(task => next.delete(task.key))
          return next
        })
      }
      return result
    })
  }

  const startAi = (tasks: KbAgentTask[]) => {
    if (!snapshot?.model || !snapshot.modelToken || !tasks.length) return
    setConfirmation({ type: 'ai', model: snapshot.model, modelToken: snapshot.modelToken, tasks })
  }

  const startPublish = () => {
    if (!snapshot || !publishItems.length) return
    const keys = new Set(publishItems.map(({ key }) => key))
    setConfirmation({
      type: 'publish',
      tasks: snapshot.tasks.filter((task) => keys.has(task.key)),
      claimCount,
      items: publishItems,
      privateOnly: publishItems.some(({ key }) => drafts.get(key)?.review.privateOnly === true)
    })
  }

  const confirm = (privacy: KbPrivacy, includeDocs: boolean, ingestion: KbAgentIngestion) => {
    if (!confirmation || !snapshot) return
    setConfirmation(null)
    const current = new Map(snapshot.tasks.map((task) => [task.key, task]))
    if (confirmation.tasks.some((task) => {
      const now = current.get(task.key)
      return now?.revision !== task.revision || now.state !== task.state
        || (confirmation.type === 'ai' && task.state === 'done' && !isAgentReprocessable(now))
    })) {
      setError('本批次的会话清单已变化，请重新核对勾选。')
      return
    }
    if (confirmation.type === 'ai') {
      if (modelCurrent) parse(confirmation.tasks, 'ai', confirmation.modelToken, includeDocs, ingestion)
    } else if (confirmation.type === 'undo') {
      void run('undo', async () => {
        if (typeof api.undo !== 'function') throw new Error('当前宿主版本未提供撤销接口。')
        const task = confirmation.tasks[0]
        const next = await api.undo(agentRef(task))
        setDrafts(prev => {
          const updated = new Map(prev)
          updated.delete(task.key)
          return updated
        })
        setOpened(null)
        receiveSnapshot(next)
        onPublished()
        setNotice('已撤销当前版本的自动入库。')
      })
    } else {
      runBatches('publish', confirmation.items, batch => api.publish(batch, confirmation.privateOnly ? 'private' : privacy))
    }
  }

  const stop = async () => {
    if (canceling) return
    stopped.current = true
    setCanceling(true)
    setError('')
    try {
      await api.cancel()
      if (actionRef.current) setNotice('已请求取消，正在等待当前操作退出。')
    } catch (err) {
      setError(`取消失败。${err instanceof Error ? err.message : String(err)}`)
      setCanceling(false)
    }
  }

  const openReview = (task: KbAgentTask) => {
    if (opened?.key === task.key && opened.revision === task.revision) {
      setOpened(null)
      return
    }
    const reference = agentRef(task)
    setOpened(reference)
    if (drafts.get(task.key)?.review.revision === task.revision) return
    void run('review', async () => {
      try {
        const review = await api.review(reference)
        if (review.revision !== reference.revision || review.key !== reference.key) throw new Error('会话已变化，请重新扫描。')
        setDrafts((prev) => new Map(prev).set(task.key, { review, approved: new Set() }))
      } catch (err) {
        setOpened(null)
        throw err
      }
    })
  }

  const approve = (review: KbAgentReview, claimId: string, checked: boolean) => {
    setDrafts((prev) => {
      const draft = prev.get(review.key)
      if (!draft || draft.review !== review) return prev
      const approved = new Set(draft.approved)
      if (checked) approved.add(claimId)
      else approved.delete(claimId)
      return new Map(prev).set(review.key, { review, approved })
    })
  }

  const changeFilters = (next: AgentTaskFilters) => {
    setSelected(prev => reconcileAgentSelection(prev, filterAgentTasks(snapshot?.tasks ?? [], next)))
    setFilters(next)
    setPage(1)
  }

  return (
    <section aria-label="AI 会话" className="kb-agent-page">
      {busy && (
        <div className="kb-banner kb-banner-info kb-agent-operation">
          <div className="kb-agent-topline">
            <span role="status">
              正在{ACTION_LABELS[busy]}
              {batchStatus && ` · 第 ${batchStatus.index}/${batchStatus.count} 批`}
              {progressTotal > 0 && ` · 累计 ${progressDone}/${progressTotal}`}
              {batchStatus && ` · 本批 ${progress?.done ?? 0}/${batchStatus.size}`}
            </span>
            {isCancelable && <button type="button" className="kb-btn kb-btn-sm kb-btn-danger" disabled={canceling}
              onClick={() => void stop()}>{canceling ? '正在取消…' : '取消'}</button>}
          </div>
          {busy === 'parse' && <div className="kb-agent-actions">
            {progressTitle && <strong>{progressTitle}</strong>}
            <span role="status">{progress?.stage ? STAGE_LABELS[progress.stage] : '等待解析开始'}</span>
            {Boolean(progress?.parts) && <span>分段 {progress?.part ?? 0}/{progress?.parts}</span>}
            {Boolean(progress?.request) && <span>模型请求 {progress?.request}</span>}
            {Boolean(progress?.receivedChars) && <span>已接收 {progress?.receivedChars} 字符</span>}
          </div>}
          <div className="kb-agent-meta">
            已耗时 {Math.max(0, Math.floor((now - startedAt) / 1000))} 秒
            {busy === 'parse' && ` · 等待更新 ${Math.max(0, Math.floor((now - progressAt) / 1000))} 秒`}
          </div>
          <progress className="kb-agent-progress" aria-label={ACTION_LABELS[busy]}
            max={progressTotal || 1} value={progressTotal ? progressDone : undefined} />
        </div>
      )}
      <div className="kb-card kb-agent-flow">
        <div className="kb-agent-topline">
          <div>
            <h2>AI 会话</h2>
            <p className="kb-card-desc">扫描本地会话，选择生成摘要或写入知识库。</p>
          </div>
          <button type="button" className="kb-btn" disabled={Boolean(busy)}
            onClick={() => apply('scan', () => api.scan(), '已更新会话清单。')}>
            重新扫描
          </button>
        </div>
        {snapshot && <AgentSessionSources snapshot={snapshot} disabled={Boolean(busy)}
          onSettings={(input) => apply('settings', () => api.settings(input))}
          onChooseRoot={(kind, mode) => apply('source', () => api.chooseRoot(kind, mode))} />}
      </div>

      {error && <div role="alert" className="kb-banner kb-banner-error">
        <span>{error}</span>
        {busy === null && <button type="button" className="kb-btn kb-btn-sm" onClick={load}>刷新清单</button>}
      </div>}
      {notice && <div role="status" className="kb-banner kb-banner-info"><span>{notice}</span></div>}
      {snapshot && snapshot.warnings.length > 0 && (
        <div className="kb-banner kb-banner-warn" role="status">
          <ul className="kb-agent-warnings">
            {snapshot.warnings.map((warning, index) => <li key={index}>{warning}</li>)}
          </ul>
        </div>
      )}

      {snapshot && (
        <div className="kb-card kb-agent-flow">
          <AgentSessionFilters filters={filters} projects={projects} lastScan={snapshot.lastScan} onChange={changeFilters} />
          <div className="kb-agent-topline">
            <div className="kb-agent-actions">
              {pageSelectable.length > 0 && <label className="kb-agent-check">
                <input type="checkbox" checked={pageSelected === pageSelectable.length} disabled={Boolean(busy)}
                  ref={(node) => { if (node) node.indeterminate = pageSelected > 0 && pageSelected < pageSelectable.length }}
                  onChange={(event) => {
                    const checked = event.currentTarget.checked
                    setSelected((prev) => toggleAgentPage(prev, pageSelectable, checked))
                  }} />
                {reprocessing ? '选择本页未入库会话' : '选择本页待处理'}
              </label>}
              {selectable.length > 0 && <label className="kb-agent-check">
                <input type="checkbox" checked={checkedTasks.length === selectable.length} disabled={Boolean(busy)}
                  ref={node => { if (node) node.indeterminate = checkedTasks.length > 0 && checkedTasks.length < selectable.length }}
                  onChange={event => {
                    const checked = event.currentTarget.checked
                    setSelected(prev => toggleAgentPage(prev, selectable, checked))
                  }} />
                全选筛选结果中的{reprocessing ? '未入库' : '待处理'}会话（跨页 {selectable.length}）
              </label>}
              <span className="kb-agent-meta">{filtered.length} 个匹配会话</span>
            </div>
            <div className="kb-agent-actions">
              {reviewCount > 0 && filters.state !== 'review' && <button type="button" className="kb-btn kb-btn-sm"
                onClick={() => changeFilters({ ...filters, state: 'review' })}>查看待审核 · {reviewCount}</button>}
              {doneCount > 0 && filters.state !== 'done' && <button type="button" className="kb-btn kb-btn-sm"
                onClick={() => changeFilters({ ...filters, state: 'done' })}>查看已完成 · {doneCount}</button>}
            </div>
          </div>

          {pageTasks.length === 0 && <div className="kb-empty kb-agent-empty">
            {snapshot.enabled.length === 0 && snapshot.tasks.length === 0 ? '请在来源设置中启用至少一个来源。' : '当前筛选下没有会话。'}
          </div>}
          {pageTasks.map((task) => {
            const meta = AGENT_STATE_META[task.state]
            const outcome = agentTaskOutcome(task)
            const reviewOpen = opened?.key === task.key && opened.revision === task.revision
            const draft = reviewOpen ? drafts.get(task.key) : undefined
            return (
              <article key={task.key} className="kb-row kb-agent-flow">
                <div className="kb-agent-topline">
                  {isSelectable(task) ? (
                    <label className="kb-agent-check kb-agent-title">
                      <input type="checkbox" checked={selected.has(task.key)} disabled={Boolean(busy)}
                        onChange={(event) => {
                          const checked = event.currentTarget.checked
                          setSelected((prev) => toggleAgentPage(prev, [task], checked))
                        }} />
                      <span>{task.title}</span>
                    </label>
                  ) : <h3 className="kb-agent-title">{task.title}</h3>}
                  <div className="kb-agent-actions">
                    <span className="kb-badge kb-badge-muted">{AGENT_KIND_LABELS[task.kind]}</span>
                    <span className={`kb-badge ${outcome && outcome !== 'published' ? 'kb-badge-muted' : meta.badge}`}>
                      {outcome === 'published' && task.publishedCount !== undefined
                        ? `已入库 ${task.publishedCount} 条` : outcome ? OUTCOME_LABELS[outcome] : meta.label}
                    </span>
                    {task.archived && <span className="kb-badge kb-badge-muted">已归档</span>}
                    {task.parentId && <span className="kb-badge kb-badge-muted">子会话</span>}
                  </div>
                </div>
                <div className="kb-agent-meta kb-agent-actions">
                  <span className="kb-agent-path">项目 {task.project ?? '未归属项目'}</span>
                  {task.startedAt && <span>开始 {formatDateTime(task.startedAt)}</span>}
                  {task.updatedAt && <span>最后活动 {formatDateTime(task.updatedAt)}</span>}
                  {outcome !== 'published' && Boolean(task.publishedCount) && <span>已入库 {task.publishedCount} 条</span>}
                  {Boolean(task.autoPublishedCount) && <span>自动私密入库 {task.autoPublishedCount} 条</span>}
                </div>
                {task.projectPath && <div className="kb-agent-meta kb-agent-path">{task.projectPaths?.join(' · ') || task.projectPath}</div>}
                {task.conversationId && <details className="kb-agent-meta">
                  <summary>会话详情</summary>
                  <div className="kb-agent-path">会话 UUID · <code>{task.conversationId}</code></div>
                </details>}
                {task.reason && <p className="kb-card-desc">{task.reason}</p>}
                <div className="kb-agent-actions">
                  {task.state === 'review' && <button type="button" className="kb-btn kb-btn-sm" aria-expanded={reviewOpen}
                    disabled={Boolean(busy)} onClick={() => openReview(task)}>{reviewOpen ? '收起结论' : '核对结论'}</button>}
                  {task.state === 'done' && <button type="button" className="kb-btn kb-btn-sm" aria-expanded={reviewOpen}
                    disabled={Boolean(busy)} onClick={() => openReview(task)}>{reviewOpen ? '收起摘要' : '查看摘要'}</button>}
                  {Boolean(task.autoPublishedCount) && typeof api.undo === 'function' &&
                    <button type="button" className="kb-btn kb-btn-sm" disabled={Boolean(busy)}
                      onClick={() => setConfirmation({ type: 'undo', tasks: [task] })}>撤销自动入库</button>}
                  {(task.state === 'review' || isAgentReprocessable(task)) && snapshot.model && snapshot.modelToken &&
                    <button type="button" className="kb-btn kb-btn-sm" disabled={Boolean(busy) || draft?.review.privateOnly}
                      onClick={() => startAi([task])}>用模型重新分析</button>}
                  {task.state === 'ignored' ? (
                    <button type="button" className="kb-btn kb-btn-sm" disabled={Boolean(busy)} onClick={() => ignore([task], 'restore')}>
                      恢复处理
                    </button>
                  ) : (isAgentPending(task) || task.state === 'review') && (
                    <details className="kb-agent-row-options">
                      <summary className="kb-agent-meta">忽略选项</summary>
                      <div className="kb-agent-actions">
                        <button type="button" className="kb-btn kb-btn-sm" disabled={Boolean(busy)} onClick={() => ignore([task], 'revision')}>仅忽略此版本</button>
                        <button type="button" className="kb-btn kb-btn-sm" disabled={Boolean(busy)} onClick={() => ignore([task], 'always')}>始终忽略此会话</button>
                      </div>
                    </details>
                  )}
                </div>
                {draft && <AgentSessionReview draft={draft} readOnly={task.state !== 'review'} disabled={Boolean(busy)} onApprove={approve}
                  onDiscard={() => ignore([task], 'revision')} />}
              </article>
            )
          })}

          {pageCount > 1 && <nav className="kb-agent-topline" aria-label="会话分页">
            <span className="kb-agent-meta">第 {visiblePage} / {pageCount} 页</span>
            <div className="kb-agent-actions">
              <button type="button" className="kb-btn kb-btn-sm" disabled={visiblePage === 1} onClick={() => setPage(visiblePage - 1)}>上一页</button>
              <button type="button" className="kb-btn kb-btn-sm" disabled={visiblePage === pageCount} onClick={() => setPage(visiblePage + 1)}>下一页</button>
            </div>
          </nav>}

          {(checkedTasks.length > 0 || claimCount > 0) && <div className="kb-agent-batch kb-agent-flow">
            {checkedTasks.length > 0 && <div className="kb-agent-topline">
              <div className="kb-agent-actions">
                <span className="kb-agent-meta" role="status">已选 {checkedTasks.length} 个会话</span>
                <button type="button" className="kb-btn kb-btn-sm" disabled={Boolean(busy)} onClick={() => setSelected(new Map())}>清空会话选择</button>
              </div>
              <div className="kb-agent-actions">
                {!reprocessing && <button type="button" className="kb-btn kb-btn-sm kb-btn-primary" disabled={Boolean(busy)}
                  onClick={() => parse(checkedTasks, 'local')}>本地解析</button>}
                <button type="button" className="kb-btn kb-btn-sm" disabled={Boolean(busy) || !snapshot.model || !snapshot.modelToken}
                  onClick={() => startAi(checkedTasks)}>{reprocessing ? '批量用模型重新处理' : '使用配置模型'}</button>
              </div>
              {!snapshot.model && <span className="kb-agent-meta">请先在知识库设置中开启 AI 处理，并在应用设置中配置对话模型。</span>}
              {snapshot.model && !snapshot.modelToken && <span className="kb-agent-meta">当前模型配置无法确认，请刷新会话清单。</span>}
            </div>}
            {claimCount > 0 && <div className="kb-agent-topline">
              <span className="kb-agent-meta" role="status">已核实并勾选 {claimCount} 条结论 · {publishItems.length} 个会话</span>
              <div className="kb-agent-actions">
                <button type="button" className="kb-btn kb-btn-sm" disabled={Boolean(busy)} onClick={() => {
                  setDrafts((prev) => new Map(Array.from(prev, ([key, draft]) => [key, { ...draft, approved: new Set<string>() }])))
                }}>清空结论选择</button>
                <button type="button" className="kb-btn kb-btn-sm kb-btn-primary" disabled={Boolean(busy)}
                  onClick={startPublish}>批量入库</button>
              </div>
            </div>}
            {(checkedTasks.length > AGENT_BATCH_LIMIT || publishItems.length > AGENT_BATCH_LIMIT) && (
              <p className="kb-card-desc">将自动分批处理，每批最多 {AGENT_BATCH_LIMIT} 个会话，可中途取消。</p>
            )}
          </div>}
        </div>
      )}

      {active && confirmation && <AgentSessionConfirmation details={confirmation} modelCurrent={modelCurrent}
        onClose={() => setConfirmation(null)} onConfirm={confirm} />}
    </section>
  )
}
