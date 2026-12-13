import { useState } from 'react'
import type {
  AssistantApprovalDecisionInput,
  AssistantRunRecord,
  AssistantRunSummary,
  AssistantStatus
} from '@doujiao/plugin-sdk'
import { ApprovalCard } from './ApprovalCard'
import { ArtifactsBar } from './ArtifactsBar'

interface AuditAndPermissionsViewProps {
  status: AssistantStatus | null
  runs: AssistantRunSummary[]
  inspectedRun: AssistantRunRecord | null
  onSelectRun: (runId: string) => Promise<void>
  onPromoteRun: (runId: string) => Promise<void>
  onApproveAction: (input: AssistantApprovalDecisionInput) => Promise<void>
  onOpenArtifact: (runId: string, artifactId: string, mode: 'open' | 'reveal') => Promise<void>
  onUndoOrganize: (batchId: string) => Promise<void>
  onAddAuthorizedDir: () => Promise<string | undefined>
  onRemoveAuthorizedDir: (dirPath: string) => Promise<void>
  onRefreshRuns: (source?: AssistantRunSummary['source']) => Promise<void>
}

export function AuditAndPermissionsView(props: AuditAndPermissionsViewProps) {
  const [sourceFilter, setSourceFilter] = useState<'all' | 'chat' | 'scenario' | 'schedule'>('all')

  return (
    <div className="grid h-full min-h-0 flex-1 grid-cols-1 gap-4 overflow-y-auto p-5 lg:grid-cols-3">
      {/* 左侧 Run 审计时间线 */}
      <div className="space-y-3 rounded-2xl border border-slate-800 bg-slate-900/60 p-4">
        <div className="flex items-center justify-between">
          <span className="text-sm font-semibold text-slate-100">运行记录与审计</span>
          <select
            aria-label="筛选运行来源"
            value={sourceFilter}
            onChange={(e) => {
              const v = e.target.value as 'all' | 'chat' | 'scenario' | 'schedule'
              setSourceFilter(v)
              void props.onRefreshRuns(v === 'all' ? undefined : v)
            }}
            className="rounded-lg border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-slate-200"
          >
            <option value="all">全部来源</option>
            <option value="chat">对话</option>
            <option value="scenario">办公场景</option>
            <option value="schedule">定时任务</option>
          </select>
        </div>

        <div className="max-h-[420px] space-y-2 overflow-y-auto">
          {props.runs.length === 0 ? (
            <div className="py-8 text-center text-xs text-slate-500">暂无运行记录</div>
          ) : (
            props.runs.map((r) => (
              <button
                key={r.id}
                type="button"
                onClick={() => void props.onSelectRun(r.id)}
                className={`w-full rounded-xl border p-2.5 text-left text-xs ${
                  props.inspectedRun?.id === r.id
                    ? 'border-sky-500/70 bg-sky-600/15'
                    : 'border-slate-800 bg-slate-950/60 hover:border-slate-700'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-medium text-slate-100">{r.title}</span>
                  <span className="shrink-0 rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-300">
                    {r.status}
                  </span>
                </div>
                <div className="mt-1 flex items-center justify-between text-[11px] text-slate-400">
                  <span>{r.source} · {r.mode}</span>
                  <span>{new Date(r.createdAt).toLocaleString()}</span>
                </div>
              </button>
            ))
          )}
        </div>
      </div>

      {/* 中间 Run 详情与待审批 */}
      <div className="space-y-3 rounded-2xl border border-slate-800 bg-slate-900/60 p-4">
        <div className="flex items-center justify-between">
          <span className="text-sm font-semibold text-slate-100">执行详情</span>
          {props.inspectedRun && props.inspectedRun.source !== 'chat' && (
            <button
              type="button"
              onClick={() => void props.onPromoteRun(props.inspectedRun!.id)}
              className="rounded-lg bg-sky-600/20 px-2.5 py-1 text-xs text-sky-300 hover:bg-sky-600/30"
            >
              转为对话继续追问
            </button>
          )}
        </div>

        {!props.inspectedRun ? (
          <div className="py-12 text-center text-xs text-slate-500">选择左侧运行记录查看完整步骤、审批历史与产出</div>
        ) : (
          <div className="space-y-3 text-xs">
            <div className="rounded-xl bg-slate-950/70 p-3 text-slate-300">
              <div className="font-semibold text-slate-100">{props.inspectedRun.title}</div>
              <div className="mt-1 text-[11px] text-slate-400">
                Run ID: {props.inspectedRun.id} · 状态: {props.inspectedRun.status}
              </div>
            </div>

            {props.inspectedRun.pendingApproval && (
              <ApprovalCard approval={props.inspectedRun.pendingApproval} onDecision={props.onApproveAction} />
            )}

            <div className="space-y-1.5">
              {props.inspectedRun.steps.map((s) => (
                <div key={s.id} className="rounded-lg border border-slate-800 bg-slate-950/60 p-2">
                  <div className="flex justify-between font-medium text-slate-200">
                    <span>{s.title}</span>
                    <span className="text-slate-400">{s.status}</span>
                  </div>
                  {s.summary && <div className="mt-1 text-slate-400">{s.summary}</div>}
                  {s.error && <div className="mt-1 text-red-400">{s.error}</div>}
                </div>
              ))}
            </div>

            {props.inspectedRun.outputText && (
              <pre className="max-h-64 overflow-y-auto whitespace-pre-wrap rounded-xl border border-slate-800 bg-slate-950/70 p-3 font-sans text-slate-200">
                {props.inspectedRun.outputText}
              </pre>
            )}

            <ArtifactsBar
              runId={props.inspectedRun.id}
              artifacts={props.inspectedRun.artifacts}
              onOpenArtifact={props.onOpenArtifact}
              onUndoOrganize={props.onUndoOrganize}
            />
          </div>
        )}
      </div>

      {/* 右侧 授权目录与工具可用性 */}
      <div className="space-y-4">
        <div className="space-y-3 rounded-2xl border border-slate-800 bg-slate-900/60 p-4">
          <div className="flex items-center justify-between">
            <span className="text-sm font-semibold text-slate-100">已授权办公目录</span>
            <button
              type="button"
              onClick={() => void props.onAddAuthorizedDir()}
              className="rounded-lg bg-sky-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-sky-500"
            >
              + 添加目录
            </button>
          </div>
          <div className="space-y-2 text-xs">
            {(props.status?.authorizedDirs ?? []).length === 0 ? (
              <div className="text-slate-500">尚未添加授权目录，系统盘根目录与系统目录已禁止授权。</div>
            ) : (
              props.status!.authorizedDirs.map((dir) => (
                <div
                  key={dir}
                  className="flex items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950/70 px-3 py-2"
                >
                  <span className="truncate text-slate-200">{dir}</span>
                  <button
                    type="button"
                    onClick={() => void props.onRemoveAuthorizedDir(dir)}
                    className="shrink-0 text-red-400 hover:underline"
                  >
                    移除
                  </button>
                </div>
              ))
            )}
          </div>
        </div>

        <div className="space-y-2 rounded-2xl border border-slate-800 bg-slate-900/60 p-4">
          <div className="text-sm font-semibold text-slate-100">
            内部工具可用状态（{props.status?.tools.length ?? 0} 个）
          </div>
          <div className="max-h-72 space-y-1.5 overflow-y-auto text-xs">
            {(props.status?.tools ?? []).map((t) => (
              <div
                key={t.name}
                className="flex items-center justify-between gap-2 rounded-lg border border-slate-800/80 bg-slate-950/60 px-2.5 py-1.5"
              >
                <div className="min-w-0">
                  <div className="truncate font-medium text-slate-200">{t.title}</div>
                  <div className="truncate text-[10px] text-slate-500">
                    {t.name} · {t.pluginId} · {t.riskClass}
                  </div>
                </div>
                <span
                  className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] ${
                    t.available ? 'bg-emerald-500/20 text-emerald-300' : 'bg-slate-800 text-slate-400'
                  }`}
                >
                  {t.available ? '可用' : '插件未启用'}
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}
