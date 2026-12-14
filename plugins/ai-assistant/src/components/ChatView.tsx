import { useEffect, useMemo, useRef, useState } from 'react'
import type {
  AssistantCreateSessionInput,
  AssistantKernelMessage,
  AssistantRunRecord,
  AssistantSessionRecord,
  AssistantSessionSummary,
  AssistantSessionWorkspaceAccessMode,
  AssistantStatus,
  AssistantToolCallLogEntry,
  AssistantUpdateSessionInput
} from '@doujiao/plugin-sdk'
import { ArtifactsBar } from './ArtifactsBar'
import { MarkdownContent } from './MarkdownContent'
import { NewSessionModal } from './NewSessionModal'

interface ChatViewProps {
  status: AssistantStatus | null
  sessions: AssistantSessionSummary[]
  activeSession: AssistantSessionRecord | null
  activeRun: AssistantRunRecord | null
  liveText: string
  liveReasoning: string
  liveShellOutput: string
  onSelectSession: (sessionId: string) => Promise<void>
  onCreateSession: (input?: AssistantCreateSessionInput) => Promise<void>
  onPickWorkspaceDir: () => Promise<{ canceled: boolean; dirPath?: string; error?: string }>
  onUpdateSession: (input: AssistantUpdateSessionInput) => Promise<void>
  onDeleteSession: (sessionId: string) => Promise<void>
  onSendMessage: (text: string) => Promise<void>
  onCancelRun: (runId: string) => Promise<void>
  onProbeToolCalling: () => Promise<void>
  onOpenArtifact: (runId: string, artifactId: string, mode: 'open' | 'reveal') => Promise<void>
  onUndoOrganize: (batchId: string) => Promise<void>
  onOpenPendingApproval?: () => void
  onSwitchToScenarios: () => void
}

function normalizeDirKey(dir: string): string {
  return dir.trim().replace(/[\\/]+$/, '').toLowerCase()
}

function getDirBasename(dirPath: string): string {
  const cleaned = dirPath.trim().replace(/[\\/]+$/, '')
  const parts = cleaned.split(/[\\/]/)
  return parts[parts.length - 1] || cleaned
}

function formatSessionTime(ts: number): string {
  if (!ts || !Number.isFinite(ts)) return ''
  const now = new Date()
  const diffMs = Math.max(0, now.getTime() - ts)
  if (diffMs < 60_000) return '刚刚'
  if (diffMs < 3600_000) return `${Math.floor(diffMs / 60_000)} 分钟前`
  const d = new Date(ts)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  if (sameDay) return `${hh}:${mm}`
  const mon = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${mon}/${day} ${hh}:${mm}`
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
  const [newSessionOpen, setNewSessionOpen] = useState(false)
  const [newSessionInitialDir, setNewSessionInitialDir] = useState<string | undefined>(undefined)
  const [deleteTarget, setDeleteTarget] = useState<AssistantSessionSummary | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({})
  const [updatingMode, setUpdatingMode] = useState(false)
  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const stickToBottomRef = useRef(true)

  useEffect(() => {
    if (!deleteTarget) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !deleting) {
        setDeleteTarget(null)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [deleteTarget, deleting])

  const { workspaceGroups, flatSessions, recentDirs } = useMemo(() => {
    const groupMap = new Map<
      string,
      { key: string; dirPath: string; latestUpdatedAt: number; sessions: AssistantSessionSummary[] }
    >()
    const flat: AssistantSessionSummary[] = []

    const sortedAll = [...props.sessions].sort((a, b) => b.updatedAt - a.updatedAt)
    for (const s of sortedAll) {
      const ws = s.workspaceDir?.trim()
      if (!ws) {
        flat.push(s)
        continue
      }
      const key = normalizeDirKey(ws)
      const existing = groupMap.get(key)
      if (existing) {
        existing.sessions.push(s)
        if (s.updatedAt > existing.latestUpdatedAt) {
          existing.latestUpdatedAt = s.updatedAt
        }
      } else {
        groupMap.set(key, {
          key,
          dirPath: ws,
          latestUpdatedAt: s.updatedAt,
          sessions: [s]
        })
      }
    }

    const groups = Array.from(groupMap.values()).sort(
      (a, b) => b.latestUpdatedAt - a.latestUpdatedAt
    )

    const seenDir = new Set<string>()
    const recent: string[] = []
    for (const g of groups) {
      if (!seenDir.has(g.key)) {
        seenDir.add(g.key)
        recent.push(g.dirPath)
      }
    }
    for (const dir of props.status?.authorizedDirs ?? []) {
      const key = normalizeDirKey(dir)
      if (key && !seenDir.has(key)) {
        seenDir.add(key)
        recent.push(dir)
      }
    }

    return {
      workspaceGroups: groups,
      flatSessions: flat,
      recentDirs: recent.slice(0, 6)
    }
  }, [props.sessions, props.status?.authorizedDirs])

  const handleOpenNewSession = (initialDir?: string) => {
    setNewSessionInitialDir(initialDir)
    setNewSessionOpen(true)
  }

  const handleConfirmDelete = async () => {
    if (!deleteTarget || deleting) return
    setDeleting(true)
    try {
      await props.onDeleteSession(deleteTarget.id)
      setDeleteTarget(null)
    } finally {
      setDeleting(false)
    }
  }

  const handleToggleWorkspaceAccessMode = async (mode: AssistantSessionWorkspaceAccessMode) => {
    if (!props.activeSession?.workspaceDir || updatingMode) return
    const currentMode: AssistantSessionWorkspaceAccessMode =
      props.activeSession.workspaceAccessMode === 'full-access' ? 'full-access' : 'approval'
    if (currentMode === mode) return
    setUpdatingMode(true)
    try {
      await props.onUpdateSession({
        sessionId: props.activeSession.id,
        workspaceAccessMode: mode
      })
    } finally {
      setUpdatingMode(false)
    }
  }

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

  const renderSessionItem = (s: AssistantSessionSummary) => {
    const selected = props.activeSession?.id === s.id
    const isFullAccess = Boolean(s.workspaceDir && s.workspaceAccessMode === 'full-access')
    const msgLabel = s.messageCount > 0 ? `${s.messageCount} 条` : '空对话'
    return (
      <div
        key={s.id}
        data-testid={`session-item-${s.id}`}
        className={`aa-session-item group ${selected ? 'aa-session-item-active' : ''}`}
      >
        <button
          type="button"
          onClick={() => void props.onSelectSession(s.id)}
          title={s.title}
          className="aa-session-select-btn"
        >
          <div className="aa-session-title">{s.title}</div>
          <div className="aa-session-meta">
            <span>{formatSessionTime(s.updatedAt)}</span>
            <span aria-hidden="true">·</span>
            <span>{msgLabel}</span>
            {isFullAccess && (
              <span
                className="aa-badge-full-access"
                title="此会话已在工作目录下开启完全访问权限"
              >
                完全访问
              </span>
            )}
          </div>
        </button>
        <button
          type="button"
          aria-label="删除会话"
          title="删除会话"
          onClick={(e) => {
            e.stopPropagation()
            setDeleteTarget(s)
          }}
          className="aa-session-delete-btn"
        >
          <svg className="h-3.5 w-3.5" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
            <path
              fillRule="evenodd"
              d="M8.75 2.5a1.75 1.75 0 0 0-1.75 1.75V5H4.25a.75.75 0 0 0 0 1.5h.568l.677 9.48A2.25 2.25 0 0 0 7.74 18h4.52a2.25 2.25 0 0 0 2.245-2.02l.677-9.48h.568a.75.75 0 0 0 0-1.5H13v-.75A1.75 1.75 0 0 0 11.25 2.5h-2.5Zm2.75 2.5v-.75a.25.25 0 0 0-.25-.25h-2.5a.25.25 0 0 0-.25.25V5h3ZM7.012 15.873 6.323 6.5h7.354l-.689 9.373a.75.75 0 0 1-.748.627H7.76a.75.75 0 0 1-.748-.627Z"
              clipRule="evenodd"
            />
          </svg>
        </button>
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-1 overflow-hidden">
      {/* 左侧会话历史栏 */}
      <aside className="aa-sidebar aa-sidebar-panel flex shrink-0 flex-col">
        <div className="aa-sidebar-header flex items-center justify-between gap-2 px-3 py-2.5">
          <div className="flex items-center gap-1.5">
            <span className="text-xs font-semibold aa-text-heading">历史会话</span>
            {props.sessions.length > 0 && (
              <span className="aa-sidebar-count">{props.sessions.length}</span>
            )}
          </div>
          <button
            type="button"
            onClick={() => handleOpenNewSession(undefined)}
            className="aa-btn aa-btn-sm aa-btn-primary"
          >
            + 新对话
          </button>
        </div>

        <div className="aa-sidebar-scroll flex-1 overflow-y-auto p-2">
          {props.sessions.length === 0 ? (
            <div className="aa-sidebar-empty px-3 py-8 text-center">
              <div className="text-xs font-medium aa-text-secondary">暂无对话记录</div>
              <div className="mt-1 text-[11px] aa-text-subtle">
                点击右上角「+ 新对话」或直接发送消息
              </div>
            </div>
          ) : (
            <div className="space-y-2.5">
              {/* 按工作目录分组展示的会话 */}
              {workspaceGroups.length > 0 && (
                <div className="space-y-2" data-testid="workspace-session-groups">
                  {workspaceGroups.map((group) => {
                    const collapsed = Boolean(collapsedGroups[group.key])
                    return (
                      <div
                        key={group.key}
                        className="aa-ws-group"
                        data-testid={`ws-group-${group.key}`}
                      >
                        <div className="aa-ws-group-header">
                          <button
                            type="button"
                            onClick={() =>
                              setCollapsedGroups((prev) => ({
                                ...prev,
                                [group.key]: !prev[group.key]
                              }))
                            }
                            title={group.dirPath}
                            className="aa-ws-group-toggle"
                          >
                            <svg
                              className={`h-3 w-3 shrink-0 transition-transform ${collapsed ? '' : 'rotate-90'}`}
                              viewBox="0 0 20 20"
                              fill="currentColor"
                              aria-hidden="true"
                            >
                              <path
                                fillRule="evenodd"
                                d="M7.21 14.77a.75.75 0 0 1 .02-1.06L11.168 10 7.23 6.29a.75.75 0 1 1 1.04-1.08l4.5 4.25a.75.75 0 0 1 0 1.08l-4.5 4.25a.75.75 0 0 1-1.06-.02Z"
                                clipRule="evenodd"
                              />
                            </svg>
                            <svg
                              className="h-3.5 w-3.5 shrink-0 aa-text-primary"
                              viewBox="0 0 20 20"
                              fill="currentColor"
                              aria-hidden="true"
                            >
                              <path d="M2 5.5A2.5 2.5 0 0 1 4.5 3h3.086a1.5 1.5 0 0 1 1.06.44l.915.914A.5.5 0 0 0 9.914 4.5H15.5A2.5 2.5 0 0 1 18 7v7.5a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 2 14.5v-9Z" />
                            </svg>
                            <span className="min-w-0 flex-1 truncate font-semibold">
                              {getDirBasename(group.dirPath)}
                            </span>
                            <span className="aa-ws-group-count">{group.sessions.length}</span>
                          </button>
                          <button
                            type="button"
                            aria-label="在此工作目录新建对话"
                            title="在此工作目录新建对话"
                            onClick={() => handleOpenNewSession(group.dirPath)}
                            className="aa-ws-group-add"
                          >
                            +
                          </button>
                        </div>
                        {!collapsed && (
                          <div className="aa-ws-group-list">
                            {group.sessions.map((s) => renderSessionItem(s))}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}

              {/* 分隔线（同时存在目录分组与无目录会话时显示） */}
              {workspaceGroups.length > 0 && flatSessions.length > 0 && (
                <div className="aa-session-flat-divider" aria-hidden="true" />
              )}

              {/* 没有工作目录的会话直接平铺展示 */}
              {flatSessions.length > 0 && (
                <div className="space-y-1" data-testid="flat-session-list">
                  {flatSessions.map((s) => renderSessionItem(s))}
                </div>
              )}
            </div>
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

        {/* 当前会话工作目录与权限状态栏 */}
        {props.activeSession?.workspaceDir && (
          <div
            className="aa-workspace-bar flex flex-wrap items-center justify-between gap-2 px-4 py-1.5 text-xs"
            data-testid="active-workspace-bar"
          >
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <svg
                className="h-3.5 w-3.5 shrink-0 aa-text-primary"
                viewBox="0 0 20 20"
                fill="currentColor"
                aria-hidden="true"
              >
                <path d="M2 5.5A2.5 2.5 0 0 1 4.5 3h3.086a1.5 1.5 0 0 1 1.06.44l.915.914A.5.5 0 0 0 9.914 4.5H15.5A2.5 2.5 0 0 1 18 7v7.5a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 2 14.5v-9Z" />
              </svg>
              <span className="shrink-0 aa-text-muted">工作目录：</span>
              <span
                className="aa-workspace-path truncate font-medium aa-text-heading"
                title={props.activeSession.workspaceDir}
              >
                {props.activeSession.workspaceDir}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <div
                className="aa-perm-switch"
                role="group"
                aria-label="工作目录权限模式"
                title="切换为「完全访问」后，该工作目录内的文件读写、下载与命令/脚本将自动放行，无需手动点击授权"
              >
                <button
                  type="button"
                  disabled={updatingMode}
                  onClick={() => void handleToggleWorkspaceAccessMode('approval')}
                  className={`aa-perm-switch-btn ${
                    props.activeSession.workspaceAccessMode !== 'full-access'
                      ? 'aa-perm-switch-btn-active'
                      : ''
                  }`}
                >
                  标准确认
                </button>
                <button
                  type="button"
                  disabled={updatingMode}
                  onClick={() => void handleToggleWorkspaceAccessMode('full-access')}
                  className={`aa-perm-switch-btn ${
                    props.activeSession.workspaceAccessMode === 'full-access'
                      ? 'aa-perm-switch-btn-full-active'
                      : ''
                  }`}
                >
                  完全访问
                </button>
              </div>
            </div>
          </div>
        )}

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

      <NewSessionModal
        open={newSessionOpen}
        initialWorkspaceDir={newSessionInitialDir}
        recentDirs={recentDirs}
        onPickWorkspaceDir={props.onPickWorkspaceDir}
        onConfirm={props.onCreateSession}
        onClose={() => setNewSessionOpen(false)}
      />

      {deleteTarget && (
        <div
          className="aa-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="aa-delete-session-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !deleting) setDeleteTarget(null)
          }}
        >
          <div className="aa-modal aa-modal-sm space-y-4">
            <div>
              <h3 id="aa-delete-session-title" className="text-sm font-bold aa-text-heading">
                删除会话
              </h3>
              <p className="mt-2 text-xs leading-relaxed aa-text-secondary">
                确定要删除会话「<span className="font-semibold aa-text-heading">{deleteTarget.title}</span>」吗？删除后对话记录不可恢复。
              </p>
              {deleteTarget.workspaceDir && (
                <p className="mt-1.5 text-[11px] aa-text-muted">
                  注：仅删除对话历史记录，不会删除本地目录（{deleteTarget.workspaceDir}）中的任何文件。
                </p>
              )}
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={deleting}
                onClick={() => setDeleteTarget(null)}
                className="aa-btn aa-btn-sm"
              >
                取消
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={() => void handleConfirmDelete()}
                className="aa-btn aa-btn-sm aa-btn-danger-solid"
              >
                {deleting ? '删除中...' : '确认删除'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
