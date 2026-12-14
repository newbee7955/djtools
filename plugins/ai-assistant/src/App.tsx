import { useCallback, useEffect, useRef, useState } from 'react'
import { getSDK } from '@doujiao/plugin-sdk'
import type {
  AssistantApprovalDecisionInput,
  AssistantCreateSessionInput,
  AssistantEvent,
  AssistantRunRecord,
  AssistantRunSummary,
  AssistantSaveScheduledTaskInput,
  AssistantScenarioDescriptor,
  AssistantScheduledTask,
  AssistantSessionRecord,
  AssistantSessionSummary,
  AssistantStatus,
  AssistantToolCallLogEntry,
  AssistantUpdateSessionInput
} from '@doujiao/plugin-sdk'
import { ApprovalCard } from './components/ApprovalCard'
import { AuditAndPermissionsView } from './components/AuditAndPermissionsView'
import { ChatView } from './components/ChatView'
import { ScenariosView } from './components/ScenariosView'
import { SchedulesView } from './components/SchedulesView'

type TabKey = 'chat' | 'scenarios' | 'schedules' | 'audit'

function upsertStepToolCall(
  run: AssistantRunRecord,
  stepId: string,
  entry: AssistantToolCallLogEntry
): AssistantRunRecord {
  const steps = run.steps.map((s) => {
    if (s.id !== stepId) return s
    const idx = s.toolCalls.findIndex((t) => t.id === entry.id)
    const toolCalls =
      idx >= 0 ? s.toolCalls.map((t, i) => (i === idx ? entry : t)) : [...s.toolCalls, entry]
    return { ...s, toolCalls }
  })
  return { ...run, steps }
}

export default function App() {
  const sdk = getSDK()
  const assistant = sdk.assistant!

  const [tab, setTab] = useState<TabKey>('chat')
  const [status, setStatus] = useState<AssistantStatus | null>(null)
  const [sessions, setSessions] = useState<AssistantSessionSummary[]>([])
  const [activeSession, setActiveSession] = useState<AssistantSessionRecord | null>(null)
  const [scenarios, setScenarios] = useState<AssistantScenarioDescriptor[]>([])
  const [tasks, setTasks] = useState<AssistantScheduledTask[]>([])
  const [runs, setRuns] = useState<AssistantRunSummary[]>([])
  const [activeRun, setActiveRun] = useState<AssistantRunRecord | null>(null)
  const [inspectedRun, setInspectedRun] = useState<AssistantRunRecord | null>(null)
  const [liveText, setLiveText] = useState('')
  const [liveReasoning, setLiveReasoning] = useState('')
  const [liveShellOutput, setLiveShellOutput] = useState('')
  const [bannerError, setBannerError] = useState<string | null>(null)
  const [minimizedApprovalId, setMinimizedApprovalId] = useState<string | null>(null)
  const [runningScheduleRunByTask, setRunningScheduleRunByTask] = useState<Record<string, string>>({})
  const [scheduleDraft, setScheduleDraft] = useState<{
    scenario: AssistantScenarioDescriptor
    params: Record<string, unknown>
  } | null>(null)

  const activeSessionIdRef = useRef<string | undefined>(undefined)
  useEffect(() => {
    activeSessionIdRef.current = activeSession?.id
  }, [activeSession?.id])

  const refreshBase = useCallback(async () => {
    const [st, sessList, scList, taskList, runList] = await Promise.all([
      assistant.getStatus(),
      assistant.listSessions(),
      assistant.listScenarios(),
      assistant.listTasks(),
      assistant.listRuns({ limit: 100 })
    ])
    setStatus(st)
    setSessions(sessList)
    setScenarios(scList)
    setTasks(taskList)
    setRuns(runList)
    if (sessList.length > 0 && !activeSessionIdRef.current) {
      const first = await assistant.getSession(sessList[0].id)
      setActiveSession(first)
    }
  }, [assistant])

  const openRunById = useCallback(
    async (runId: string) => {
      const run = await assistant.getRun(runId)
      if (!run) return
      setActiveRun(run)
      setInspectedRun(run)
      setMinimizedApprovalId(null)
      if (run.source === 'chat' && run.sessionId) {
        const sess = await assistant.getSession(run.sessionId)
        if (sess) setActiveSession(sess)
        setTab('chat')
      } else if (run.source === 'scenario' && !run.pendingApproval) {
        setTab('scenarios')
      } else {
        setTab('audit')
      }
    },
    [assistant]
  )

  useEffect(() => {
    void refreshBase().catch((err: unknown) => {
      setBannerError(err instanceof Error ? err.message : '初始化失败')
    })

    const unsubEvent = assistant.onEvent((ev: AssistantEvent) => {
      if (ev.type === 'text-delta') {
        setLiveText((prev) => prev + ev.delta)
        return
      }
      if (ev.type === 'reasoning-delta') {
        setLiveReasoning((prev) => prev + ev.delta)
        return
      }
      if (ev.type === 'tool-output') {
        setLiveShellOutput((prev) => (prev + ev.chunk).slice(-8000))
        return
      }
      if (ev.type === 'tool-start' || ev.type === 'tool-finish') {
        setActiveRun((cur) => (cur && cur.id === ev.runId ? upsertStepToolCall(cur, ev.stepId, ev.entry) : cur))
        setInspectedRun((cur) => (cur && cur.id === ev.runId ? upsertStepToolCall(cur, ev.stepId, ev.entry) : cur))
        return
      }
      if (ev.type === 'run-status') {
        if (ev.run.source === 'schedule' && ev.run.taskId) {
          const taskId = ev.run.taskId
          setRunningScheduleRunByTask((prev) => {
            if (ev.status === 'running' || ev.status === 'awaiting_approval') {
              return prev[taskId] === ev.run.id ? prev : { ...prev, [taskId]: ev.run.id }
            }
            if (!(taskId in prev)) return prev
            const next = { ...prev }
            delete next[taskId]
            return next
          })
          if (ev.status === 'running') {
            setLiveText('')
            setActiveRun(ev.run)
          }
        }
        setActiveRun((cur) => (cur?.id === ev.runId || !cur ? ev.run : cur))
        setInspectedRun((cur) => (cur?.id === ev.runId ? ev.run : cur))
        if (ev.status === 'running') {
          void assistant.listRuns({ limit: 100 }).then(setRuns).catch(() => {})
          void assistant.getStatus().then(setStatus).catch(() => {})
        } else if (ev.status === 'completed' || ev.status === 'failed' || ev.status === 'canceled') {
          setLiveText('')
          setLiveReasoning('')
          void assistant.listRuns({ limit: 100 }).then(setRuns).catch(() => {})
          void assistant.getStatus().then(setStatus).catch(() => {})
          if (ev.run.sessionId) {
            void assistant.listSessions().then(setSessions).catch(() => {})
            if (!activeSessionIdRef.current || activeSessionIdRef.current === ev.run.sessionId) {
              void assistant
                .getSession(ev.run.sessionId)
                .then((s) => s && setActiveSession(s))
                .catch(() => {})
            }
          }
        }
        return
      }
      if (ev.type === 'approval-required') {
        setActiveRun((cur) =>
          cur && cur.id === ev.runId
            ? { ...cur, status: 'awaiting_approval', pendingApproval: ev.approval }
            : cur
        )
        setInspectedRun((cur) =>
          cur && cur.id === ev.runId
            ? { ...cur, status: 'awaiting_approval', pendingApproval: ev.approval }
            : cur
        )
        void assistant.getRun(ev.runId).then((r) => {
          if (!r) return
          setActiveRun(r)
          setInspectedRun((cur) => (cur?.id === ev.runId ? r : cur))
        })
        void assistant.getStatus().then(setStatus).catch(() => {})
        return
      }
      if (ev.type === 'step-status') {
        setActiveRun((cur) => {
          if (!cur || cur.id !== ev.runId) return cur
          const steps = cur.steps.map((s) => (s.id === ev.step.id ? ev.step : s))
          return { ...cur, steps }
        })
        setInspectedRun((cur) => {
          if (!cur || cur.id !== ev.runId) return cur
          const steps = cur.steps.map((s) => (s.id === ev.step.id ? ev.step : s))
          return { ...cur, steps }
        })
        return
      }
      if (ev.type === 'artifact-created') {
        setActiveRun((cur) =>
          cur && cur.id === ev.runId ? { ...cur, artifacts: [...cur.artifacts, ev.artifact] } : cur
        )
        setInspectedRun((cur) =>
          cur && cur.id === ev.runId ? { ...cur, artifacts: [...cur.artifacts, ev.artifact] } : cur
        )
        return
      }
      if (ev.type === 'task-updated') {
        void assistant.listTasks().then(setTasks).catch(() => {})
        void assistant.getStatus().then(setStatus).catch(() => {})
      }
    })

    const unsubIntent = sdk.lifecycle.onIntent?.((intent) => {
      if (intent.type === 'open-run') {
        void openRunById(intent.runId)
      }
    })

    const unsubShown = sdk.lifecycle.onShown?.(() => {
      void refreshBase().catch(() => {})
    })

    return () => {
      unsubEvent()
      unsubIntent?.()
      unsubShown?.()
    }
  }, [assistant, openRunById, refreshBase, sdk.lifecycle])

  const handleSendMessage = async (text: string) => {
    setBannerError(null)
    let session = activeSession
    if (!session) {
      session = await assistant.createSession({ title: text.slice(0, 24) })
      setActiveSession(session)
      setSessions(await assistant.listSessions())
    }
    setLiveText('')
    setLiveReasoning('')
    setLiveShellOutput('')
    const run = await assistant.sendMessage({ sessionId: session.id, text })
    setActiveRun(run)
    const refreshed = await assistant.getSession(session.id)
    if (refreshed) setActiveSession(refreshed)
  }

  const handleApproveAction = async (input: AssistantApprovalDecisionInput) => {
    await assistant.approveAction(input)
  }

  const handleAddAuthorizedDir = async () => {
    const res = await assistant.addAuthorizedDir()
    if (res.error) setBannerError(res.error)
    setStatus(await assistant.getStatus())
    return res.dirPath
  }

  // 当前可见视图上需确认的挂起审批（统一弹出居中模态框 / 最小化到底部停靠条）
  const activePendingRun =
    tab === 'audit' && inspectedRun?.pendingApproval
      ? inspectedRun
      : tab === 'chat' && activeRun?.pendingApproval && activeRun.sessionId === activeSession?.id
        ? activeRun
        : activeRun?.pendingApproval
          ? activeRun
          : inspectedRun?.pendingApproval
            ? inspectedRun
            : null

  const pendingApproval = activePendingRun?.pendingApproval ?? null
  const isApprovalMinimized = Boolean(pendingApproval && minimizedApprovalId === pendingApproval.id)

  const handleFocusPendingApproval = () => {
    if (pendingApproval) {
      setMinimizedApprovalId(null)
      return
    }
    const firstPending = runs.find((r) => r.hasPendingApproval)
    if (firstPending) {
      void openRunById(firstPending.id)
    }
  }

  return (
    <div className="aa-app flex h-screen flex-col overflow-hidden">
      {/* 顶部导航栏 */}
      <header className="aa-header flex flex-wrap items-center justify-between gap-3 px-4 py-2.5">
        <div className="flex items-center gap-3">
          <span className="text-base font-bold aa-text-heading">🤖 智能助手</span>
          <nav className="aa-nav flex items-center gap-1 rounded-xl p-1">
            {(
              [
                ['chat', '对话'],
                ['scenarios', '办公场景'],
                ['schedules', '定时任务'],
                ['audit', '运行记录与权限']
              ] as Array<[TabKey, string]>
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setTab(key)}
                className={`rounded-lg px-3 py-1.5 text-xs font-medium ${
                  tab === key ? 'aa-nav-tab-active' : 'aa-nav-tab'
                }`}
              >
                {label}
              </button>
            ))}
          </nav>
        </div>

        <div className="flex items-center gap-2 text-xs">
          {status && status.pendingApprovalCount > 0 && (
            <button
              type="button"
              onClick={handleFocusPendingApproval}
              className="aa-badge aa-badge-warn cursor-pointer"
            >
              待审批 {status.pendingApprovalCount}
            </button>
          )}
          {status && status.runningCount > 0 && (
            <span className="aa-badge aa-badge-info">运行中 {status.runningCount}</span>
          )}
        </div>
      </header>

      {bannerError && (
        <div className="aa-banner-danger flex items-center justify-between px-4 py-2 text-xs">
          <span>{bannerError}</span>
          <button
            type="button"
            onClick={() => setBannerError(null)}
            className="aa-btn aa-btn-sm aa-btn-ghost"
          >
            关闭
          </button>
        </div>
      )}

      {/* 主视图区 */}
      <main className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {tab === 'chat' && (
          <ChatView
            status={status}
            sessions={sessions}
            activeSession={activeSession}
            activeRun={activeRun}
            liveText={liveText}
            liveReasoning={liveReasoning}
            liveShellOutput={liveShellOutput}
            onSelectSession={async (id) => {
              const s = await assistant.getSession(id)
              setActiveSession(s)
            }}
            onCreateSession={async (input?: AssistantCreateSessionInput) => {
              const s = await assistant.createSession(input)
              setActiveSession(s)
              setSessions(await assistant.listSessions())
            }}
            onPickWorkspaceDir={async () => await assistant.pickWorkspaceDir()}
            onUpdateSession={async (input: AssistantUpdateSessionInput) => {
              const updated = await assistant.updateSession(input)
              setActiveSession(updated)
              setSessions(await assistant.listSessions())
            }}
            onDeleteSession={async (id) => {
              await assistant.deleteSession(id)
              const list = await assistant.listSessions()
              setSessions(list)
              if (activeSession?.id === id) {
                setActiveSession(list[0] ? await assistant.getSession(list[0].id) : null)
              }
            }}
            onSendMessage={handleSendMessage}
            onCancelRun={async (runId) => {
              await assistant.cancelRun(runId)
            }}
            onProbeToolCalling={async () => {
              await assistant.probeToolCalling()
              setStatus(await assistant.getStatus())
            }}
            onOpenArtifact={async (runId, artifactId, mode) => {
              await assistant.openArtifact({ runId, artifactId, mode })
            }}
            onUndoOrganize={async (batchId) => {
              await assistant.undoOrganize(batchId)
            }}
            onOpenPendingApproval={() => setMinimizedApprovalId(null)}
            onSwitchToScenarios={() => setTab('scenarios')}
          />
        )}

        {tab === 'scenarios' && (
          <ScenariosView
            status={status}
            scenarios={scenarios}
            activeRun={activeRun}
            liveText={liveText}
            onRunScenario={async (scenarioId, params) => {
              setLiveText('')
              setLiveReasoning('')
              const run = await assistant.runScenario({ scenarioId, params })
              setActiveRun(run)
            }}
            onCancelRun={async (runId) => {
              await assistant.cancelRun(runId)
            }}
            onOpenPendingApproval={() => setMinimizedApprovalId(null)}
            onOpenArtifact={async (runId, artifactId, mode) => {
              await assistant.openArtifact({ runId, artifactId, mode })
            }}
            onUndoOrganize={async (batchId) => {
              await assistant.undoOrganize(batchId)
            }}
            onAddAuthorizedDir={handleAddAuthorizedDir}
            onCreateScheduleFromScenario={(scenario, params) => {
              setScheduleDraft({ scenario, params })
              setTab('schedules')
            }}
          />
        )}

        {tab === 'schedules' && (
          <SchedulesView
            status={status}
            tasks={tasks}
            scenarios={scenarios}
            draftFromScenario={scheduleDraft}
            runningRunIdByTask={runningScheduleRunByTask}
            onClearDraft={() => setScheduleDraft(null)}
            onSaveTask={async (input: AssistantSaveScheduledTaskInput) => {
              await assistant.saveTask(input)
              setTasks(await assistant.listTasks())
            }}
            onDeleteTask={async (id) => {
              await assistant.deleteTask(id)
              setTasks(await assistant.listTasks())
            }}
            onToggleTask={async (id, en) => {
              await assistant.toggleTask(id, en)
              setTasks(await assistant.listTasks())
            }}
            onRunTaskNow={async (id) => {
              const run = await assistant.runTaskNow(id)
              setActiveRun(run)
              setInspectedRun(run)
              const [runList, taskList, st] = await Promise.all([
                assistant.listRuns({ limit: 100 }),
                assistant.listTasks(),
                assistant.getStatus()
              ])
              setRuns(runList)
              setTasks(taskList)
              setStatus(st)
              return run
            }}
            onSetPaused={async (paused) => {
              await assistant.setSchedulerPaused(paused)
              setStatus(await assistant.getStatus())
            }}
            onEnableAutoStart={async () => {
              await assistant.enableAutoStart()
              setStatus(await assistant.getStatus())
            }}
            onInspectRun={openRunById}
            onOpenAudit={async (runId) => {
              if (runId) {
                await openRunById(runId)
              } else {
                setRuns(await assistant.listRuns({ limit: 100 }))
                setTab('audit')
              }
            }}
          />
        )}

        {tab === 'audit' && (
          <AuditAndPermissionsView
            status={status}
            runs={runs}
            inspectedRun={inspectedRun}
            activeRunId={activeRun?.id}
            liveText={liveText}
            onCancelRun={async (runId) => {
              await assistant.cancelRun(runId)
            }}
            onSelectRun={async (runId) => {
              const r = await assistant.getRun(runId)
              setInspectedRun(r)
            }}
            onPromoteRun={async (runId) => {
              const s = await assistant.promoteRunToSession(runId)
              setSessions(await assistant.listSessions())
              setActiveSession(s)
              setTab('chat')
            }}
            onOpenPendingApproval={() => setMinimizedApprovalId(null)}
            onOpenArtifact={async (runId, artifactId, mode) => {
              await assistant.openArtifact({ runId, artifactId, mode })
            }}
            onUndoOrganize={async (batchId) => {
              await assistant.undoOrganize(batchId)
            }}
            onAddAuthorizedDir={async () => await handleAddAuthorizedDir()}
            onRemoveAuthorizedDir={async (dirPath) => {
              await assistant.removeAuthorizedDir(dirPath)
              setStatus(await assistant.getStatus())
            }}
            onRefreshRuns={async (source) => {
              setRuns(await assistant.listRuns({ ...(source ? { source } : {}), limit: 100 }))
            }}
          />
        )}
      </main>

      {pendingApproval && activePendingRun && (
        <ApprovalCard
          approval={pendingApproval}
          contextTitle={activePendingRun.title}
          minimized={isApprovalMinimized}
          onToggleMinimize={(min) => setMinimizedApprovalId(min ? pendingApproval.id : null)}
          onDecision={handleApproveAction}
        />
      )}
    </div>
  )
}
