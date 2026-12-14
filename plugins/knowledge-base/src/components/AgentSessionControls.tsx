import React, { useState } from 'react'
import type { KbAgentKind, KbAgentSettings, KbAgentSnapshot, KbAgentState } from '@doujiao/plugin-sdk'
import { AGENT_KIND_LABELS, type AgentProject, type AgentStatusFilter, type AgentTaskFilters } from '../utils/agent-sessions'
import { formatDateTime } from '../utils/format'

export const AGENT_STATE_META: Record<KbAgentState, { label: string; badge: string }> = {
  new: { label: '新增', badge: 'kb-badge-info' },
  updated: { label: '有更新', badge: 'kb-badge-info' },
  failed: { label: '待重试', badge: 'kb-badge-danger' },
  review: { label: '待审核', badge: 'kb-badge-warn' },
  done: { label: '已完成', badge: 'kb-badge-ok' },
  ignored: { label: '已忽略', badge: 'kb-badge-muted' },
  unavailable: { label: '来源异常', badge: 'kb-badge-danger' }
}

const AGENT_KINDS = Object.keys(AGENT_KIND_LABELS) as KbAgentKind[]

interface SourceControlsProps {
  snapshot: KbAgentSnapshot
  disabled: boolean
  onSettings: (settings: KbAgentSettings) => void
  onChooseRoot: (kind: KbAgentKind, mode: 'file' | 'directory' | 'reset') => void
}

export function AgentSessionSources({ snapshot, disabled, onSettings, onChooseRoot }: SourceControlsProps) {
  const { autoScan, enabled, roots, tasks } = snapshot
  const [open, setOpen] = useState(enabled.length === 0)
  return (
    <details className="kb-agent-sources" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="kb-section-title">来源设置 · {enabled.length} 项已启用</summary>
      <div className="kb-agent-flow">
        <div className="kb-agent-actions">
          {enabled.length === 0 && (
            <button type="button" className="kb-btn kb-btn-sm kb-btn-primary" disabled={disabled}
              onClick={() => onSettings({ enabled: AGENT_KINDS.filter((kind) => kind !== 'chatgpt'), autoScan })}>
              启用并扫描本机来源
            </button>
          )}
          <label className="kb-agent-check">
            <input
              type="checkbox"
              checked={autoScan}
              disabled={disabled}
              onChange={(event) => onSettings({ enabled, autoScan: event.currentTarget.checked })}
            />
            自动扫描已启用来源
          </label>
        </div>
        <div className="kb-agent-source-grid">
          {AGENT_KINDS.map((kind) => {
            const active = enabled.includes(kind)
            const rootNames = [...new Set(roots.filter((root) => root.kind === kind).map((root) => root.name))]
            const sourceTasks = tasks.filter((task) => task.kind === kind)
            const count = sourceTasks.filter((task) => !task.parentId).length
            const unavailable = sourceTasks.filter((task) => task.state === 'unavailable').length
            return (
              <div className="kb-agent-source" key={kind}>
                <label className="kb-agent-check kb-section-title">
                  <input
                    type="checkbox"
                    disabled={disabled}
                    checked={active}
                    onChange={(event) => onSettings({
                      autoScan,
                      enabled: event.currentTarget.checked ? [...enabled, kind] : enabled.filter((item) => item !== kind)
                    })}
                  />
                  {AGENT_KIND_LABELS[kind]}
                </label>
                <p className="kb-card-desc">
                  {rootNames.length > 0 ? rootNames.join('、') : kind === 'chatgpt' ? '尚未选择导出文件或目录' : '默认本机目录'}
                </p>
                {active && (
                  <p className="kb-agent-meta">{count} 个主会话{unavailable > 0 && ` · ${unavailable} 个来源异常`}</p>
                )}
                <div className="kb-agent-actions">
                  {kind === 'chatgpt' && (
                    <button type="button" className="kb-btn kb-btn-sm" disabled={disabled} onClick={() => onChooseRoot(kind, 'file')}>
                      选择导出文件
                    </button>
                  )}
                  <button type="button" className="kb-btn kb-btn-sm" disabled={disabled} onClick={() => onChooseRoot(kind, 'directory')}>
                    {kind === 'chatgpt' ? '选择导出目录' : '更换目录'}
                  </button>
                  {rootNames.length > 0 && (
                    <button type="button" className="kb-btn kb-btn-sm" disabled={disabled} onClick={() => onChooseRoot(kind, 'reset')}>
                      {kind === 'chatgpt' ? '移除导出来源' : '恢复默认目录'}
                    </button>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      </div>
    </details>
  )
}

interface FiltersProps {
  projects: AgentProject[]
  filters: AgentTaskFilters
  lastScan?: string
  onChange: (filters: AgentTaskFilters) => void
}

export function AgentSessionFilters({ filters, projects, lastScan, onChange }: FiltersProps) {
  const current = projects.find(p => p.key === filters.projectKey)
  return (
    <div className="kb-agent-flow">
      <div className="kb-agent-topline">
        <h2>会话清单</h2>
        <span className="kb-agent-meta">{lastScan ? `上次扫描 ${formatDateTime(lastScan)}` : '尚未扫描'}</span>
      </div>
      <div className="kb-agent-filters">
        <label className="kb-field">
          <span>状态</span>
          <select
            className="kb-select"
            aria-label="状态"
            value={filters.state ?? 'pending'}
            onChange={(event) => onChange({ ...filters, state: event.currentTarget.value as AgentStatusFilter })}
          >
            <option value="pending">待处理</option>
            <option value="all">全部状态</option>
            {Object.entries(AGENT_STATE_META).map(([state, { label }]) => <option key={state} value={state}>{label}</option>)}
            <option value="done-unpublished">已完成但未入库</option>
          </select>
        </label>
        <label className="kb-field">
          <span>来源</span>
          <select
            className="kb-select"
            value={filters.kind ?? ''}
            onChange={(event) => onChange({ ...filters, projectKey: undefined, kind: event.currentTarget.value as KbAgentKind | '' })}
          >
            <option value="">全部来源</option>
            {AGENT_KINDS.map((kind) => <option key={kind} value={kind}>{AGENT_KIND_LABELS[kind]}</option>)}
          </select>
        </label>
        <label className="kb-field">
          <span>项目</span>
          <select className="kb-select" aria-label="项目" value={filters.projectKey ?? ''} title={current?.path ?? current?.name}
            onChange={(event) => onChange({ ...filters, projectKey: event.currentTarget.value })}>
            <option value="">全部项目</option>
            {filters.projectKey && !current && <option value={filters.projectKey}>所选项目（0）</option>}
            {projects.map(p => <option key={p.key} value={p.key}>
              {p.name}（{p.count}）{p.path && ' · ' + p.path}
            </option>)}
          </select>
        </label>
        <label className="kb-field">
          <span>关键词</span>
          <input className="kb-input" type="search" placeholder="搜索标题、项目、路径或 UUID" value={filters.query ?? ''}
            onChange={(event) => onChange({ ...filters, query: event.currentTarget.value })} />
        </label>
        <label className="kb-field">
          <span>活动起始日期</span>
          <input className="kb-input" type="date" value={filters.dateFrom ?? ''} max={filters.dateTo}
            onChange={(event) => onChange({ ...filters, dateFrom: event.currentTarget.value })} />
        </label>
        <label className="kb-field">
          <span>活动结束日期</span>
          <input className="kb-input" type="date" value={filters.dateTo ?? ''} min={filters.dateFrom}
            onChange={(event) => onChange({ ...filters, dateTo: event.currentTarget.value })} />
        </label>
        <label className="kb-field">
          <span>归档</span>
          <select className="kb-select" value={filters.archived ?? ''}
            onChange={(event) => onChange({ ...filters, archived: event.currentTarget.value as AgentTaskFilters['archived'] })}>
            <option value="">全部会话</option>
            <option value="active">未归档</option>
            <option value="archived">已归档</option>
          </select>
        </label>
      </div>
      <div className="kb-agent-actions">
        <label className="kb-agent-check">
          <input type="checkbox" checked={filters.includeChildren === true}
            onChange={(event) => onChange({ ...filters, includeChildren: event.currentTarget.checked })} />
          显示子会话
        </label>
        <button type="button" className="kb-btn kb-btn-sm" onClick={() => onChange({ includeChildren: false })}>
          重置筛选
        </button>
      </div>
    </div>
  )
}
