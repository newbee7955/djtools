import { useEffect, useState } from 'react'
import type {
  AssistantApprovalDecisionInput,
  AssistantRunRecord,
  AssistantScenarioDescriptor,
  AssistantStatus
} from '@doujiao/plugin-sdk'
import { ApprovalCard } from './ApprovalCard'
import { ArtifactsBar } from './ArtifactsBar'

interface ScenariosViewProps {
  status: AssistantStatus | null
  scenarios: AssistantScenarioDescriptor[]
  activeRun: AssistantRunRecord | null
  liveText: string
  onRunScenario: (scenarioId: AssistantScenarioDescriptor['id'], params: Record<string, unknown>) => Promise<void>
  onCancelRun: (runId: string) => Promise<void>
  onApproveAction: (input: AssistantApprovalDecisionInput) => Promise<void>
  onOpenArtifact: (runId: string, artifactId: string, mode: 'open' | 'reveal') => Promise<void>
  onUndoOrganize: (batchId: string) => Promise<void>
  onAddAuthorizedDir: () => Promise<string | undefined>
  onCreateScheduleFromScenario: (scenario: AssistantScenarioDescriptor, params: Record<string, unknown>) => void
}

export function ScenariosView(props: ScenariosViewProps) {
  const [selectedId, setSelectedId] = useState<string>('weekly-report')
  const [formValues, setFormValues] = useState<Record<string, unknown>>({})
  const [runningSubmit, setRunningSubmit] = useState(false)

  const selected = props.scenarios.find((s) => s.id === selectedId) ?? props.scenarios[0] ?? null

  useEffect(() => {
    if (!selected) return
    const defaults: Record<string, unknown> = {}
    for (const f of selected.fields) {
      if (f.defaultValue !== undefined) defaults[f.key] = f.defaultValue
      else if (f.type === 'authorized-dir' && props.status?.authorizedDirs[0]) {
        defaults[f.key] = props.status.authorizedDirs[0]
      }
    }
    setFormValues(defaults)
  }, [selected?.id])

  if (!selected) {
    return <div className="p-6 text-sm text-slate-400">正在加载预制办公场景...</div>
  }

  const updateField = (key: string, value: unknown) => {
    setFormValues((prev) => ({ ...prev, [key]: value }))
  }

  const handleRun = async () => {
    setRunningSubmit(true)
    try {
      await props.onRunScenario(selected.id, formValues)
    } finally {
      setRunningSubmit(false)
    }
  }

  const showingRun = props.activeRun && props.activeRun.scenarioId === selected.id ? props.activeRun : null
  const isBusy =
    showingRun &&
    (showingRun.status === 'running' || showingRun.status === 'queued' || showingRun.status === 'awaiting_approval')

  return (
    <div className="flex h-full min-h-0 flex-1 overflow-hidden">
      {/* 左侧 7 个场景卡片列表 */}
      <aside className="w-72 shrink-0 space-y-2 overflow-y-auto border-r border-slate-800 bg-slate-900/50 p-3">
        <div className="px-1 text-xs font-semibold text-slate-400">预制办公与排障场景（7 个）</div>
        {props.scenarios.map((s) => {
          const active = s.id === selected.id
          return (
            <button
              key={s.id}
              type="button"
              onClick={() => setSelectedId(s.id)}
              className={`w-full rounded-xl border p-3 text-left transition ${
                active
                  ? 'border-sky-500/70 bg-sky-600/15 text-slate-100'
                  : 'border-slate-800 bg-slate-950/60 text-slate-300 hover:border-slate-700'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-semibold">{s.name}</span>
                <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400">
                  {s.category === 'diag' ? '排障' : '办公'}
                </span>
              </div>
              <p className="mt-1 line-clamp-2 text-xs text-slate-400">{s.description}</p>
            </button>
          )
        })}
      </aside>

      {/* 右侧参数表单与执行状态 */}
      <section className="flex-1 space-y-4 overflow-y-auto p-5">
        <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-slate-100">{selected.name}</h2>
              <p className="mt-1 text-xs text-slate-400">{selected.description}</p>
            </div>
            <div className="flex items-center gap-2">
              {selected.supportsSchedule && (
                <button
                  type="button"
                  onClick={() => props.onCreateScheduleFromScenario(selected, formValues)}
                  className="rounded-xl border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700"
                >
                  设为定时任务
                </button>
              )}
              {isBusy ? (
                <button
                  type="button"
                  onClick={() => showingRun && void props.onCancelRun(showingRun.id)}
                  className="rounded-xl bg-red-600 px-4 py-2 text-xs font-semibold text-white hover:bg-red-500"
                >
                  取消运行
                </button>
              ) : (
                <button
                  type="button"
                  disabled={runningSubmit}
                  onClick={() => void handleRun()}
                  className="rounded-xl bg-sky-600 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-500 disabled:opacity-40"
                >
                  {runningSubmit ? '启动中...' : '立即运行'}
                </button>
              )}
            </div>
          </div>

          <div className="mt-4 grid gap-4 md:grid-cols-2">
            {selected.fields.map((field) => {
              const val = formValues[field.key]
              if (field.type === 'boolean') {
                return (
                  <label
                    key={field.key}
                    className="flex cursor-pointer items-center gap-2 rounded-xl border border-slate-800 bg-slate-950/60 px-3 py-2.5 text-xs text-slate-200"
                  >
                    <input
                      type="checkbox"
                      checked={Boolean(val)}
                      onChange={(e) => updateField(field.key, e.target.checked)}
                    />
                    <span>{field.label}</span>
                  </label>
                )
              }
              if (field.type === 'select') {
                return (
                  <div key={field.key} className="space-y-1">
                    <label className="block text-xs text-slate-400">{field.label}</label>
                    <select
                      aria-label={field.label}
                      value={String(val ?? field.defaultValue ?? '')}
                      onChange={(e) => updateField(field.key, e.target.value)}
                      className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100"
                    >
                      {(field.options ?? []).map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>
                )
              }
              if (field.type === 'multi-select') {
                const arr = Array.isArray(val) ? val.map(String) : []
                return (
                  <div key={field.key} className="space-y-1 md:col-span-2">
                    <div className="text-xs text-slate-400">{field.label}</div>
                    <div className="flex flex-wrap gap-2">
                      {(field.options ?? []).map((opt) => {
                        const checked = arr.includes(opt.value)
                        return (
                          <label
                            key={opt.value}
                            className="flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-950/70 px-2.5 py-1.5 text-xs text-slate-200"
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) => {
                                const next = e.target.checked
                                  ? [...arr, opt.value]
                                  : arr.filter((x) => x !== opt.value)
                                updateField(field.key, next)
                              }}
                            />
                            {opt.label}
                          </label>
                        )
                      })}
                    </div>
                  </div>
                )
              }
              if (field.type === 'authorized-dir') {
                const dirs = props.status?.authorizedDirs ?? []
                return (
                  <div key={field.key} className="space-y-1">
                    <label className="block text-xs text-slate-400">{field.label}</label>
                    <div className="flex gap-2">
                      <select
                        aria-label={field.label}
                        value={String(val ?? '')}
                        onChange={(e) => updateField(field.key, e.target.value)}
                        className="flex-1 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100"
                      >
                        <option value="">请选择已授权目录...</option>
                        {dirs.map((d) => (
                          <option key={d} value={d}>
                            {d}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        onClick={async () => {
                          const added = await props.onAddAuthorizedDir()
                          if (added) updateField(field.key, added)
                        }}
                        className="rounded-xl border border-slate-700 bg-slate-800 px-3 py-2 text-xs text-slate-200 hover:bg-slate-700"
                      >
                        + 授权目录
                      </button>
                    </div>
                  </div>
                )
              }
              if (field.type === 'files') {
                return (
                  <div key={field.key} className="space-y-1 md:col-span-2">
                    <label className="block text-xs text-slate-400">{field.label}</label>
                    <textarea
                      aria-label={field.label}
                      rows={2}
                      value={Array.isArray(val) ? val.join('\n') : String(val ?? '')}
                      onChange={(e) => updateField(field.key, e.target.value)}
                      placeholder="每行一个授权目录内的文件绝对路径..."
                      className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100"
                    />
                  </div>
                )
              }
              return (
                <div key={field.key} className="space-y-1">
                  <label className="block text-xs text-slate-400">{field.label}</label>
                  <input
                    aria-label={field.label}
                    type={field.type === 'number' ? 'number' : 'text'}
                    value={String(val ?? '')}
                    placeholder={field.placeholder}
                    onChange={(e) =>
                      updateField(field.key, field.type === 'number' ? Number(e.target.value) : e.target.value)
                    }
                    className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-slate-100"
                  />
                </div>
              )
            })}
          </div>
        </div>

        {/* 场景执行进度与结果 */}
        {showingRun && (
          <div className="space-y-3 rounded-2xl border border-slate-800 bg-slate-900/60 p-5">
            <div className="flex items-center justify-between">
              <span className="text-sm font-semibold text-slate-100">执行步骤进度</span>
              <span className="rounded bg-slate-800 px-2 py-0.5 text-xs text-slate-300">
                状态：{showingRun.status}
              </span>
            </div>
            <div className="space-y-2">
              {showingRun.steps.map((step) => (
                <div
                  key={step.id}
                  className="flex items-center justify-between rounded-xl border border-slate-800/90 bg-slate-950/70 px-3 py-2 text-xs"
                >
                  <div>
                    <span className="font-medium text-slate-200">
                      {step.index + 1}. {step.title}
                    </span>
                    {step.summary && <span className="ml-2 text-slate-400">— {step.summary}</span>}
                    {step.error && <span className="ml-2 text-red-400">错误：{step.error}</span>}
                  </div>
                  <span className="text-[11px] text-slate-400">{step.status}</span>
                </div>
              ))}
            </div>

            {showingRun.pendingApproval && (
              <ApprovalCard approval={showingRun.pendingApproval} onDecision={props.onApproveAction} />
            )}

            {(showingRun.outputText || props.liveText) && (
              <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-4 text-xs leading-relaxed text-slate-200">
                <pre className="whitespace-pre-wrap font-sans">{showingRun.outputText || props.liveText}</pre>
              </div>
            )}

            {showingRun.error && (
              <div className="rounded-xl border border-red-500/40 bg-red-950/30 px-3 py-2 text-xs text-red-200">
                {showingRun.error}
              </div>
            )}

            <ArtifactsBar
              runId={showingRun.id}
              artifacts={showingRun.artifacts}
              onOpenArtifact={props.onOpenArtifact}
              onUndoOrganize={props.onUndoOrganize}
            />
          </div>
        )}
      </section>
    </div>
  )
}
