import { useEffect, useMemo, useRef, useState } from 'react'
import type {
  AssistantKernelMessage,
  AssistantRunRecord,
  AssistantSessionRecord,
  AssistantSessionSummary,
  AssistantStatus,
  AssistantToolCallLogEntry
} from '@doujiao/plugin-sdk'
import { ArtifactsBar } from './ArtifactsBar'
import { MarkdownContent } from './MarkdownContent'

interface ChatViewProps {
  status: AssistantStatus | null
  sessions: AssistantSessionSummary[]
  activeSession: AssistantSessionRecord | null
  activeRun: AssistantRunRecord | null
  liveText: string
  liveReasoning: string
  liveShellOutput: string
  onSelectSession: (sessionId: string) => Promise<void>
  onCreateSession: () => Promise<void>
  onDeleteSession: (sessionId: string) => Promise<void>
  onSendMessage: (text: string) => Promise<void>
  onCancelRun: (runId: string) => Promise<void>
  onProbeToolCalling: () => Promise<void>
  onOpenArtifact: (runId: string, artifactId: string, mode: 'open' | 'reveal') => Promise<void>
  onUndoOrganize: (batchId: string) => Promise<void>
  onOpenPendingApproval?: () => void
  onSwitchToScenarios: () => void
}

interface DisplayToolItem {
  id: string
  toolName: string
  argsSummary: string
  status: AssistantToolCallLogEntry['status']
  outputSummary?: string
  errorMessage?: string
  durationMs?: number
}

interface ChatTurn {
  key: string
  userMessage?: AssistantKernelMessage
  toolCalls: DisplayToolItem[]
  reasonings: string[]
  finalAnswer?: AssistantKernelMessage
}

function summarizeArgsText(raw: string): string {
  const s = raw.trim()
  return s.length > 240 ? `${s.slice(0, 240)}...` : s
}

function unwrapToolPayload(raw: string): {
  status: 'succeeded' | 'failed' | 'denied'
  outputSummary?: string
  errorMessage?: string
} {
  let cleaned = raw.trim()
  const untrustedMatch = /^<untrusted_tool_output\b[^>]*>\n?(?:注意：[^\n]*\n)?([\s\S]*?)\n?<\/untrusted_tool_output>$/.exec(cleaned)
  if (untrustedMatch) {
    cleaned = untrustedMatch[1].trim()
  }

  if (cleaned.startsWith('{')) {
    try {
      const parsed = JSON.parse(cleaned) as Record<string, unknown>
      if (parsed && typeof parsed === 'object') {
        if (parsed.denied === true) {
          return {
            status: 'denied',
            errorMessage: typeof parsed.message === 'string' ? parsed.message : '操作未获批准'
          }
        }
        if (typeof parsed.errorCode === 'string' && parsed.errorCode) {
          return {
            status: 'failed',
            errorMessage: typeof parsed.message === 'string' ? parsed.message : parsed.errorCode
          }
        }
      }
    } catch {
      // Fallback to raw text summary
    }
  }

  return {
    status: 'succeeded',
    outputSummary: cleaned.length > 1500 ? `${cleaned.slice(0, 1500)}...` : cleaned
  }
}

function toDisplayToolFromRun(tc: AssistantToolCallLogEntry): DisplayToolItem {
  return {
    id: tc.id,
    toolName: tc.toolName,
    argsSummary: tc.argsSummary,
    status: tc.status,
    outputSummary: tc.outputSummary,
    errorMessage: tc.errorMessage,
    durationMs: tc.finishedAt && tc.startedAt ? Math.max(0, tc.finishedAt - tc.startedAt) : undefined
  }
}

function groupSessionTurns(
  messages: AssistantKernelMessage[],
  sessionRun: AssistantRunRecord | null
): ChatTurn[] {
  const turns: ChatTurn[] = []
  let current: ChatTurn | null = null

  const ensureTurn = (fallbackKey: string): ChatTurn => {
    if (!current) {
      current = {
        key: fallbackKey,
        toolCalls: [],
        reasonings: []
      }
      turns.push(current)
    }
    return current
  }

  for (const m of messages) {
    if (m.role === 'user') {
      current = {
        key: m.id,
        userMessage: m,
        toolCalls: [],
        reasonings: []
      }
      turns.push(current)
      continue
    }

    const turn = ensureTurn(m.id)

    if (m.role === 'assistant') {
      if (m.reasoning && m.reasoning.trim()) {
        turn.reasonings.push(m.reasoning.trim())
      }
      if (m.toolCalls && m.toolCalls.length > 0) {
        for (const tc of m.toolCalls) {
          turn.toolCalls.push({
            id: tc.id,
            toolName: tc.name,
            argsSummary: summarizeArgsText(tc.argumentsJson || '{}'),
            status: 'succeeded'
          })
        }
      } else if (m.content && m.content.trim()) {
        turn.finalAnswer = m
      }
      continue
    }

    if (m.role === 'tool') {
      const parsed = unwrapToolPayload(m.content || '')
      const target =
        (m.toolCallId ? turn.toolCalls.find((t) => t.id === m.toolCallId) : undefined) ??
        [...turn.toolCalls].reverse().find((t) => !m.toolName || t.toolName === m.toolName)

      if (target) {
        target.status = parsed.status
        target.outputSummary = parsed.outputSummary
        target.errorMessage = parsed.errorMessage
      } else {
        turn.toolCalls.push({
          id: m.toolCallId || m.id,
          toolName: m.toolName || 'tool',
          argsSummary: '{}',
          status: parsed.status,
          outputSummary: parsed.outputSummary,
          errorMessage: parsed.errorMessage
        })
      }
    }
  }

  if (sessionRun) {
    const runToolCalls = sessionRun.steps.flatMap((s) => s.toolCalls).map(toDisplayToolFromRun)
    const lastTurn = turns[turns.length - 1]
    if (!lastTurn) {
      if (runToolCalls.length > 0 || sessionRun.outputText || sessionRun.error || sessionRun.cancelReason) {
        turns.push({
          key: sessionRun.id,
          toolCalls: runToolCalls,
          reasonings: sessionRun.reasoningText ? [sessionRun.reasoningText] : []
        })
      }
    } else if (runToolCalls.length > 0) {
      if (lastTurn.toolCalls.length === 0) {
        lastTurn.toolCalls = runToolCalls
      } else {
        const byId = new Map(runToolCalls.map((item) => [item.id, item]))
        lastTurn.toolCalls = lastTurn.toolCalls.map((existing) => {
          const liveItem = byId.get(existing.id)
          if (!liveItem) return existing
          return {
            ...existing,
            status: liveItem.status,
            argsSummary: liveItem.argsSummary || existing.argsSummary,
            outputSummary: liveItem.outputSummary ?? existing.outputSummary,
            errorMessage: liveItem.errorMessage ?? existing.errorMessage,
            durationMs: liveItem.durationMs
          }
        })
      }
    }
  }

  return turns
}

function toolStatusMeta(status: DisplayToolItem['status']): { label: string; badgeClass: string } {
  switch (status) {
    case 'running':
      return { label: '执行中...', badgeClass: 'aa-badge-info' }
    case 'awaiting_approval':
      return { label: '待确认', badgeClass: 'aa-badge-warn' }
    case 'succeeded':
      return { label: '成功', badgeClass: 'aa-badge-ok' }
    case 'denied':
      return { label: '已拒绝', badgeClass: 'aa-badge-warn' }
    default:
      return { label: '失败', badgeClass: 'aa-badge-danger' }
  }
}

function summarizeTurnTools(tools: DisplayToolItem[]): string {
  const total = tools.length
  const ok = tools.filter((t) => t.status === 'succeeded').length
  const failed = tools.filter((t) => t.status === 'failed').length
  const denied = tools.filter((t) => t.status === 'denied').length
  const active = tools.filter((t) => t.status === 'running' || t.status === 'awaiting_approval').length

  const parts: string[] = []
  if (active > 0) parts.push(`${active} 进行中`)
  if (ok > 0) parts.push(`${ok} 成功`)
  if (failed > 0) parts.push(`${failed} 失败`)
  if (denied > 0) parts.push(`${denied} 已拒绝`)
  return `已调用 ${total} 个工具${parts.length > 0 ? `（${parts.join(' · ')}）` : ''}`
}

export function ChatView(props: ChatViewProps) {
  const [inputText, setInputText] = useState('')
  const [sending, setSending] = useState(false)
  const [probing, setProbing] = useState(false)
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({})
  const [processOpenByTurn, setProcessOpenByTurn] = useState<Record<string, boolean>>({})
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null)
  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const stickToBottomRef = useRef(true)

  const sessionActiveRun =
    props.activeRun &&
    props.activeSession &&
    props.activeRun.sessionId === props.activeSession.id
      ? props.activeRun
      : null

  const isRunning = Boolean(
    sessionActiveRun &&
      (sessionActiveRun.status === 'running' ||
        sessionActiveRun.status === 'queued' ||
        sessionActiveRun.status === 'awaiting_approval')
  )

  const turns = useMemo(
    () => groupSessionTurns(props.activeSession?.messages ?? [], sessionActiveRun),
    [props.activeSession?.messages, sessionActiveRun]
  )

  useEffect(() => {
    const el = scrollContainerRef.current
    if (!el || !stickToBottomRef.current) return
    el.scrollTop = el.scrollHeight
  }, [turns.length, props.liveText, props.liveReasoning, props.liveShellOutput, sessionActiveRun?.status, sessionActiveRun?.artifacts.length])

  const handleSend = async () => {
    const trimmed = inputText.trim()
    if (!trimmed || sending) return
    setSending(true)
    stickToBottomRef.current = true
    try {
      setInputText('')
      await props.onSendMessage(trimmed)
    } finally {
      setSending(false)
    }
  }

  const probe = props.status?.toolCallingProbe

  return (
    <div className="flex h-full min-h-0 flex-1 overflow-hidden">
      {/* 左侧会话历史栏 */}
      <aside className="aa-sidebar flex w-60 shrink-0 flex-col">
        <div className="flex items-center justify-between border-b border-[var(--aa-border)] p-3" style={{ borderBottom: '1px solid var(--aa-border)' }}>
          <span className="text-xs font-semibold aa-text-secondary">历史会话</span>
          <button
            type="button"
            onClick={() => void props.onCreateSession()}
            className="aa-btn aa-btn-sm aa-btn-primary"
          >
            + 新对话
          </button>
        </div>
        <div className="flex-1 space-y-1 overflow-y-auto p-2">
          {props.sessions.length === 0 ? (
            <div className="px-2 py-6 text-center text-xs aa-text-subtle">暂无对话记录</div>
          ) : (
            props.sessions.map((s) => {
              const selected = props.activeSession?.id === s.id
              return (
                <div
                  key={s.id}
                  className={`aa-list-item group flex items-center justify-between rounded-lg px-2.5 py-2 text-xs ${
                    selected ? 'aa-list-item-active font-medium' : ''
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => void props.onSelectSession(s.id)}
                    className="min-w-0 flex-1 truncate text-left"
                    style={{ background: 'transparent', border: 'none', color: 'inherit' }}
                  >
                    {s.title}
                  </button>
                  <button
                    type="button"
                    title="删除会话"
                    onClick={() => void props.onDeleteSession(s.id)}
                    className="ml-1 hidden rounded px-1 aa-text-muted hover:text-red-500 group-hover:inline"
                    style={{ background: 'transparent', border: 'none' }}
                  >
                    ×
                  </button>
                </div>
              )
            })
          )}
        </div>
      </aside>

      {/* 右侧主对话区 */}
      <section className="flex min-w-0 flex-1 flex-col">
        {/* 模型与工具能力提示条 */}
        <div className="aa-subbar flex flex-wrap items-center justify-between gap-2 px-4 py-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="aa-text-muted">当前模型：</span>
            <span className="font-medium aa-text-heading">
              {props.status?.activeProvider
                ? `${props.status.activeProvider.name} (${props.status.activeProvider.model})`
                : '未配置模型（请到宿主 AI 设置中配置）'}
            </span>
            {probe?.status === 'supported' && <span className="aa-badge aa-badge-ok">支持工具调用</span>}
            {probe?.status === 'unsupported' && (
              <span className="aa-badge aa-badge-warn">不支持工具调用（仅纯问答；固定流程办公场景仍可用）</span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={!props.status?.activeProvider || probing}
              onClick={async () => {
                setProbing(true)
                try {
                  await props.onProbeToolCalling()
                } finally {
                  setProbing(false)
                }
              }}
              className="aa-btn aa-btn-sm"
            >
              {probing ? '检测中...' : '重新检测工具能力'}
            </button>
          </div>
        </div>

        {/* 消息流 */}
        <div
          ref={scrollContainerRef}
          onScroll={(e) => {
            const el = e.currentTarget
            const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 100
            stickToBottomRef.current = nearBottom
          }}
          className="flex-1 space-y-5 overflow-y-auto p-4"
        >
          {!props.activeSession || turns.length === 0 ? (
            <div className="aa-card mx-auto max-w-2xl rounded-2xl p-6 text-center">
              <div className="text-base font-semibold aa-text-heading">豆角办公与排障智能助手</div>
              <p className="mt-1.5 text-xs leading-relaxed aa-text-muted">
                可直接用自然语言排查电脑卡顿/端口占用/网络代理，或进入「办公场景」一键跑通周报、会议纪要、Excel 统计、OCR 票据提取与文件整理。
              </p>
              <div className="mt-4 flex flex-wrap justify-center gap-2">
                {[
                  '帮我检查电脑内存和 C 盘空间，看看是什么占用了资源',
                  '查一下 8080 端口被哪个进程占用了',
                  '看看最近 24 小时系统事件日志有没有严重报错'
                ].map((sample) => (
                  <button
                    key={sample}
                    type="button"
                    onClick={() => setInputText(sample)}
                    className="aa-btn aa-btn-sm"
                  >
                    {sample}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={props.onSwitchToScenarios}
                  className="aa-btn aa-btn-sm aa-btn-soft"
                >
                  查看 7 个预制办公场景 →
                </button>
              </div>
            </div>
          ) : (
            turns.map((turn, idx) => {
              const isLastTurn = idx === turns.length - 1
              const isTurnRunning = isLastTurn && isRunning
              const isTurnAwaitingApproval = Boolean(isLastTurn && sessionActiveRun?.pendingApproval)

              const turnReasonings = [...turn.reasonings]
              if (isTurnRunning && props.liveReasoning && !turnReasonings.includes(props.liveReasoning)) {
                turnReasonings.push(props.liveReasoning)
              }

              const hasProcess =
                turn.toolCalls.length > 0 ||
                turnReasonings.length > 0 ||
                (isTurnRunning && Boolean(props.liveShellOutput))

              const defaultProcessOpen = isTurnRunning || isTurnAwaitingApproval
              const isProcessOpen =
                processOpenByTurn[turn.key] !== undefined ? processOpenByTurn[turn.key] : defaultProcessOpen

              const finalMarkdown = turn.finalAnswer?.content || (isTurnRunning ? props.liveText : '')
              const showRunError =
                isLastTurn &&
                sessionActiveRun &&
                !isTurnRunning &&
                !finalMarkdown &&
                (sessionActiveRun.status === 'failed' || sessionActiveRun.status === 'canceled')

              const showArtifacts =
                isLastTurn && sessionActiveRun && sessionActiveRun.artifacts && sessionActiveRun.artifacts.length > 0

              return (
                <div key={turn.key} className="space-y-3">
                  {/* 1. 用户提问 */}
                  {turn.userMessage && (
                    <div className="flex justify-end">
                      <div className="aa-bubble-user max-w-[85%] rounded-2xl px-4 py-2.5 text-sm leading-relaxed whitespace-pre-wrap break-words">
                        {turn.userMessage.content}
                      </div>
                    </div>
                  )}

                  {/* 2. 执行过程面板（思考过程 / 工具调用 / 实时输出）—— 始终位于最终回答上方 */}
                  {hasProcess && (
                    <div data-testid="turn-process-panel" className="aa-process-panel max-w-[92%]">
                      <button
                        type="button"
                        onClick={() =>
                          setProcessOpenByTurn((prev) => ({ ...prev, [turn.key]: !isProcessOpen }))
                        }
                        className="aa-process-summary"
                      >
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <span className="font-semibold aa-text-heading">
                            {isTurnAwaitingApproval
                              ? '⏳ 等待人工确认'
                              : isTurnRunning
                                ? '⚙️ 正在执行...'
                                : '🔧 执行过程'}
                          </span>
                          {turn.toolCalls.length > 0 ? (
                            <span className="aa-text-muted">{summarizeTurnTools(turn.toolCalls)}</span>
                          ) : (
                            <span className="aa-text-muted">包含模型思考过程</span>
                          )}
                          {isTurnAwaitingApproval && props.onOpenPendingApproval && (
                            <span
                              onClick={(e) => {
                                e.stopPropagation()
                                props.onOpenPendingApproval?.()
                              }}
                              className="aa-badge aa-badge-warn cursor-pointer"
                            >
                              查看审批弹窗
                            </span>
                          )}
                        </div>
                        <span className="shrink-0 text-[11px] aa-text-subtle">
                          {isProcessOpen ? '收起 ▴' : '展开详情 ▾'}
                        </span>
                      </button>

                      {isProcessOpen && (
                        <div
                          className="space-y-2.5 px-3 pb-3 pt-2"
                          style={{ borderTop: '1px solid var(--aa-border)' }}
                        >
                          {turnReasonings.length > 0 && (
                            <details className="aa-reasoning-box" open={isTurnRunning && !finalMarkdown}>
                              <summary className="cursor-pointer select-none font-medium aa-text-secondary">
                                {isTurnRunning && !finalMarkdown ? '思考中...' : '思考过程'}
                              </summary>
                              <pre className="mt-1.5 whitespace-pre-wrap font-sans leading-relaxed">
                                {turnReasonings.join('\n\n')}
                              </pre>
                            </details>
                          )}

                          {turn.toolCalls.length > 0 && (
                            <div className="space-y-1.5">
                              {turn.toolCalls.map((tc) => {
                                const open = Boolean(expandedTools[tc.id])
                                const meta = toolStatusMeta(tc.status)
                                return (
                                  <div key={tc.id} className="aa-tool-row">
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setExpandedTools((prev) => ({ ...prev, [tc.id]: !prev[tc.id] }))
                                      }
                                      className="aa-tool-row-btn"
                                    >
                                      <span className="flex min-w-0 items-center gap-2 font-medium aa-text-heading">
                                        <span className="truncate font-mono text-xs">{tc.toolName}</span>
                                        <span className={`aa-badge ${meta.badgeClass}`}>{meta.label}</span>
                                        {tc.durationMs !== undefined && (
                                          <span className="text-[11px] font-normal aa-text-subtle">
                                            {(tc.durationMs / 1000).toFixed(1)}s
                                          </span>
                                        )}
                                      </span>
                                      <span className="shrink-0 text-[11px] aa-text-subtle">
                                        {open ? '收起' : '详情'}
                                      </span>
                                    </button>
                                    {open && (
                                      <div
                                        className="space-y-1.5 px-3 pb-2.5 pt-2 text-[11px] aa-text-muted"
                                        style={{ borderTop: '1px solid var(--aa-border)' }}
                                      >
                                        <div className="break-all">
                                          <span className="font-semibold">参数：</span>
                                          <span className="font-mono">{tc.argsSummary}</span>
                                        </div>
                                        {tc.outputSummary && (
                                          <pre className="aa-code-box max-h-48 overflow-auto whitespace-pre-wrap text-[11px]">
                                            {tc.outputSummary}
                                          </pre>
                                        )}
                                        {tc.errorMessage && (
                                          <div className="aa-text-danger">错误：{tc.errorMessage}</div>
                                        )}
                                      </div>
                                    )}
                                  </div>
                                )
                              })}
                            </div>
                          )}

                          {isTurnRunning && props.liveShellOutput && (
                            <div className="aa-shell-stream p-3 font-mono text-xs">
                              <div className="mb-1 text-[11px] opacity-75">实时命令/任务输出</div>
                              <pre className="m-0 max-h-48 overflow-y-auto whitespace-pre-wrap">
                                {props.liveShellOutput}
                              </pre>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  {/* 3. 最终格式化 Markdown 回答（始终位于最下方） */}
                  {finalMarkdown ? (
                    <div
                      data-testid="assistant-final-answer"
                      className="aa-bubble-assistant max-w-[92%] rounded-2xl px-4 py-3.5"
                    >
                      <MarkdownContent content={finalMarkdown} />
                      {!isTurnRunning && (
                        <div
                          className="mt-3 flex items-center justify-end gap-2 pt-2"
                          style={{ borderTop: '1px solid var(--aa-border)' }}
                        >
                          <button
                            type="button"
                            onClick={() => {
                              void navigator.clipboard?.writeText(finalMarkdown).catch(() => {})
                              setCopiedMsgId(turn.key)
                              setTimeout(() => setCopiedMsgId(null), 1500)
                            }}
                            className="aa-btn aa-btn-sm aa-btn-ghost"
                          >
                            {copiedMsgId === turn.key ? '已复制结果' : '复制 Markdown'}
                          </button>
                        </div>
                      )}
                    </div>
                  ) : isTurnRunning ? (
                    <div
                      data-testid="assistant-final-answer"
                      className="aa-bubble-assistant inline-flex items-center gap-2 rounded-2xl px-4 py-2.5 text-xs aa-text-muted"
                    >
                      <span>
                        {isTurnAwaitingApproval
                          ? '已暂停，等待你在确认弹窗中作出决定...'
                          : '正在分析并生成结果...'}
                      </span>
                    </div>
                  ) : null}

                  {showRunError && sessionActiveRun && (
                    <div className="aa-banner-danger max-w-[92%] rounded-xl px-4 py-2.5 text-xs">
                      {sessionActiveRun.status === 'canceled'
                        ? `任务已停止：${sessionActiveRun.cancelReason || '用户取消'}`
                        : `执行失败：${sessionActiveRun.error || '未知错误'}`}
                    </div>
                  )}

                  {/* 4. 产出物快捷栏 */}
                  {showArtifacts && sessionActiveRun && (
                    <div className="max-w-[92%]">
                      <ArtifactsBar
                        runId={sessionActiveRun.id}
                        artifacts={sessionActiveRun.artifacts}
                        onOpenArtifact={props.onOpenArtifact}
                        onUndoOrganize={props.onUndoOrganize}
                      />
                    </div>
                  )}
                </div>
              )
            })
          )}
        </div>

        {/* 底部输入框 */}
        <div className="aa-composer p-3">
          <div className="flex items-end gap-2">
            <textarea
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  void handleSend()
                }
              }}
              placeholder="输入你的办公需求或电脑排障问题（Enter 发送，Shift+Enter 换行）..."
              rows={2}
              className="aa-textarea flex-1 resize-none rounded-xl px-3 py-2 text-sm"
            />
            {isRunning ? (
              <button
                type="button"
                onClick={() => sessionActiveRun && void props.onCancelRun(sessionActiveRun.id)}
                className="aa-btn aa-btn-danger-solid px-4 py-2.5"
              >
                停止
              </button>
            ) : (
              <button
                type="button"
                disabled={!inputText.trim() || sending}
                onClick={() => void handleSend()}
                className="aa-btn aa-btn-primary px-4 py-2.5"
              >
                发送
              </button>
            )}
          </div>
        </div>
      </section>
    </div>
  )
}
