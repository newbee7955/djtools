import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  KbAskRequest,
  KbAskResult,
  KbCancelAskResult,
  KbChatMessage,
  KbChatScope,
  KbChatSession,
  KbChatSessionSummary,
  KbRagStreamEvent,
  KbStatusResponse,
  KbSupersedeResult
} from '@doujiao/plugin-sdk'
import { formatShortDate, generateRequestId } from '../utils/format'
import { SafeMarkdown } from '../utils/safe-markdown'
import { RagMessageExtras } from './RagMessageExtras'

interface ChatTabProps {
  status: KbStatusResponse | null
  active: boolean
  targetSession: { id: string; seq: number } | null
  onListChats: () => Promise<KbChatSessionSummary[]>
  onGetChat: (sessionId: string) => Promise<KbChatSession | null>
  onRenameChat: (sessionId: string, title: string) => Promise<KbChatSession>
  onDeleteChat: (sessionId: string) => Promise<boolean>
  onAsk: (req: KbAskRequest) => Promise<KbAskResult>
  onCancelAsk: (requestId: string) => Promise<KbCancelAskResult>
  onOpenEntry: (relativePath: string, heading?: string) => Promise<void>
  onMarkSuperseded: (oldPath: string, newPath: string) => Promise<KbSupersedeResult>
  onViewEvolution: (relativePath: string) => void
  onGoSettings: () => void
  subscribeRagEvent: (listener: (event: KbRagStreamEvent) => void) => () => void
}

export function ChatTab({
  status,
  active,
  targetSession,
  onListChats,
  onGetChat,
  onRenameChat,
  onDeleteChat,
  onAsk,
  onCancelAsk,
  onOpenEntry,
  onMarkSuperseded,
  onViewEvolution,
  onGoSettings,
  subscribeRagEvent
}: ChatTabProps) {
  const [sessions, setSessions] = useState<KbChatSessionSummary[]>([])
  const [loadingSessions, setLoadingSessions] = useState(false)
  const [activeSession, setActiveSession] = useState<KbChatSession | null>(null)
  const [loadingSession, setLoadingSession] = useState(false)

  const [scopeSpace, setScopeSpace] = useState('')
  const [scopeCategoryPrefix, setScopeCategoryPrefix] = useState('')

  const [question, setQuestion] = useState('')
  const [streaming, setStreaming] = useState(false)
  const [activeRequestId, setActiveRequestId] = useState<string | null>(null)
  const [pendingUserMessage, setPendingUserMessage] = useState<KbChatMessage | null>(null)
  const [streamingText, setStreamingText] = useState('')
  const [streamingRewrittenQuery, setStreamingRewrittenQuery] = useState<string | null>(null)
  const [chatError, setChatError] = useState<string | null>(null)

  // Inline rename state
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [deletingId, setDeletingId] = useState<string | null>(null)

  const activeRequestIdRef = useRef<string | null>(null)
  const selectSeqRef = useRef(0)
  const messagesEndRef = useRef<HTMLDivElement | null>(null)
  const hasLoadedInitialRef = useRef(false)

  const spaceOptions = useMemo(() => {
    const configured = status?.config.spaces.map((s) => s.name) ?? []
    return Array.from(new Set([...configured, '收件箱']))
  }, [status])

  const loadSessionList = useCallback(async () => {
    setLoadingSessions(true)
    try {
      const list = await onListChats()
      setSessions(list)
    } catch (err) {
      setChatError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoadingSessions(false)
    }
  }, [onListChats])

  const selectSession = useCallback(
    async (sessionId: string) => {
      const seq = ++selectSeqRef.current
      setLoadingSession(true)
      setChatError(null)
      try {
        const session = await onGetChat(sessionId)
        if (seq !== selectSeqRef.current) return
        setActiveSession(session)
        setScopeSpace(session?.scope?.space ?? '')
        setScopeCategoryPrefix(session?.scope?.categoryPrefix ?? '')
      } catch (err) {
        if (seq !== selectSeqRef.current) return
        setChatError(err instanceof Error ? err.message : String(err))
      } finally {
        if (seq === selectSeqRef.current) {
          setLoadingSession(false)
        }
      }
    },
    [onGetChat]
  )

  // Load sessions on first activation
  useEffect(() => {
    if (!active) return
    if (!hasLoadedInitialRef.current) {
      hasLoadedInitialRef.current = true
      void loadSessionList()
    }
  }, [active, loadSessionList])

  // Handle cross-tab jump to specific chat session (e.g. from SearchTab promoteSummaryToChat)
  useEffect(() => {
    if (!targetSession) return
    hasLoadedInitialRef.current = true
    if (activeRequestIdRef.current) {
      const inFlightReqId = activeRequestIdRef.current
      activeRequestIdRef.current = null
      void onCancelAsk(inFlightReqId).catch(() => {})
      setActiveRequestId(null)
      setStreaming(false)
      setStreamingText('')
      setStreamingRewrittenQuery(null)
      setPendingUserMessage(null)
    }
    void Promise.all([loadSessionList(), selectSession(targetSession.id)])
  }, [targetSession, loadSessionList, selectSession, onCancelAsk])

  // Subscribe to RAG stream events forwarded by App.tsx
  useEffect(() => {
    return subscribeRagEvent((ev) => {
      if (!activeRequestIdRef.current || ev.requestId !== activeRequestIdRef.current) {
        return
      }
      if (ev.kind === 'start') {
        setStreamingText('')
        setStreamingRewrittenQuery(ev.rewrittenQuery ?? null)
      } else if (ev.kind === 'delta') {
        setStreamingText((prev) => prev + ev.delta)
      } else if (ev.kind === 'error') {
        if (!ev.aborted) {
          setChatError(ev.error || 'AI 问答生成失败')
        }
      }
    })
  }, [subscribeRagEvent])

  useEffect(() => {
    return () => {
      const reqId = activeRequestIdRef.current
      if (reqId) {
        activeRequestIdRef.current = null
        void onCancelAsk(reqId).catch(() => {})
      }
    }
  }, [onCancelAsk])

  // Auto-scroll when messages or streaming text update
  const messagesContainerRef = useRef<HTMLDivElement | null>(null)
  const followBottomRef = useRef(true)

  useEffect(() => {
    if (!active) return
    const container = messagesContainerRef.current
    if (!container || !followBottomRef.current) return
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [active, activeSession?.messages.length, pendingUserMessage, streamingText])

  const handleNewChat = () => {
    selectSeqRef.current += 1
    setLoadingSession(false)
    if (activeRequestIdRef.current) {
      void onCancelAsk(activeRequestIdRef.current).catch(() => {})
      activeRequestIdRef.current = null
      setActiveRequestId(null)
      setStreaming(false)
      setStreamingText('')
      setPendingUserMessage(null)
    }
    setActiveSession(null)
    setChatError(null)
    setStreamingRewrittenQuery(null)
  }

  const handleStartRename = (session: KbChatSessionSummary) => {
    setRenamingId(session.id)
    setRenameDraft(session.title)
  }

  const handleCommitRename = async (sessionId: string) => {
    const trimmed = renameDraft.trim()
    if (!trimmed) {
      setRenamingId(null)
      return
    }
    setChatError(null)
    try {
      const updated = await onRenameChat(sessionId, trimmed.slice(0, 120))
      setSessions((prev) =>
        prev.map((s) => (s.id === sessionId ? { ...s, title: updated.title, updatedAt: updated.updatedAt } : s))
      )
      setActiveSession((prev) => (prev && prev.id === sessionId ? { ...prev, title: updated.title } : prev))
    } catch (err) {
      setChatError(err instanceof Error ? err.message : String(err))
    } finally {
      setRenamingId(null)
    }
  }

  const handleDeleteSession = async (sessionId: string) => {
    setDeletingId(sessionId)
    setChatError(null)
    try {
      await onDeleteChat(sessionId)
      setSessions((prev) => prev.filter((s) => s.id !== sessionId))
      if (activeSession?.id === sessionId) {
        setActiveSession(null)
      }
    } catch (err) {
      setChatError(err instanceof Error ? err.message : String(err))
    } finally {
      setDeletingId(null)
    }
  }

  const handleSend = async () => {
    const trimmed = question.trim()
    if (!trimmed || streaming) return

    const reqId = generateRequestId('ask')
    activeRequestIdRef.current = reqId
    setActiveRequestId(reqId)
    setStreaming(true)
    setStreamingText('')
    setStreamingRewrittenQuery(null)
    setChatError(null)
    setQuestion('')

    const optimisticUser: KbChatMessage = {
      id: `pending-${reqId}`,
      role: 'user',
      content: trimmed,
      createdAt: new Date().toISOString()
    }
    setPendingUserMessage(optimisticUser)
    followBottomRef.current = true

    const scope: KbChatScope = {
      ...(scopeSpace ? { space: scopeSpace } : {}),
      ...(scopeCategoryPrefix.trim() ? { categoryPrefix: scopeCategoryPrefix.trim() } : {})
    }

    try {
      const res = await onAsk({
        requestId: reqId,
        ...(activeSession ? { sessionId: activeSession.id } : {}),
        question: trimmed,
        scope
      })

      if (activeRequestIdRef.current === reqId) {
        if (res.session) {
          setActiveSession(res.session)
          setPendingUserMessage(null)
        } else if (res.sessionId) {
          const loaded = await onGetChat(res.sessionId)
          if (activeRequestIdRef.current === reqId && loaded) {
            setActiveSession(loaded)
            setPendingUserMessage(null)
          }
        }
        await loadSessionList()
      }
    } catch (err) {
      if (activeRequestIdRef.current === reqId) {
        const msg = err instanceof Error ? err.message : String(err)
        if (!msg.includes('取消') && !msg.toLowerCase().includes('aborted')) {
          setChatError(msg)
          setQuestion((current) => current || trimmed)
        }
      }
    } finally {
      if (activeRequestIdRef.current === reqId) {
        activeRequestIdRef.current = null
        setActiveRequestId(null)
        setStreaming(false)
        setStreamingText('')
        setStreamingRewrittenQuery(null)
        setPendingUserMessage(null)
      }
    }
  }

  const handleCancel = async () => {
    const reqId = activeRequestIdRef.current
    if (!reqId) return
    try {
      await onCancelAsk(reqId)
    } catch {
      // Ignore cancel failure
    }
  }

  const aiReady = Boolean(status?.aiConfigured && status.config.aiEnabled)
  const displayedMessages = useMemo(() => {
    const base = activeSession?.messages ?? []
    if (pendingUserMessage) {
      return [...base, pendingUserMessage]
    }
    return base
  }, [activeSession, pendingUserMessage])

  return (
    <div className="kb-chat-layout">
      {/* Left sidebar: chat sessions */}
      <aside className="kb-chat-sidebar">
        <div className="mb-3 flex items-center gap-2">
          <button
            type="button"
            className="kb-btn kb-btn-primary flex-1"
            onClick={handleNewChat}
          >
            + 新建对话
          </button>
          <button
            type="button"
            className="kb-btn kb-btn-sm"
            disabled={loadingSessions}
            onClick={() => void loadSessionList()}
            title="刷新对话列表"
          >
            刷新
          </button>
        </div>

        <div className="kb-chat-session-list">
          {loadingSessions && sessions.length === 0 ? (
            <div className="kb-empty !py-8 text-xs">加载对话历史…</div>
          ) : sessions.length === 0 ? (
            <div className="kb-empty !py-8 text-xs">
              暂无历史对话
              <div className="mt-1 text-[11px]" style={{ color: 'var(--kb-text-subtle)' }}>
                发送第一个问题后将自动保存在 .kb/chats/
              </div>
            </div>
          ) : (
            sessions.map((session) => {
              const isSelected = activeSession?.id === session.id
              const isRenaming = renamingId === session.id
              const isDeleting = deletingId === session.id

              return (
                <div
                  key={session.id}
                  className={`kb-chat-session-item ${isSelected ? 'active' : ''}`}
                >
                  {isRenaming ? (
                    <div className="flex items-center gap-1.5">
                      <input
                        type="text"
                        className="kb-input !h-7 flex-1 min-w-0 text-xs"
                        value={renameDraft}
                        autoFocus
                        onChange={(e) => setRenameDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void handleCommitRename(session.id)
                          if (e.key === 'Escape') setRenamingId(null)
                        }}
                      />
                      <button
                        type="button"
                        className="kb-btn kb-btn-sm kb-btn-primary"
                        onClick={() => void handleCommitRename(session.id)}
                      >
                        存
                      </button>
                      <button
                        type="button"
                        className="kb-btn kb-btn-sm"
                        onClick={() => setRenamingId(null)}
                      >
                        ×
                      </button>
                    </div>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="min-w-0 flex-1 text-left"
                        disabled={streaming}
                        onClick={() => void selectSession(session.id)}
                      >
                        <div className="truncate text-xs font-semibold" style={{ color: 'var(--kb-text-heading)' }}>
                          {session.title}
                        </div>
                        <div className="mt-0.5 flex items-center gap-1.5 text-[11px]" style={{ color: 'var(--kb-text-subtle)' }}>
                          <span>{session.messageCount} 条消息</span>
                          <span>· {formatShortDate(session.updatedAt)}</span>
                          {session.scope?.space && <span className="truncate">· {session.scope.space}</span>}
                        </div>
                      </button>
                      <div className="kb-chat-session-actions">
                        <button
                          type="button"
                          className="kb-icon-btn"
                          title="重命名对话"
                          disabled={streaming}
                          onClick={(e) => {
                            e.stopPropagation()
                            handleStartRename(session)
                          }}
                        >
                          ✏️
                        </button>
                        <button
                          type="button"
                          className="kb-icon-btn kb-icon-btn-danger"
                          title="删除对话"
                          disabled={streaming || isDeleting}
                          onClick={(e) => {
                            e.stopPropagation()
                            void handleDeleteSession(session.id)
                          }}
                        >
                          🗑️
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )
            })
          )}
        </div>
      </aside>

      {/* Right main chat area */}
      <section className="kb-chat-main">
        {/* Scope bar & AI readiness hint */}
        <div className="kb-chat-topbar">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-semibold" style={{ color: 'var(--kb-text-secondary)' }}>
              问答范围：
            </span>
            <select
              className="kb-select !h-8"
              value={scopeSpace}
              disabled={streaming}
              onChange={(e) => setScopeSpace(e.target.value)}
            >
              <option value="">全部空间</option>
              {spaceOptions.map((sp) => (
                <option key={sp} value={sp}>
                  {sp}
                </option>
              ))}
            </select>
            <input
              type="text"
              className="kb-input !h-8 w-44"
              placeholder="分类前缀（可选，如 前端/React）"
              value={scopeCategoryPrefix}
              disabled={streaming}
              onChange={(e) => setScopeCategoryPrefix(e.target.value)}
            />
          </div>

          <div className="flex items-center gap-2 text-[11px]" style={{ color: 'var(--kb-text-muted)' }}>
            <span className="kb-badge kb-badge-muted">仅检索非私密条目</span>
            {status && (
              <span className={`kb-badge ${aiReady ? 'kb-badge-ok' : 'kb-badge-warn'}`}>
                {!status.aiConfigured
                  ? '未配置对话模型'
                  : !status.config.aiEnabled
                    ? 'AI 处理已关闭'
                    : '对话模型就绪'}
              </span>
            )}
          </div>
        </div>

        {/* AI readiness warning */}
        {status && !aiReady && (
          <div className="kb-banner kb-banner-warn !mb-3">
            <div>
              {!status.aiConfigured
                ? '尚未配置对话模型，请先在应用主界面「设置 → AI 服务」中配置对话模型后再进行 AI 问答。'
                : '当前在知识库设置中关闭了 AI 处理，请开启后再使用多轮 AI 问答。'}
            </div>
            <button type="button" className="kb-btn kb-btn-sm kb-btn-warn" onClick={onGoSettings}>
              查看知识库设置
            </button>
          </div>
        )}

        {chatError && (
          <div className="kb-banner kb-banner-error !mb-3">
            <span>{chatError}</span>
            <button type="button" className="kb-btn kb-btn-sm" onClick={() => setChatError(null)}>
              关闭
            </button>
          </div>
        )}

        {/* Scrollable message list */}
        <div
          className="kb-chat-messages"
          ref={messagesContainerRef}
          onScroll={(e) => {
            const el = e.currentTarget
            followBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
          }}
        >
          {loadingSession ? (
            <div className="kb-empty">正在加载对话内容…</div>
          ) : displayedMessages.length === 0 && !streaming ? (
            <div className="kb-empty !py-14">
              <div className="mb-2 text-base font-bold" style={{ color: 'var(--kb-text-heading)' }}>
                💬 基于知识库的多轮 AI 问答
              </div>
              <p className="mx-auto max-w-md text-xs leading-relaxed" style={{ color: 'var(--kb-text-muted)' }}>
                回答严格依据已索引的非私密知识库条目，附带可点击的 [n] 段落引用与图片缩略图；支持第 2 轮起自动问题改写与新旧知识冲突检测。
              </p>
            </div>
          ) : (
            <div className="flex flex-col gap-3.5">
              {displayedMessages.map((msg) => (
                <div
                  key={msg.id}
                  className={`kb-chat-msg ${msg.role === 'user' ? 'kb-chat-msg-user' : 'kb-chat-msg-assistant'}`}
                >
                  <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px]" style={{ color: 'var(--kb-text-subtle)' }}>
                    <span className="font-semibold" style={{ color: msg.role === 'user' ? 'var(--kb-sky)' : 'var(--kb-green)' }}>
                      {msg.role === 'user' ? '你' : '知识库助手'}
                    </span>
                    {msg.rewrittenQuery && (
                      <span className="truncate" title={`改写后的检索词：${msg.rewrittenQuery}`}>
                        检索改写：{msg.rewrittenQuery}
                      </span>
                    )}
                  </div>

                  {msg.role === 'user' ? (
                    <div className="whitespace-pre-wrap text-xs leading-relaxed" style={{ color: 'var(--kb-text)' }}>
                      {msg.content}
                    </div>
                  ) : (
                    <>
                      <SafeMarkdown
                        content={msg.content}
                        citations={msg.citations}
                        onCitationClick={(cit) => void onOpenEntry(cit.path, cit.heading || undefined)}
                      />
                      <RagMessageExtras
                        citations={msg.citations}
                        conflictHints={msg.conflictHints}
                        usage={msg.usage}
                        model={msg.model}
                        onOpenEntry={onOpenEntry}
                        onMarkSuperseded={onMarkSuperseded}
                        onViewEvolution={onViewEvolution}
                      />
                    </>
                  )}
                </div>
              ))}

              {/* Live streaming assistant bubble */}
              {streaming && (
                <div className="kb-chat-msg kb-chat-msg-assistant kb-chat-msg-streaming">
                  <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px]" style={{ color: 'var(--kb-text-subtle)' }}>
                    <span className="flex items-center gap-1.5 font-semibold" style={{ color: 'var(--kb-sky)' }}>
                      <span className="kb-pulse-dot" />
                      知识库助手正在生成…
                    </span>
                    {streamingRewrittenQuery && (
                      <span className="truncate">检索改写：{streamingRewrittenQuery}</span>
                    )}
                  </div>

                  {streamingText ? (
                    <SafeMarkdown content={streamingText} />
                  ) : (
                    <div className="text-xs" style={{ color: 'var(--kb-text-muted)' }}>
                      正在检索知识库相关片段并组织回答…
                    </div>
                  )}
                </div>
              )}

              <div ref={messagesEndRef} />
            </div>
          )}
        </div>

        {/* Bottom composer */}
        <div className="kb-chat-composer">
          <textarea
            className="kb-textarea flex-1"
            rows={3}
            placeholder={
              aiReady
                ? '输入你的问题（Enter 发送，Shift+Enter 换行）…'
                : '请先配置对话模型并开启 AI 处理…'
            }
            value={question}
            disabled={streaming || !aiReady}
            onChange={(e) => setQuestion(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void handleSend()
              }
            }}
          />
          <div className="flex flex-col justify-end gap-2">
            {streaming ? (
              <button
                type="button"
                className="kb-btn kb-btn-danger"
                disabled={!activeRequestId}
                onClick={() => void handleCancel()}
              >
                停止生成
              </button>
            ) : (
              <button
                type="button"
                className="kb-btn kb-btn-primary"
                disabled={!question.trim() || !aiReady}
                onClick={() => void handleSend()}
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
