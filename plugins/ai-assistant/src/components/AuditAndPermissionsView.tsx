import { useState } from 'react'
import type {
  AssistantRunRecord,
  AssistantRunSummary,
  AssistantStatus
} from '@doujiao/plugin-sdk'
import { ArtifactsBar } from './ArtifactsBar'
import { MarkdownContent } from './MarkdownContent'

interface AuditAndPermissionsViewProps {
  status: AssistantStatus | null
  runs: AssistantRunSummary[]
  inspectedRun: AssistantRunRecord | null
  onSelectRun: (runId: string) => Promise<void>
  onPromoteRun: (runId: string) => Promise<void>
  onOpenPendingApproval: () => void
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
      <div className="aa-card space-y-3 rounded-2xl p-4">
        <div className="flex items-center justify-between">
          <span className="text-sm font-semibold aa-text-heading">运行记录与审计</span>
          <select
            aria-label="筛选运行来源"
            value={sourceFilter}
            onChange={(e) => {
              const v = e.target.value as 'all' | 'chat' | 'scenario' | 'schedule'
              setSourceFilter(v)
              void props.onRefreshRuns(v === 'all' ? undefined : v)
            }}
            className="aa-select rounded-lg px-2 py-1 text-xs"
          >
            <option value="all">全部来源</option>
            <option value="chat">对话</option>
            <option value="scenario">办公场景</option>
            <option value="schedule">定时任务</option>
          </select>
        </div>

        <div className="max-h-[460px] space-y-2 overflow-y-auto">
          {props.runs.length === 0 ? (
            <div className="py-8 text-center text-xs aa-text-subtle">暂无运行记录</div>
          ) : (
            props.runs.map((r) => (
              <button
                key={r.id}
                type="button"
                onClick={() => void props.onSelectRun(r.id)}
                className={`w-full rounded-xl p-2.5 text-left text-xs ${
                  props.inspectedRun?.id === r.id
                    ? 'aa-scenario-card aa-scenario-card-active'
                    : 'aa-scenario-card'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-medium aa-text-heading">{r.title}</span>
                  <span className="aa-badge aa-badge-muted shrink-0">{r.status}</span>
                </div>
                <div className="mt-1 flex items-center justify-between text-[11px] aa-text-muted">
                  <span>{r.source} · {r.mode}</span>
                  <span>{new Date(r.createdAt).toLocaleString()}</span>
                </div>
              </button>
            ))
          )}
        </div>
      </div>

      {/* 中间 Run 详情与待审批 */}
      <div className="aa-card space-y-3 rounded-2xl p-4">
        <div className="flex items-center justify-between gap-2">
          <span className="text-sm font-semibold aa-text-heading">执行详情</span>
          {props.inspectedRun && props.inspectedRun.source !== 'chat' && (
            <button
              type="button"
              onClick={() => void props.onPromoteRun(props.inspectedRun!.id)}
              className="aa-btn aa-btn-sm aa-btn-soft"
            >
              转为对话继续追问
            </button>
          )}
        </div>

        {!props.inspectedRun ? (
          <div className="py-12 text-center text-xs aa-text-subtle">选择左侧运行记录查看完整步骤、审批历史与产出</div>
        ) : (
          <div className="space-y-3 text-xs">
            <div className="aa-subcard rounded-xl p-3">
              <div className="font-semibold aa-text-heading">{props.inspectedRun.title}</div>
              <div className="mt-1 text-[11px] aa-text-muted">
                Run ID: {props.inspectedRun.id} · 状态: {props.inspectedRun.status}
              </div>
            </div>

            {props.inspectedRun.pendingApproval && (
              <div className="aa-banner-warn flex items-center justify-between gap-2 rounded-xl px-3 py-2.5 text-xs">
                <span className="truncate">
                  待确认操作：{props.inspectedRun.pendingApproval.title} ({props.inspectedRun.pendingApproval.toolName})
                </span>
                <button
                  type="button"
                  onClick={props.onOpenPendingApproval}
                  className="aa-btn aa-btn-sm aa-btn-primary shrink-0"
                >
                  打开确认弹窗
                </button>
              </div>
            )}

            <div className="space-y-1.5">
              {props.inspectedRun.steps.map((s) => (
                <div key={s.id} className="aa-subcard rounded-lg p-2.5">
                  <div className="flex justify-between font-medium aa-text-heading">
                    <span>{s.title}</span>
                    <span className="aa-text-muted">{s.status}</span>
                  </div>
                  {s.summary && <div className="mt-1 aa-text-muted">{s.summary}</div>}
                  {s.error && <div className="mt-1 aa-text-danger">{s.error}</div>}
                </div>
              ))}
            </div>

            {props.inspectedRun.outputText && (
              <div className="aa-subcard max-h-72 overflow-y-auto rounded-xl p-3.5">
                <MarkdownContent content={props.inspectedRun.outputText} />
              </div>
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
        <div className="aa-card space-y-3 rounded-2xl p-4">
          <div className="flex items-center justify-between">
            <span className="text-sm font-semibold aa-text-heading">已授权办公目录</span>
            <button
              type="button"
              onClick={() => void props.onAddAuthorizedDir()}
              className="aa-btn aa-btn-sm aa-btn-primary"
            >
              + 添加目录
            </button>
          </div>
          <div className="space-y-2 text-xs">
            {(props.status?.authorizedDirs ?? []).length === 0 ? (
              <div className="aa-text-subtle">尚未添加授权目录，系统盘根目录与系统目录已禁止授权。</div>
            ) : (
              props.status!.authorizedDirs.map((dir) => (
                <div
                  key={dir}
                  className="aa-subcard flex items-center justify-between gap-2 rounded-lg px-3 py-2"
                >
                  <span className="truncate aa-text-secondary">{dir}</span>
                  <button
                    type="button"
                    onClick={() => void props.onRemoveAuthorizedDir(dir)}
                    className="aa-btn aa-btn-sm aa-btn-danger-soft shrink-0"
                  >
                    移除
                  </button>
                </div>
              ))
            )}
          </div>
        </div>

        <div className="aa-card space-y-2 rounded-2xl p-4">
          <div className="text-sm font-semibold aa-text-heading">
            内部工具可用状态（{props.status?.tools.length ?? 0} 个）
          </div>
          <div className="max-h-72 space-y-1.5 overflow-y-auto text-xs">
            {(props.status?.tools ?? []).map((t) => (
              <div
                key={t.name}
                className="aa-subcard flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5"
              >
                <div className="min-w-0">
                  <div className="truncate font-medium aa-text-heading">{t.title}</div>
                  <div className="truncate text-[10px] aa-text-subtle">
                    {t.name} · {t.pluginId} · {t.riskClass}
                  </div>
                </div>
                <span className={`aa-badge shrink-0 ${t.available ? 'aa-badge-ok' : 'aa-badge-muted'}`}>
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
