import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  KbEntryType,
  KbPrivacy,
  KbSearchFilters,
  KbSearchHit,
  KbSearchResponse,
  KbStatusResponse
} from '@doujiao/plugin-sdk'
import {
  ENTRY_TYPE_LABELS,
  SOURCE_TYPE_LABELS,
  extractEntryDisplayTitle,
  extractHighlightTerms,
  formatShortDate
} from '../utils/format'

interface SearchTabProps {
  status: KbStatusResponse | null
  onSearch: (query: string, filters?: KbSearchFilters) => Promise<KbSearchResponse>
  onOpenEntry: (relativePath: string, heading?: string) => Promise<void>
  onGoSettings: () => void
}

type PrivacyFilterValue = '' | 'normal' | 'private' | 'excludePrivate'

function HighlightText({ text, terms }: { text: string; terms: string[] }) {
  if (!text || terms.length === 0) return <>{text}</>

  const escaped = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const regex = new RegExp(`(${escaped.join('|')})`, 'gi')
  const parts = text.split(regex)
  const lowerTerms = new Set(terms.map((t) => t.toLowerCase()))

  return (
    <>
      {parts.map((part, idx) =>
        lowerTerms.has(part.toLowerCase()) ? (
          <mark key={idx} className="kb-mark">
            {part}
          </mark>
        ) : (
          <React.Fragment key={idx}>{part}</React.Fragment>
        )
      )}
    </>
  )
}

export function SearchTab({ status, onSearch, onOpenEntry, onGoSettings }: SearchTabProps) {
  const [query, setQuery] = useState('')
  const [space, setSpace] = useState('')
  const [categoryPrefix, setCategoryPrefix] = useState('')
  const [entryType, setEntryType] = useState<'' | KbEntryType>('')
  const [tagsInput, setTagsInput] = useState('')
  const [privacyMode, setPrivacyMode] = useState<PrivacyFilterValue>('')
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')

  const [response, setResponse] = useState<KbSearchResponse | null>(null)
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState<string | null>(null)

  const latestSeqRef = useRef(0)
  const debounceRef = useRef<number | null>(null)

  const clearDebounce = useCallback(() => {
    if (debounceRef.current !== null) {
      window.clearTimeout(debounceRef.current)
      debounceRef.current = null
    }
  }, [])

  const activeFilters = useMemo<KbSearchFilters | undefined>(() => {
    const filters: KbSearchFilters = {}
    if (space) filters.space = space
    if (categoryPrefix.trim()) filters.categoryPrefix = categoryPrefix.trim()
    if (entryType) filters.type = entryType
    const parsedTags = tagsInput
      .split(/[,，]/)
      .map((t) => t.trim())
      .filter(Boolean)
    if (parsedTags.length > 0) filters.tags = parsedTags
    if (privacyMode === 'normal' || privacyMode === 'private') {
      filters.privacy = privacyMode as KbPrivacy
    } else if (privacyMode === 'excludePrivate') {
      filters.excludePrivate = true
    }
    if (dateFrom) filters.dateFrom = dateFrom
    if (dateTo) filters.dateTo = dateTo
    return Object.keys(filters).length > 0 ? filters : undefined
  }, [space, categoryPrefix, entryType, tagsInput, privacyMode, dateFrom, dateTo])

  const executeSearch = useCallback(
    async (rawQuery: string, filters?: KbSearchFilters) => {
      const trimmed = rawQuery.trim()
      if (!trimmed) {
        latestSeqRef.current += 1
        setResponse(null)
        setSearchError(null)
        setSearching(false)
        return
      }
      const seq = latestSeqRef.current + 1
      latestSeqRef.current = seq
      setSearching(true)
      setSearchError(null)
      try {
        const res = await onSearch(trimmed, filters)
        if (latestSeqRef.current === seq) {
          setResponse(res)
        }
      } catch (err) {
        if (latestSeqRef.current === seq) {
          setSearchError(err instanceof Error ? err.message : String(err))
        }
      } finally {
        if (latestSeqRef.current === seq) {
          setSearching(false)
        }
      }
    },
    [onSearch]
  )

  useEffect(() => {
    clearDebounce()
    if (!query.trim()) {
      latestSeqRef.current += 1
      setResponse(null)
      setSearchError(null)
      return
    }
    debounceRef.current = window.setTimeout(() => {
      debounceRef.current = null
      void executeSearch(query, activeFilters)
    }, 280)
    return () => clearDebounce()
  }, [query, activeFilters, executeSearch, clearDebounce])

  const handleResetFilters = () => {
    setSpace('')
    setCategoryPrefix('')
    setEntryType('')
    setTagsInput('')
    setPrivacyMode('')
    setDateFrom('')
    setDateTo('')
  }

  const highlightTerms = useMemo(() => extractHighlightTerms(query), [query])
  const spaceOptions = useMemo(() => {
    const configured = status?.config.spaces.map((s) => s.name) ?? []
    return Array.from(new Set([...configured, '收件箱']))
  }, [status])

  const showFtsDegradationNotice = Boolean(status && !status.index.modelReady)
  const isRemoteMode = status?.embeddingMode === 'remote'
  const ftsBannerBody = isRemoteMode
    ? status?.remoteEmbeddingConfigured
      ? '远程 Embedding 模型暂未就绪或向量索引尚未完成，暂不支持语义召回，关键词检索仍可正常使用。'
      : '尚未配置远程 Embedding 模型，语义混合检索暂未启用，关键词检索仍可正常使用。'
    : '本地向量模型 bge-base-zh-v1.5 尚未就绪，暂不支持语义召回，关键词检索仍可正常使用。'
  const ftsBannerActionLabel = isRemoteMode ? '前往设置检查模型配置' : '前往设置下载 bge-base-zh-v1.5'
  const hasAnyFilter = Boolean(activeFilters)

  return (
    <div>
      {/* FTS-only 降级提示 */}
      {showFtsDegradationNotice && (
        <div className="kb-banner kb-banner-warn">
          <div>
            <strong>当前处于纯中文全文检索模式（FTS-only）：</strong>
            {ftsBannerBody}
          </div>
          <button className="kb-btn kb-btn-sm kb-btn-warn" onClick={onGoSettings}>
            {ftsBannerActionLabel}
          </button>
        </div>
      )}

      {/* 搜索栏与过滤条件 */}
      <div className="kb-card">
        <div className="flex flex-wrap items-center gap-2.5">
          <input
            type="text"
            className="kb-input flex-1 min-w-[240px]"
            placeholder="输入问题或关键词搜索知识库（按 Enter 或自动检索）…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                clearDebounce()
                void executeSearch(query, activeFilters)
              }
            }}
          />
          {query && (
            <button
              className="kb-btn"
              onClick={() => {
                clearDebounce()
                setQuery('')
                setResponse(null)
              }}
            >
              清空
            </button>
          )}
          <button
            className="kb-btn kb-btn-primary"
            disabled={!query.trim() || searching}
            onClick={() => {
              clearDebounce()
              void executeSearch(query, activeFilters)
            }}
          >
            {searching ? '检索中…' : '搜索'}
          </button>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2">
          <select className="kb-select" value={space} onChange={(e) => setSpace(e.target.value)}>
            <option value="">全部空间</option>
            {spaceOptions.map((sp) => (
              <option key={sp} value={sp}>
                {sp}
              </option>
            ))}
          </select>

          <input
            type="text"
            className="kb-input w-36"
            placeholder="分类前缀（如 前端/React）"
            value={categoryPrefix}
            onChange={(e) => setCategoryPrefix(e.target.value)}
          />

          <select
            className="kb-select"
            value={entryType}
            onChange={(e) => setEntryType(e.target.value as '' | KbEntryType)}
          >
            <option value="">全部类型</option>
            {(Object.keys(ENTRY_TYPE_LABELS) as KbEntryType[]).map((t) => (
              <option key={t} value={t}>
                {ENTRY_TYPE_LABELS[t]}
              </option>
            ))}
          </select>

          <input
            type="text"
            className="kb-input w-40"
            placeholder="标签（逗号分隔）"
            value={tagsInput}
            onChange={(e) => setTagsInput(e.target.value)}
          />

          <select
            className="kb-select"
            value={privacyMode}
            onChange={(e) => setPrivacyMode(e.target.value as PrivacyFilterValue)}
          >
            <option value="">全部隐私</option>
            <option value="normal">仅普通</option>
            <option value="private">仅私密</option>
            <option value="excludePrivate">排除私密</option>
          </select>

          <div className="flex items-center gap-1.5 text-xs" style={{ color: 'var(--kb-text-muted)' }}>
            <span>日期</span>
            <input
              type="date"
              className="kb-input"
              value={dateFrom}
              onChange={(e) => setDateFrom(e.target.value)}
              title="开始日期"
            />
            <span>~</span>
            <input
              type="date"
              className="kb-input"
              value={dateTo}
              onChange={(e) => setDateTo(e.target.value)}
              title="结束日期"
            />
          </div>

          {hasAnyFilter && (
            <button className="kb-btn kb-btn-sm" onClick={handleResetFilters}>
              重置筛选
            </button>
          )}
        </div>
      </div>

      {searchError && (
        <div className="kb-banner kb-banner-error">
          <span>搜索失败：{searchError}</span>
        </div>
      )}

      {/* 结果统计栏 */}
      {response && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 px-1 text-xs" style={{ color: 'var(--kb-text-muted)' }}>
          <div className="flex items-center gap-2">
            <span>共找到 {response.hits.length} 条匹配条目</span>
            <span className={`kb-badge ${response.mode === 'hybrid' ? 'kb-badge-ok' : 'kb-badge-warn'}`}>
              {response.mode === 'hybrid' ? '混合语义检索' : '纯全文检索'}
            </span>
          </div>
          <span>耗时 {response.tookMs.toFixed(1)} ms</span>
        </div>
      )}

      {/* 搜索结果卡片 */}
      {!response && !searching && (
        <div className="kb-card kb-empty">
          <div className="mb-1.5 text-sm font-semibold" style={{ color: 'var(--kb-text-secondary)' }}>
            输入问题、报错信息或关键词开始检索
          </div>
          <div>
            支持中文语义混合召回与多条件筛选，点击命中条目或片段可直接跳转 Markdown 编辑器定位段落。
          </div>
        </div>
      )}

      {response && response.hits.length === 0 && (
        <div className="kb-card kb-empty">
          未找到与「{query.trim()}」匹配的知识库条目，可尝试简化关键词或调整筛选条件。
        </div>
      )}

      {response && response.hits.length > 0 && (
        <div className="flex flex-col gap-3">
          {response.hits.map((hit) => (
            <SearchResultCard
              key={hit.docId}
              hit={hit}
              terms={highlightTerms}
              onOpenEntry={onOpenEntry}
            />
          ))}
        </div>
      )}
    </div>
  )
}

function SearchResultCard({
  hit,
  terms,
  onOpenEntry
}: {
  hit: KbSearchHit
  terms: string[]
  onOpenEntry: (relativePath: string, heading?: string) => Promise<void>
}) {
  const pathDisplay = hit.category ? `${hit.space} / ${hit.category}` : hit.space
  const dateDisplay = formatShortDate(hit.updatedAt || hit.capturedAt)
  const supersededPath = hit.supersededBy
  const supersededLabel = supersededPath ? extractEntryDisplayTitle(supersededPath) : ''

  return (
    <div className="kb-row">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <button
              className="text-left text-sm font-bold hover:underline"
              style={{ color: 'var(--kb-text-heading)' }}
              onClick={() => void onOpenEntry(hit.path)}
              title={`打开 ${hit.path}`}
            >
              {hit.title}
            </button>

            <span className="kb-badge kb-badge-info">{ENTRY_TYPE_LABELS[hit.type] || hit.type}</span>
            <span className="kb-badge kb-badge-muted">{SOURCE_TYPE_LABELS[hit.sourceType] || hit.sourceType}</span>
            {hit.privacy === 'private' && <span className="kb-badge kb-badge-purple">私密</span>}
            {hit.status === 'superseded' && <span className="kb-badge kb-badge-warn">已过时</span>}
            {hit.status === 'superseded' && supersededPath && (
              <button
                className="kb-btn kb-btn-sm kb-btn-warn"
                onClick={() => void onOpenEntry(supersededPath)}
                title={`跳转至最新条目：${supersededPath}`}
              >
                已被《{supersededLabel}》取代 →
              </button>
            )}
          </div>

          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs" style={{ color: 'var(--kb-text-subtle)' }}>
            <span>{pathDisplay}</span>
            {dateDisplay && <span>· {dateDisplay}</span>}
            {hit.tags.map((tag) => (
              <span key={tag} className="kb-badge kb-badge-muted">
                #{tag}
              </span>
            ))}
          </div>
        </div>

        <button className="kb-btn kb-btn-sm" onClick={() => void onOpenEntry(hit.path)}>
          打开编辑
        </button>
      </div>

      {hit.snippets.length > 0 && (
        <div className="mt-2.5 flex flex-col gap-1.5">
          {hit.snippets.map((snippet) => (
            <button
              key={snippet.chunkId}
              type="button"
              onClick={() => void onOpenEntry(hit.path, snippet.heading || undefined)}
              className="w-full rounded-lg border px-3 py-2 text-left text-xs transition hover:brightness-110"
              style={{
                borderColor: 'var(--kb-border)',
                background: 'var(--kb-surface-code)',
                color: 'var(--kb-text-body)'
              }}
              title={snippet.heading ? `跳转到段落「${snippet.heading}」` : `打开 ${hit.path}`}
            >
              {snippet.heading && (
                <span
                  className="mr-2 inline-block rounded px-1.5 py-0.5 text-[11px] font-semibold"
                  style={{
                    background: 'var(--kb-tab-badge-bg)',
                    color: 'var(--kb-tab-badge-text)'
                  }}
                >
                  § {snippet.heading}
                </span>
              )}
              <span className="leading-relaxed">
                <HighlightText text={snippet.text} terms={terms} />
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
