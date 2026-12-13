import { useState } from 'react'
import type {
  AssistantApprovalDecisionInput,
  AssistantRunRecord,
  AssistantSessionRecord,
  AssistantSessionSummary,
  AssistantStatus
} from '@doujiao/plugin-sdk'
import { ApprovalCard } from './ApprovalCard'
import { ArtifactsBar } from './ArtifactsBar'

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
  onApproveAction: (input: AssistantApprovalDecisionInput) => Promise<void>
  onOpenArtifact: (runId: string, artifactId: string, mode: 'open' | 'reveal') => Promise<void>
  onUndoOrganize: (batchId: string) => Promise<void>
  onSwitchToScenarios: () => void
}

export function ChatView(props: ChatViewProps) {
  const [inputText, setInputText] = useState('')
  const [sending, setSending] = useState(false)
  const [probing, setProbing] = useState(false)
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({})

  const isRunning =
    props.activeRun &&
    (props.activeRun.status === 'running' ||
      props.activeRun.status === 'queued' ||
      props.activeRun.status === 'awaiting_approval')

  const handleSend = async () => {
    const trimmed = inputText.trim()
    if (!trimmed || sending) return
    setSending(true)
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
      <aside className="flex w-60 shrink-0 flex-col border-r border-slate-800 bg-slate-900/60">
        <div className="flex items-center justify-between border-b border-slate-800 p-3">
          <span className="text-xs font-semibold text-slate-300">历史会话</span>
          <button
            type="button"
            onClick={() => void props.onCreateSession()}
            className="rounded-lg bg-sky-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-sky-500"
          >
            + 新对话
          </button>
        </div>
        <div className="flex-1 space-y-1 overflow-y-auto p-2">
          {props.sessions.length === 0 ? (
            <div className="px-2 py-6 text-center text-xs text-slate-500">暂无对话记录</div>
          ) : (
            props.sessions.map((s) => {
              const selected = props.activeSession?.id === s.id
              return (
                <div
                  key={s.id}
                  className={`group flex items-center justify-between rounded-lg px-2.5 py-2 text-xs ${
                    selected ? 'bg-sky-600/20 text-sky-200' : 'text-slate-300 hover:bg-slate-800/70'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => void props.onSelectSession(s.id)}
                    className="min-w-0 flex-1 truncate text-left"
                  >
                    {s.title}
                  </button>
                  <button
                    type="button"
                    title="删除会话"
                    onClick={() => void props.onDeleteSession(s.id)}
                    className="ml-1 hidden rounded px-1 text-slate-400 hover:text-red-400 group-hover:inline"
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
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 bg-slate-900/40 px-4 py-2 text-xs">
          <div className="flex items-center gap-2">
            <span className="text-slate-400">当前模型：</span>
            <span className="font-medium text-slate-100">
              {props.status?.activeProvider
                ? `${props.status.activeProvider.name} (${props.status.activeProvider.model})`
                : '未配置模型（请到宿主 AI 设置中配置）'}
            </span>
            {probe?.status === 'supported' && (
              <span className="rounded bg-emerald-500/20 px-2 py-0.5 text-[11px] text-emerald-300">
                支持工具调用
              </span>
            )}
            {probe?.status === 'unsupported' && (
              <span className="rounded bg-amber-500/20 px-2 py-0.5 text-[11px] text-amber-300">
                不支持工具调用（仅纯问答；固定流程办公场景仍可用）
              </span>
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
              className="rounded-md border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] text-slate-200 hover:bg-slate-700 disabled:opacity-40"
            >
              {probing ? '检测中...' : '重新检测工具能力'}
            </button>
          </div>
        </div>

        {/* 消息流 */}
        <div className="flex-1 space-y-4 overflow-y-auto p-4">
          {!props.activeSession || props.activeSession.messages.length === 0 ? (
            <div className="mx-auto max-w-2xl rounded-2xl border border-slate-800 bg-slate-900/50 p-6 text-center">
              <div className="text-base font-semibold text-slate-100">豆角办公与排障智能助手</div>
              <p className="mt-1.5 text-xs text-slate-400">
                可直接用自然语言排查电脑卡顿/端口占用/网络代理，或进入「办公场景」一键跑通周报、会议纪要、Excel 统计、OCR 票据提取与文件整理。
              </p>
              <div className="mt-4 flex flex-wrap justify-center gap-2">
                {['帮我检查电脑内存和 C 盘空间，看看是什么占用了资源', '查一下 8080 端口被哪个进程占用了', '看看最近 24 小时系统事件日志有没有严重报错'].map(
                  (sample) => (
                    <button
                      key={sample}
                      type="button"
                      onClick={() => setInputText(sample)}
                      className="rounded-lg border border-slate-700 bg-slate-950/70 px-3 py-1.5 text-xs text-slate-300 hover:border-sky-500/60"
                    >
                      {sample}
                    </button>
                  )
                )}
                <button
                  type="button"
                  onClick={props.onSwitchToScenarios}
                  className="rounded-lg border border-sky-600/50 bg-sky-600/15 px-3 py-1.5 text-xs text-sky-300 hover:bg-sky-600/25"
                >
                  查看 7 个预制办公场景 →
                </button>
              </div>
            </div>
          ) : (
            props.activeSession.messages
              .filter((m) => m.role === 'user' || (m.role === 'assistant' && m.content))
              .map((m) => (
                <div
                  key={m.id}
                  className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}
                >
                  <div
                    className={`max-w-[85%] rounded-2xl px-4 py-3 text-sm ${
                      m.role === 'user'
                        ? 'bg-sky-600 text-white'
                        : 'border border-slate-800 bg-slate-900/80 text-slate-100'
                    }`}
                  >
                    {m.reasoning && (
                      <details className="mb-2 rounded-lg bg-slate-950/60 p-2 text-xs text-slate-400">
                        <summary className="cursor-pointer select-none">思考过程</summary>
                        <pre className="mt-1.5 whitespace-pre-wrap font-sans">{m.reasoning}</pre>
                      </details>
                    )}
                    <div className="whitespace-pre-wrap break-words leading-relaxed">{m.content}</div>
                  </div>
                </div>
              ))
          )}

          {/* 进行中 / 刚完成的当前 Run 工具调用、流式输出与审批 */}
          {props.activeRun && (
            <div className="space-y-3">
              {props.activeRun.steps.flatMap((s) => s.toolCalls).length > 0 && (
                <div className="space-y-2">
                  {props.activeRun.steps
                    .flatMap((s) => s.toolCalls)
                    .map((tc) => {
                      const open = Boolean(expandedTools[tc.id])
                      return (
                        <div key={tc.id} className="rounded-xl border border-slate-800 bg-slate-900/60 p-2.5 text-xs">
                          <button
                            type="button"
                            onClick={() => setExpandedTools((p) => ({ ...p, [tc.id]: !p[tc.id] }))}
                            className="flex w-full items-center justify-between text-left"
                          >
                            <span className="font-medium text-slate-200">
                              🔧 {tc.toolName}
                              <span className="ml-2 text-slate-400">
                                {tc.status === 'running'
                                  ? '执行中...'
                                  : tc.status === 'succeeded'
                                    ? '成功'
                                    : tc.status === 'denied'
                                      ? '已拒绝'
                                      : tc.status === 'awaiting_approval'
                                        ? '待审批'
                                        : '失败'}
                              </span>
                            </span>
                            <span className="text-slate-500">{open ? '收起' : '详情'}</span>
                          </button>
                          {open && (
                            <div className="mt-2 space-y-1.5 border-t border-slate-800 pt-2 text-[11px] text-slate-400">
                              <div>参数：{tc.argsSummary}</div>
                              {tc.outputSummary && <pre className="overflow-x-auto whitespace-pre-wrap text-slate-300">{tc.outputSummary}</pre>}
                              {tc.errorMessage && <div className="text-red-400">错误：{tc.errorMessage}</div>}
                            </div>
                          )}
                        </div>
                      )
                    })}
                </div>
              )}

              {props.liveShellOutput && (
                <div className="rounded-xl border border-slate-800 bg-slate-950 p-3 font-mono text-xs text-emerald-300">
                  <div className="mb-1 text-[11px] text-slate-400">实时命令/任务输出</div>
                  <pre className="max-h-48 overflow-y-auto whitespace-pre-wrap">{props.liveShellOutput}</pre>
                </div>
              )}

              {props.activeRun.pendingApproval && (
                <ApprovalCard
                  approval={props.activeRun.pendingApproval}
                  onDecision={props.onApproveAction}
                />
              )}

              {(props.liveReasoning || props.liveText) && isRunning && (
                <div className="rounded-2xl border border-slate-800 bg-slate-900/80 p-4 text-sm text-slate-100">
                  {props.liveReasoning && (
                    <details className="mb-2 rounded-lg bg-slate-950/60 p-2 text-xs text-slate-400" open>
                      <summary className="cursor-pointer">思考中...</summary>
                      <pre className="mt-1.5 whitespace-pre-wrap font-sans">{props.liveReasoning}</pre>
                    </details>
                  )}
                  <div className="whitespace-pre-wrap break-words">{props.liveText || '正在思考...'}</div>
                </div>
              )}

              <ArtifactsBar
                runId={props.activeRun.id}
                artifacts={props.activeRun.artifacts}
                onOpenArtifact={props.onOpenArtifact}
                onUndoOrganize={props.onUndoOrganize}
              />
            </div>
          )}
        </div>

        {/* 底部输入框 */}
        <div className="border-t border-slate-800 bg-slate-900/50 p-3">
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
              className="flex-1 resize-none rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-sky-500 focus:outline-none"
            />
            {isRunning ? (
              <button
                type="button"
                onClick={() => props.activeRun && void props.onCancelRun(props.activeRun.id)}
                className="rounded-xl bg-red-600 px-4 py-2.5 text-xs font-semibold text-white hover:bg-red-500"
              >
                停止
              </button>
            ) : (
              <button
                type="button"
                disabled={!inputText.trim() || sending}
                onClick={() => void handleSend()}
                className="rounded-xl bg-sky-600 px-4 py-2.5 text-xs font-semibold text-white hover:bg-sky-500 disabled:opacity-40"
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
