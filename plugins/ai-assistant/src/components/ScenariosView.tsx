import { useEffect, useState } from 'react'
import type {
  AssistantRunRecord,
  AssistantScenarioDescriptor,
  AssistantStatus
} from '@doujiao/plugin-sdk'
import { ArtifactsBar } from './ArtifactsBar'
import { MarkdownContent } from './MarkdownContent'

interface ScenariosViewProps {
  status: AssistantStatus | null
  scenarios: AssistantScenarioDescriptor[]
  activeRun: AssistantRunRecord | null
  liveText: string
  onRunScenario: (scenarioId: AssistantScenarioDescriptor['id'], params: Record<string, unknown>) => Promise<void>
  onCancelRun: (runId: string) => Promise<void>
  onOpenPendingApproval: () => void
  onOpenArtifact: (runId: string, artifactId: string, mode: 'open' | 'reveal') => Promise<void>
  onUndoOrganize: (batchId: string) => Promise<void>
  onAddAuthorizedDir: () => Promise<string | undefined>
  onCreateScheduleFromScenario: (scenario: AssistantScenarioDescriptor, params: Record<string, unknown>) => void
}

function stepBadgeClass(status: string): string {
  if (status === 'completed') return 'aa-badge aa-badge-ok'
  if (status === 'failed') return 'aa-badge aa-badge-danger'
  if (status === 'awaiting_approval') return 'aa-badge aa-badge-warn'
  if (status === 'running') return 'aa-badge aa-badge-info'
  return 'aa-badge aa-badge-muted'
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
    return <div className="p-6 text-sm aa-text-muted">正在加载预制办公场景...</div>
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
      <aside className="aa-sidebar w-72 shrink-0 space-y-2 overflow-y-auto p-3">
        <div className="px-1 text-xs font-semibold aa-text-muted">预制办公与排障场景（7 个）</div>
        {props.scenarios.map((s) => {
          const active = s.id === selected.id
          return (
            <button
              key={s.id}
              type="button"
              onClick={() => setSelectedId(s.id)}
              className={`w-full rounded-xl p-3 text-left ${
                active ? 'aa-scenario-card aa-scenario-card-active' : 'aa-scenario-card'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-semibold aa-text-heading">{s.name}</span>
                <span className="aa-badge aa-badge-muted">
                  {s.category === 'diag' ? '排障' : '办公'}
                </span>
              </div>
              <p className="mt-1 line-clamp-2 text-xs aa-text-muted">{s.description}</p>
            </button>
          )
        })}
      </aside>

      {/* 右侧参数表单与执行状态 */}
      <section className="flex-1 space-y-4 overflow-y-auto p-5">
        <div className="aa-card rounded-2xl p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold aa-text-heading">{selected.name}</h2>
              <p className="mt-1 text-xs aa-text-muted">{selected.description}</p>
            </div>
            <div className="flex items-center gap-2">
              {selected.supportsSchedule && (
                <button
                  type="button"
                  onClick={() => props.onCreateScheduleFromScenario(selected, formValues)}
                  className="aa-btn"
                >
                  设为定时任务
                </button>
              )}
              {isBusy ? (
                <button
                  type="button"
                  onClick={() => showingRun && void props.onCancelRun(showingRun.id)}
                  className="aa-btn aa-btn-danger-solid"
                >
                  取消运行
                </button>
              ) : (
                <button
                  type="button"
                  disabled={runningSubmit}
                  onClick={() => void handleRun()}
                  className="aa-btn aa-btn-primary"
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
                    className="aa-subcard flex cursor-pointer items-center gap-2 rounded-xl px-3 py-2.5 text-xs aa-text-secondary"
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
                    <label className="block text-xs aa-text-muted">{field.label}</label>
                    <select
                      aria-label={field.label}
                      value={String(val ?? field.defaultValue ?? '')}
                      onChange={(e) => updateField(field.key, e.target.value)}
                      className="aa-select w-full rounded-xl px-3 py-2 text-xs"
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
                    <div className="text-xs aa-text-muted">{field.label}</div>
                    <div className="flex flex-wrap gap-2">
                      {(field.options ?? []).map((opt) => {
                        const checked = arr.includes(opt.value)
                        return (
                          <label
                            key={opt.value}
                            className="aa-subcard flex cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs aa-text-secondary"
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
                    <label className="block text-xs aa-text-muted">{field.label}</label>
                    <div className="flex gap-2">
                      <select
                        aria-label={field.label}
                        value={String(val ?? '')}
                        onChange={(e) => updateField(field.key, e.target.value)}
                        className="aa-select flex-1 rounded-xl px-3 py-2 text-xs"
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
                        className="aa-btn"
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
                    <label className="block text-xs aa-text-muted">{field.label}</label>
                    <textarea
                      aria-label={field.label}
                      rows={2}
                      value={Array.isArray(val) ? val.join('\n') : String(val ?? '')}
                      onChange={(e) => updateField(field.key, e.target.value)}
                      placeholder="每行一个授权目录内的文件绝对路径..."
                      className="aa-textarea w-full rounded-xl px-3 py-2 text-xs"
                    />
                  </div>
                )
              }
              return (
                <div key={field.key} className="space-y-1">
                  <label className="block text-xs aa-text-muted">{field.label}</label>
                  <input
                    aria-label={field.label}
                    type={field.type === 'number' ? 'number' : 'text'}
                    value={String(val ?? '')}
                    placeholder={field.placeholder}
                    onChange={(e) =>
                      updateField(field.key, field.type === 'number' ? Number(e.target.value) : e.target.value)
                    }
                    className="aa-input w-full rounded-xl px-3 py-2 text-xs"
                  />
                </div>
              )
            })}
          </div>
        </div>

        {/* 场景执行进度与结果 */}
        {showingRun && (
          <div className="aa-card space-y-3 rounded-2xl p-5">
            <div className="flex items-center justify-between">
              <span className="text-sm font-semibold aa-text-heading">执行步骤进度</span>
              <span className={stepBadgeClass(showingRun.status)}>状态：{showingRun.status}</span>
            </div>

            {showingRun.pendingApproval && (
              <div className="aa-banner-warn flex items-center justify-between gap-2 rounded-xl px-3.5 py-2.5 text-xs">
                <span>存在待确认操作：{showingRun.pendingApproval.title}</span>
                <button
                  type="button"
                  onClick={props.onOpenPendingApproval}
                  className="aa-btn aa-btn-sm aa-btn-primary"
                >
                  打开确认弹窗
                </button>
              </div>
            )}

            <div className="space-y-2">
              {showingRun.steps.map((step) => (
                <div
                  key={step.id}
                  className="aa-subcard flex items-center justify-between gap-3 rounded-xl px-3 py-2 text-xs"
                >
                  <div className="min-w-0">
                    <span className="font-medium aa-text-heading">
                      {step.index + 1}. {step.title}
                    </span>
                    {step.summary && <span className="ml-2 aa-text-muted">— {step.summary}</span>}
                    {step.error && <span className="ml-2 aa-text-danger">错误：{step.error}</span>}
                  </div>
                  <span className={stepBadgeClass(step.status)}>{step.status}</span>
                </div>
              ))}
            </div>

            {(showingRun.outputText || props.liveText) && (
              <div className="aa-subcard rounded-xl p-4">
                <MarkdownContent content={showingRun.outputText || props.liveText} />
              </div>
            )}

            {showingRun.error && (
              <div className="aa-banner-danger rounded-xl px-3 py-2 text-xs">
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
