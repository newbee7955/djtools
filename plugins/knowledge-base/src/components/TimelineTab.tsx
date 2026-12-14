import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  KbEntryType,
  KbEntryTypeConfig,
  KbSourceType,
  KbStatusResponse,
  KbTimelineDayGroup,
  KbTimelineRequest,
  KbTimelineResponse,
  KbTopicEvolutionNode,
  KbTopicEvolutionResponse
} from '@doujiao/plugin-sdk'
import {
  TIMELINE_KIND_META,
  SOURCE_TYPE_LABELS,
  extractEntryDisplayTitle,
  formatDateTime,
  formatShortDate,
  formatTimeOnly,
  getEntryTypeLabel,
  getEntryTypeOptions
} from '../utils/format'

interface TimelineTabProps {
  status: KbStatusResponse | null
  entryTypes?: KbEntryTypeConfig[]
  active: boolean
  indexRevision: number
  evolutionTarget: { path: string; seq: number } | null
  onGetTimeline: (req?: KbTimelineRequest) => Promise<KbTimelineResponse>
  onGetTopicEvolution: (relativePath: string) => Promise<KbTopicEvolutionResponse>
  onOpenEntry: (relativePath: string, heading?: string) => Promise<void>
}

type TimelineViewMode = 'global' | 'evolution'

const PAGE_SIZE = 50

function mergeDayGroups(
  existing: KbTimelineDayGroup[],
  incoming: KbTimelineDayGroup[]
): KbTimelineDayGroup[] {
  const map = new Map<string, KbTimelineDayGroup['events']>()
  const seenIds = new Set<string>()

  for (const group of existing) {
    const items = [...group.events]
    for (const ev of items) seenIds.add(ev.id)
    map.set(group.date, items)
  }

  for (const group of incoming) {
    let bucket = map.get(group.date)
    if (!bucket) {
      bucket = []
      map.set(group.date, bucket)
    }
    for (const ev of group.events) {
      if (!seenIds.has(ev.id)) {
        seenIds.add(ev.id)
        bucket.push(ev)
      }
    }
  }

  return [...map.entries()]
    .sort(([a], [b]) => (a < b ? 1 : a > b ? -1 : 0))
    .map(([date, events]) => ({ date, events }))
}

export function TimelineTab({
  status,
  entryTypes,
  active,
  indexRevision,
  evolutionTarget,
  onGetTimeline,
  onGetTopicEvolution,
  onOpenEntry
}: TimelineTabProps) {
  const effectiveEntryTypes = entryTypes ?? status?.config.entryTypes
  const entryTypeOptions = useMemo(() => getEntryTypeOptions(effectiveEntryTypes), [effectiveEntryTypes])
  const [mode, setMode] = useState<TimelineViewMode>('global')

  // Global timeline state
  const [spaceFilter, setSpaceFilter] = useState('')
  const [sourceFilter, setSourceFilter] = useState<'' | KbSourceType>('')
  const [typeFilter, setTypeFilter] = useState<'' | KbEntryType>('')
  const [groups, setGroups] = useState<KbTimelineDayGroup[]>([])
  const [total, setTotal] = useState(0)
  const [hasMore, setHasMore] = useState(false)
  const [loadingTimeline, setLoadingTimeline] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [timelineError, setTimelineError] = useState<string | null>(null)

  // Topic evolution state
  const [evolution, setEvolution] = useState<KbTopicEvolutionResponse | null>(null)
  const [loadingEvolution, setLoadingEvolution] = useState(false)
  const [evolutionError, setEvolutionError] = useState<string | null>(null)

  const timelineSeqRef = useRef(0)
  const evolutionSeqRef = useRef(0)
  const loadedCountRef = useRef(0)

  const spaceOptions = useMemo(() => {
    const configured = status?.config.spaces.map((s) => s.name) ?? []
    return Array.from(new Set([...configured, '收件箱']))
  }, [status])

  const loadGlobalTimeline = useCallback(
    async (append: boolean) => {
      const seq = timelineSeqRef.current + 1
      timelineSeqRef.current = seq
      if (append) {
        setLoadingMore(true)
      } else {
        setLoadingTimeline(true)
      }
      setTimelineError(null)
      const offset = append ? loadedCountRef.current : 0

      try {
        const req: KbTimelineRequest = {
          ...(sourceFilter ? { sourceType: sourceFilter } : {}),
          ...(spaceFilter ? { space: spaceFilter } : {}),
          ...(typeFilter ? { type: typeFilter } : {}),
          limit: PAGE_SIZE,
          offset
        }
        const res = await onGetTimeline(req)
        if (timelineSeqRef.current !== seq) return

        const pageEventsCount = res.groups.reduce((acc, g) => acc + g.events.length, 0)
        if (append) {
          setGroups((prev) => mergeDayGroups(prev, res.groups))
          loadedCountRef.current = offset + pageEventsCount
        } else {
          setGroups(res.groups)
          loadedCountRef.current = pageEventsCount
        }
        setTotal(res.total)
        setHasMore(res.hasMore)
      } catch (err) {
        if (timelineSeqRef.current === seq) {
          setTimelineError(err instanceof Error ? err.message : String(err))
        }
      } finally {
        if (timelineSeqRef.current === seq) {
          setLoadingTimeline(false)
          setLoadingMore(false)
        }
      }
    },
    [spaceFilter, typeFilter, sourceFilter, onGetTimeline]
  )

  const openEvolution = useCallback(
    async (relativePath: string) => {
      const seq = evolutionSeqRef.current + 1
      evolutionSeqRef.current = seq
      setMode('evolution')
      setLoadingEvolution(true)
      setEvolutionError(null)
      try {
        const res = await onGetTopicEvolution(relativePath)
        if (evolutionSeqRef.current === seq) {
          setEvolution(res)
        }
      } catch (err) {
        if (evolutionSeqRef.current === seq) {
          setEvolutionError(err instanceof Error ? err.message : String(err))
        }
      } finally {
        if (evolutionSeqRef.current === seq) {
          setLoadingEvolution(false)
        }
      }
    },
    [onGetTopicEvolution]
  )

  // Reload global timeline whenever filters change while active (or on first activation)
  useEffect(() => {
    if (!active) return
    if (mode === 'global') {
      void loadGlobalTimeline(false)
    }
  }, [active, mode, loadGlobalTimeline, indexRevision])

  // Handle cross-tab evolution target jump
  useEffect(() => {
    if (!evolutionTarget) return
    void openEvolution(evolutionTarget.path)
  }, [evolutionTarget, openEvolution])

  const evolutionNodeMap = useMemo(() => {
    const map = new Map<string, KbTopicEvolutionNode>()
    if (evolution) {
      for (const n of evolution.nodes) {
        map.set(n.path, n)
      }
    }
    return map
  }, [evolution])

  const anchorNode = useMemo(() => {
    if (!evolution) return null
    return evolution.nodes.find((n) => n.isAnchor) ?? evolution.nodes[0] ?? null
  }, [evolution])

  return (
    <div>
      {/* Mode switch & filter bar */}
      <div className="kb-card">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <button
              type="button"
              className={`kb-btn kb-btn-sm ${mode === 'global' ? 'kb-btn-primary' : ''}`}
              onClick={() => setMode('global')}
            >
              全局时间线
            </button>
            <button
              type="button"
              className={`kb-btn kb-btn-sm ${mode === 'evolution' ? 'kb-btn-primary' : ''}`}
              disabled={!evolution && !loadingEvolution}
              onClick={() => setMode('evolution')}
              title={evolution ? '查看当前主题演变图' : '点击任意条目的「主题演变」按钮进入'}
            >
              主题演变
            </button>
          </div>

          {mode === 'global' ? (
            <div className="flex flex-wrap items-center gap-2">
              <select className="kb-select !h-8" value={sourceFilter} aria-label="时间线来源"
                onChange={e => setSourceFilter(e.target.value as '' | KbSourceType)}>
                <option value="">全部来源</option>
                {Object.entries(SOURCE_TYPE_LABELS).map(([value,label]) => <option key={value} value={value}>{label}</option>)}
              </select>
              <select
                className="kb-select !h-8"
                value={spaceFilter}
                onChange={(e) => setSpaceFilter(e.target.value)}
              >
                <option value="">全部空间</option>
                {spaceOptions.map((sp) => (
                  <option key={sp} value={sp}>
                    {sp}
                  </option>
                ))}
              </select>

              <select
                className="kb-select !h-8"
                value={typeFilter}
                onChange={(e) => setTypeFilter(e.target.value as '' | KbEntryType)}
              >
                <option value="">全部类型</option>
                {entryTypeOptions.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </select>

              {(spaceFilter || typeFilter || sourceFilter) && (
                <button
                  type="button"
                  className="kb-btn kb-btn-sm"
                  onClick={() => {
                    setSpaceFilter('')
                    setSourceFilter('')
                    setTypeFilter('')
                  }}
                >
                  重置
                </button>
              )}

              <button
                type="button"
                className="kb-btn kb-btn-sm"
                disabled={loadingTimeline}
                onClick={() => void loadGlobalTimeline(false)}
              >
                {loadingTimeline ? '刷新中…' : '刷新'}
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="kb-btn kb-btn-sm"
              onClick={() => setMode('global')}
            >
              ← 返回全局时间线
            </button>
          )}
        </div>
      </div>

      {/* Global Timeline View */}
      {mode === 'global' && (
        <div>
          {timelineError && (
            <div className="kb-banner kb-banner-error">
              <span>加载时间线失败：{timelineError}</span>
            </div>
          )}

          {!loadingTimeline && groups.length > 0 && (
            <div className="mb-3 flex items-center justify-between px-1 text-xs" style={{ color: 'var(--kb-text-muted)' }}>
              <span>共 {total} 条知识库活动事件（按天倒序）</span>
              <span>已展示 {groups.reduce((sum, g) => sum + g.events.length, 0)} 条</span>
            </div>
          )}

          {loadingTimeline && groups.length === 0 ? (
            <div className="kb-card kb-empty">正在加载知识库时间线…</div>
          ) : groups.length === 0 ? (
            <div className="kb-card kb-empty">
              暂无符合筛选条件的时间线记录。收录或编辑 Markdown 条目后，事件将自动展示于此。
            </div>
          ) : (
            <div className="flex flex-col gap-4">
              {groups.map((group) => (
                <div key={group.date} className="kb-card !mb-0">
                  <div className="mb-3 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="kb-timeline-date-pill">{group.date}</span>
                      <span className="text-xs" style={{ color: 'var(--kb-text-subtle)' }}>
                        {group.events.length} 条动态
                      </span>
                    </div>
                  </div>

                  <div className="kb-timeline-list">
                    {group.events.map((ev) => {
                      const kindMeta = TIMELINE_KIND_META[ev.kind] ?? { label: ev.kind, badgeClass: 'kb-badge-muted' }
                      const scopeDisplay = ev.category ? `${ev.space} / ${ev.category}` : ev.space
                      const timeDisplay = formatTimeOnly(ev.timestamp)
                      const replacedLabel = ev.relatedTitle || (ev.relatedPath ? extractEntryDisplayTitle(ev.relatedPath) : '')

                      return (
                        <div key={ev.id} className="kb-timeline-item">
                          <div className="kb-timeline-dot" />
                          <div className="kb-row flex-1">
                            <div className="flex flex-wrap items-start justify-between gap-2">
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className={`kb-badge ${kindMeta.badgeClass}`}>{kindMeta.label}</span>
                                  {timeDisplay && (
                                    <span className="font-mono text-[11px]" style={{ color: 'var(--kb-text-subtle)' }}>
                                      {timeDisplay}
                                    </span>
                                  )}
                                  <button
                                    type="button"
                                    className="text-left text-sm font-bold hover:underline"
                                    style={{ color: 'var(--kb-text-heading)' }}
                                    onClick={() => void onOpenEntry(ev.path)}
                                    title={`打开 ${ev.path}`}
                                  >
                                    {ev.title}
                                  </button>
                                  <span className="kb-badge kb-badge-muted">
                                    {getEntryTypeLabel(ev.type, effectiveEntryTypes)}
                                  </span>
                                  {ev.sourceType && <span className="kb-badge kb-badge-muted">{SOURCE_TYPE_LABELS[ev.sourceType]}</span>}
                                  {ev.privacy === 'private' && <span className="kb-badge kb-badge-purple">私密</span>}
                                </div>

                                <div className="mt-1 flex flex-wrap items-center gap-2 text-xs" style={{ color: 'var(--kb-text-subtle)' }}>
                                  <span>{scopeDisplay}</span>
                                  {ev.kind === 'superseded' && ev.relatedPath && (
                                    <button
                                      type="button"
                                      className="kb-btn kb-btn-sm kb-btn-warn"
                                      onClick={() => void onOpenEntry(ev.relatedPath!)}
                                      title={`打开最新条目：${ev.relatedPath}`}
                                    >
                                      被《{replacedLabel}》取代 →
                                    </button>
                                  )}
                                </div>
                              </div>

                              <div className="flex items-center gap-1.5">
                                <button
                                  type="button"
                                  className="kb-btn kb-btn-sm"
                                  onClick={() => void openEvolution(ev.path)}
                                >
                                  主题演变
                                </button>
                                <button
                                  type="button"
                                  className="kb-btn kb-btn-sm"
                                  onClick={() => void onOpenEntry(ev.path)}
                                >
                                  打开
                                </button>
                              </div>
                            </div>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                </div>
              ))}

              {hasMore && (
                <div className="flex justify-center pt-1">
                  <button
                    type="button"
                    className="kb-btn"
                    disabled={loadingMore || loadingTimeline}
                    onClick={() => void loadGlobalTimeline(true)}
                  >
                    {loadingMore ? '加载中…' : '加载更多'}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Topic Evolution View */}
      {mode === 'evolution' && (
        <div>
          {evolutionError && (
            <div className="kb-banner kb-banner-error">
              <span>加载主题演变失败：{evolutionError}</span>
            </div>
          )}

          {loadingEvolution ? (
            <div className="kb-card kb-empty">正在梳理主题演变脉络…</div>
          ) : !evolution || evolution.nodes.length === 0 ? (
            <div className="kb-card kb-empty">
              未找到该条目的主题演变数据（可能尚未完成索引或已被移除）。
            </div>
          ) : (
            <div className="kb-card">
              <div className="mb-4 flex flex-wrap items-center justify-between gap-2 border-b pb-3" style={{ borderColor: 'var(--kb-border)' }}>
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="!mb-0">
                      主题演变：{anchorNode?.title ?? extractEntryDisplayTitle(evolution.anchorPath)}
                    </h2>
                    <span className="kb-badge kb-badge-info">{evolution.nodes.length} 个节点</span>
                    <span className="kb-badge kb-badge-muted">{evolution.edges.length} 条关联</span>
                  </div>
                  <div className="mt-1 font-mono text-[11px]" style={{ color: 'var(--kb-text-subtle)' }}>
                    锚点路径：{evolution.anchorPath}（按收录时间从早到晚排列）
                  </div>
                </div>
                <button
                  type="button"
                  className="kb-btn kb-btn-sm"
                  onClick={() => void onOpenEntry(evolution.anchorPath)}
                >
                  打开锚点条目
                </button>
              </div>

              <div className="kb-evolution-chain">
                {evolution.nodes.map((node, idx) => {
                  const scopeDisplay = node.category ? `${node.space} / ${node.category}` : node.space
                  const outgoingSupersedes = evolution.edges.filter(
                    (e) => e.relation === 'supersedes' && e.from === node.path
                  )
                  const incomingSupersedes = evolution.edges.filter(
                    (e) => e.relation === 'supersedes' && e.to === node.path
                  )
                  const relatedEdges = evolution.edges.filter(
                    (e) => e.relation === 'related' && (e.from === node.path || e.to === node.path)
                  )

                  return (
                    <div key={node.path} className={`kb-evolution-node ${node.isAnchor ? 'anchor' : ''}`}>
                      <div className="kb-evolution-rail">
                        <div
                          className={`kb-evolution-step ${
                            node.isAnchor ? 'anchor' : node.status === 'superseded' ? 'superseded' : 'active'
                          }`}
                        >
                          {idx + 1}
                        </div>
                        {idx < evolution.nodes.length - 1 && <div className="kb-evolution-line" />}
                      </div>

                      <div className={`kb-row flex-1 ${node.isAnchor ? 'kb-evolution-card-anchor' : ''}`}>
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <button
                                type="button"
                                className="text-left text-sm font-bold hover:underline"
                                style={{ color: 'var(--kb-text-heading)' }}
                                onClick={() => void onOpenEntry(node.path)}
                              >
                                {node.title}
                              </button>
                              {node.isAnchor && <span className="kb-badge kb-badge-purple">当前锚点</span>}
                              <span
                                className={`kb-badge ${
                                  node.status === 'superseded' ? 'kb-badge-warn' : 'kb-badge-ok'
                                }`}
                              >
                                {node.status === 'superseded' ? '已过时' : '有效'}
                              </span>
                              <span className="kb-badge kb-badge-info">
                                {getEntryTypeLabel(node.type, effectiveEntryTypes)}
                              </span>
                              {node.privacy === 'private' && <span className="kb-badge kb-badge-purple">私密</span>}
                            </div>

                            <div className="mt-1 flex flex-wrap items-center gap-2 text-xs" style={{ color: 'var(--kb-text-subtle)' }}>
                              <span>{scopeDisplay}</span>
                              <span>· 收录于 {formatDateTime(node.capturedAt) || formatShortDate(node.capturedAt)}</span>
                              {node.updatedAt && node.updatedAt !== node.capturedAt && (
                                <span>· 更新于 {formatDateTime(node.updatedAt)}</span>
                              )}
                            </div>

                            {/* Relation edge badges */}
                            {(outgoingSupersedes.length > 0 ||
                              incomingSupersedes.length > 0 ||
                              relatedEdges.length > 0) && (
                              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                                {outgoingSupersedes.map((edge) => {
                                  const target = evolutionNodeMap.get(edge.to)
                                  const label = target?.title ?? extractEntryDisplayTitle(edge.to)
                                  return (
                                    <button
                                      key={`sup-out-${edge.from}-${edge.to}`}
                                      type="button"
                                      className="kb-badge kb-badge-ok hover:brightness-110"
                                      onClick={() => void onOpenEntry(edge.to)}
                                      title={`点击打开旧版本：${edge.to}`}
                                    >
                                      取代旧版本：《{label}》
                                    </button>
                                  )
                                })}
                                {incomingSupersedes.map((edge) => {
                                  const source = evolutionNodeMap.get(edge.from)
                                  const label = source?.title ?? extractEntryDisplayTitle(edge.from)
                                  return (
                                    <button
                                      key={`sup-in-${edge.from}-${edge.to}`}
                                      type="button"
                                      className="kb-badge kb-badge-warn hover:brightness-110"
                                      onClick={() => void onOpenEntry(edge.from)}
                                      title={`点击打开新版本：${edge.from}`}
                                    >
                                      已被《{label}》取代
                                    </button>
                                  )
                                })}
                                {relatedEdges.map((edge) => {
                                  const otherPath = edge.from === node.path ? edge.to : edge.from
                                  const other = evolutionNodeMap.get(otherPath)
                                  const label = other?.title ?? extractEntryDisplayTitle(otherPath)
                                  return (
                                    <button
                                      key={`rel-${edge.from}-${edge.to}`}
                                      type="button"
                                      className="kb-badge kb-badge-info hover:brightness-110"
                                      onClick={() => void onOpenEntry(otherPath)}
                                      title={`点击打开关联条目：${otherPath}`}
                                    >
                                      关联补充：《{label}》
                                    </button>
                                  )
                                })}
                              </div>
                            )}
                          </div>

                          <button
                            type="button"
                            className="kb-btn kb-btn-sm"
                            onClick={() => void onOpenEntry(node.path)}
                          >
                            打开编辑
                          </button>
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
