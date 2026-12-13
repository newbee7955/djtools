import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  KbAgentKind,
  KbCancelAskResult,
  KbCategoryOrganizeResult,
  KbChatScope,
  KbChatSession,
  KbEntryType,
  KbEntryTypeConfig,
  KbPrivacy,
  KbPromoteSummaryInput,
  KbRagStreamEvent,
  KbRenameCategoryRequest,
  KbRenameTagRequest,
  KbSearchFilters,
  KbSearchHit,
  KbSearchResponse,
  KbSourceSyncResult,
  KbSourceType,
  KbStatusResponse,
  KbSummarizeSearchRequest,
  KbSummarizeSearchResult,
  KbSupersedeResult,
  KbTagOrganizeResult,
  KbTaxonomyResponse
} from '@doujiao/plugin-sdk'
import { AGENT_KIND_LABELS } from '../utils/agent-sessions'
import {
  SOURCE_TYPE_LABELS,
  extractEntryDisplayTitle,
  extractHighlightTerms,
  formatShortDate,
  generateRequestId,
  getEntryTypeLabel,
  getEntryTypeOptions
} from '../utils/format'
import { SafeMarkdown } from '../utils/safe-markdown'
import { RagMessageExtras } from './RagMessageExtras'
import { TaxonomySidebar } from './TaxonomySidebar'

const BROWSE_LIMIT = 50
const SEARCH_LIMIT = 20

interface SearchTabProps {
  status: KbStatusResponse | null
  taxonomy: KbTaxonomyResponse | null
  agentSourcesAvailable: boolean
  onSearch: (query: string, filters?: KbSearchFilters, limit?: number) => Promise<KbSearchResponse>
  onOpenEntry: (relativePath: string, heading?: string) => Promise<void>
  onGoSettings: () => void
  onViewEvolution: (relativePath: string) => void
  onJumpToChat: (sessionId: string) => void
  onSummarizeSearch: (req: KbSummarizeSearchRequest) => Promise<KbSummarizeSearchResult>
  onCancelAsk: (requestId: string) => Promise<KbCancelAskResult>
  onPromoteSummaryToChat: (input: KbPromoteSummaryInput) => Promise<KbChatSession>
  onOpenSourceFile: (relativePath: string) => Promise<void>
  onRevealSourceFile: (relativePath: string) => Promise<void>
  onSyncSourceEntry: (relativePath: string) => Promise<KbSourceSyncResult>
  onMarkSuperseded: (oldPath: string, newPath: string) => Promise<KbSupersedeResult>
  onRenameCategory: (req: KbRenameCategoryRequest) => Promise<KbCategoryOrganizeResult>
  onRenameTag: (req: KbRenameTagRequest) => Promise<KbTagOrganizeResult>
  subscribeRagEvent: (listener: (event: KbRagStreamEvent) => void) => () => void
}

type PrivacyFilterValue = '' | 'normal' | 'private' | 'excludePrivate'

function parseTagsInput(raw: string): string[] {
  return raw
    .split(/[,，]/)
    .map((t) => t.trim())
    .filter(Boolean)
}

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

export function SearchTab({
  status,
  taxonomy,
  agentSourcesAvailable,
  onSearch,
  onOpenEntry,
  onGoSettings,
  onViewEvolution,
  onJumpToChat,
  onSummarizeSearch,
  onCancelAsk,
  onPromoteSummaryToChat,
  onOpenSourceFile,
  onRevealSourceFile,
  onSyncSourceEntry,
  onMarkSuperseded,
  onRenameCategory,
  onRenameTag,
  subscribeRagEvent
}: SearchTabProps) {
  const [sidebarOpen, setSidebarOpen] = useState(true)
  const [browseAll, setBrowseAll] = useState(false)
  const [refreshTick, setRefreshTick] = useState(0)

  const [query, setQuery] = useState('')
  const [space, setSpace] = useState('')
  const [categoryPrefix, setCategoryPrefix] = useState('')
  const [entryType, setEntryType] = useState<'' | KbEntryType>('')
  const [sourceType, setSourceType] = useState<'' | KbSourceType>('')
  const [agentKind, setAgentKind] = useState<'' | KbAgentKind>('')
  const [tagsInput, setTagsInput] = useState('')
  const [privacyMode, setPrivacyMode] = useState<PrivacyFilterValue>('')
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')

  const [response, setResponse] = useState<KbSearchResponse | null>(null)
  const [lastSearchedQuery, setLastSearchedQuery] = useState('')
  const [lastSearchedFilters, setLastSearchedFilters] = useState<KbSearchFilters | undefined>(undefined)
  const [lastWasBrowse, setLastWasBrowse] = useState(false)
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState<string | null>(null)
  const [syncError, setSyncError] = useState<string | null>(null)
  const [syncingHitPath, setSyncingHitPath] = useState<string | null>(null)

  // AI Summary state
  const [summaryOpen, setSummaryOpen] = useState(false)
  const [summaryCollapsed, setSummaryCollapsed] = useState(false)
  const [summaryStreaming, setSummaryStreaming] = useState(false)
  const [summaryRequestId, setSummaryRequestId] = useState<string | null>(null)
  const [summaryQuery, setSummaryQuery] = useState('')
  const [summaryScope, setSummaryScope] = useState<KbChatScope | undefined>(undefined)
  const [summaryStreamText, setSummaryStreamText] = useState('')
  const [summaryResult, setSummaryResult] = useState<KbSummarizeSearchResult | null>(null)
  const [summaryError, setSummaryError] = useState<string | null>(null)
  const [promoting, setPromoting] = useState(false)

  const latestSeqRef = useRef(0)
  const debounceRef = useRef<number | null>(null)
  const immediateSearchRef = useRef(false)
  const activeSummaryReqRef = useRef<string | null>(null)

  const entryTypes = status?.config.entryTypes
  const entryTypeOptions = useMemo(() => getEntryTypeOptions(entryTypes), [entryTypes])

  const parsedTags = useMemo(() => parseTagsInput(tagsInput), [tagsInput])

  const clearDebounce = useCallback(() => {
    if (debounceRef.current !== null) {
      window.clearTimeout(debounceRef.current)
      debounceRef.current = null
    }
  }, [])

  // Subscribe to RAG stream events for search summary
  useEffect(() => {
    return subscribeRagEvent((ev) => {
      if (!activeSummaryReqRef.current || ev.requestId !== activeSummaryReqRef.current) {
        return
      }
      if (ev.kind === 'start') {
        setSummaryStreamText('')
      } else if (ev.kind === 'delta') {
        setSummaryStreamText((prev) => prev + ev.delta)
      } else if (ev.kind === 'error') {
        if (!ev.aborted) {
          setSummaryError(ev.error || 'AI 总结生成失败')
        }
      }
    })
  }, [subscribeRagEvent])

  useEffect(() => {
    return () => {
      const reqId = activeSummaryReqRef.current
      if (reqId) {
        activeSummaryReqRef.current = null
        void onCancelAsk(reqId).catch(() => {})
      }
    }
  }, [onCancelAsk])

  const activeFilters = useMemo<KbSearchFilters | undefined>(() => {
    const filters: KbSearchFilters = {}
    if (space) filters.space = space
    if (categoryPrefix.trim()) filters.categoryPrefix = categoryPrefix.trim()
    if (entryType) filters.type = entryType
    if (sourceType) filters.sourceType = sourceType
    if (sourceType === 'agent' && agentKind) filters.agentKind = agentKind
    if (parsedTags.length > 0) filters.tags = parsedTags
    if (privacyMode === 'normal' || privacyMode === 'private') {
      filters.privacy = privacyMode as KbPrivacy
    } else if (privacyMode === 'excludePrivate') {
      filters.excludePrivate = true
    }
    if (dateFrom) filters.dateFrom = dateFrom
    if (dateTo) filters.dateTo = dateTo
    return Object.keys(filters).length > 0 ? filters : undefined
  }, [space, categoryPrefix, entryType, sourceType, agentKind, parsedTags, privacyMode, dateFrom, dateTo])

  const executeSearch = useCallback(
    async (rawQuery: string, filters?: KbSearchFilters, allowBrowseAll = false) => {
      const trimmed = rawQuery.trim()
      const isBrowse = !trimmed && (Boolean(filters) || allowBrowseAll)
      if (!trimmed && !isBrowse) {
        latestSeqRef.current += 1
        setResponse(null)
        setLastSearchedQuery('')
        setLastSearchedFilters(undefined)
        setLastWasBrowse(false)
        setSearchError(null)
        setSearching(false)
        return
      }
      const seq = latestSeqRef.current + 1
      latestSeqRef.current = seq
      setSearching(true)
      setSearchError(null)
      try {
        const res = await onSearch(trimmed, filters, isBrowse ? BROWSE_LIMIT : SEARCH_LIMIT)
        if (latestSeqRef.current === seq) {
          setResponse(res)
          setLastSearchedQuery(trimmed)
          setLastSearchedFilters(filters)
          setLastWasBrowse(isBrowse)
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
    const trimmed = query.trim()
    const shouldBrowse = !trimmed && (Boolean(activeFilters) || browseAll)
    if (!trimmed && !shouldBrowse) {
      immediateSearchRef.current = false
      latestSeqRef.current += 1
      setResponse(null)
      setLastSearchedQuery('')
      setLastSearchedFilters(undefined)
      setLastWasBrowse(false)
      setSearchError(null)
      setSearching(false)
      return
    }
    if (immediateSearchRef.current) {
      immediateSearchRef.current = false
      void executeSearch(query, activeFilters, browseAll)
      return
    }
    debounceRef.current = window.setTimeout(() => {
      debounceRef.current = null
      void executeSearch(query, activeFilters, browseAll)
    }, trimmed ? 280 : 180)
    return () => clearDebounce()
  }, [query, activeFilters, browseAll, refreshTick, executeSearch, clearDebounce])

  const handleResetFilters = useCallback(() => {
    immediateSearchRef.current = true
    setBrowseAll(false)
    setSpace('')
    setCategoryPrefix('')
    setEntryType('')
    setSourceType('')
    setAgentKind('')
    setTagsInput('')
    setPrivacyMode('')
    setDateFrom('')
    setDateTo('')
  }, [])

  const handleBrowseAll = useCallback(() => {
    immediateSearchRef.current = true
    setQuery('')
    setSpace('')
    setCategoryPrefix('')
    setEntryType('')
    setSourceType('')
    setAgentKind('')
    setTagsInput('')
    setPrivacyMode('')
    setDateFrom('')
    setDateTo('')
    setBrowseAll(true)
    setRefreshTick((t) => t + 1)
  }, [])

  const handleSelectSpace = useCallback((nextSpace: string) => {
    immediateSearchRef.current = true
    setBrowseAll(false)
    setSpace(nextSpace)
    setCategoryPrefix('')
    setRefreshTick((t) => t + 1)
  }, [])

  const handleSelectCategory = useCallback((nextSpace: string, categoryPath: string) => {
    immediateSearchRef.current = true
    setBrowseAll(false)
    setSpace(nextSpace)
    setCategoryPrefix(categoryPath)
    setRefreshTick((t) => t + 1)
  }, [])

  const handleToggleEntryType = useCallback((typeId: string) => {
    immediateSearchRef.current = true
    setEntryType((prev) => (prev === typeId ? '' : typeId))
  }, [])

  const handleToggleTag = useCallback((tag: string) => {
    immediateSearchRef.current = true
    setTagsInput((prev) => {
      const existing = parseTagsInput(prev)
      const lower = tag.toLowerCase()
      const idx = existing.findIndex((t) => t.toLowerCase() === lower)
      if (idx >= 0) {
        return existing.filter((_, i) => i !== idx).join(', ')
      }
      return [...existing, tag].join(', ')
    })
  }, [])

  const handleRenameCategoryWithSync = useCallback(
    async (req: KbRenameCategoryRequest) => {
      const res = await onRenameCategory(req)
      if (space === req.space && categoryPrefix.trim()) {
        const cur = categoryPrefix.trim()
        const from = req.fromCategory
        const to = req.toCategory.trim()
        if (cur === from) {
          setCategoryPrefix(to)
        } else if (cur.startsWith(`${from}/`)) {
          const suffix = cur.slice(from.length + 1)
          setCategoryPrefix(to ? `${to}/${suffix}` : suffix)
        }
      }
      if (query.trim() || activeFilters || browseAll) {
        immediateSearchRef.current = true
        setRefreshTick((t) => t + 1)
      }
      return res
    },
    [onRenameCategory, space, categoryPrefix, query, activeFilters, browseAll]
  )

  const handleRenameTagWithSync = useCallback(
    async (req: KbRenameTagRequest) => {
      const res = await onRenameTag(req)
      const currentTags = parseTagsInput(tagsInput)
      const fromLower = req.fromTag.toLowerCase()
      if (currentTags.some((t) => t.toLowerCase() === fromLower)) {
        const toTrimmed = req.toTag.trim()
        const nextTags: string[] = []
        const seen = new Set<string>()
        for (const t of currentTags) {
          const mapped = t.toLowerCase() === fromLower ? toTrimmed : t
          if (!mapped) continue
          const key = mapped.toLowerCase()
          if (!seen.has(key)) {
            seen.add(key)
            nextTags.push(mapped)
          }
        }
        setTagsInput(nextTags.join(', '))
      }
      if (query.trim() || activeFilters || browseAll) {
        immediateSearchRef.current = true
        setRefreshTick((t) => t + 1)
      }
      return res
    },
    [onRenameTag, tagsInput, query, activeFilters, browseAll]
  )

  const browseBreadcrumbLabel = useMemo(() => {
    const parts: string[] = []
    if (space && categoryPrefix.trim()) {
      const catParts = categoryPrefix
        .trim()
        .split('/')
        .map((s) => s.trim())
        .filter(Boolean)
      parts.push([space, ...catParts].join(' / '))
    } else if (space) {
      parts.push(space)
    } else if (categoryPrefix.trim()) {
      parts.push(`分类：${categoryPrefix.trim()}`)
    }
    if (entryType) {
      parts.push(`类型：${getEntryTypeLabel(entryType, entryTypes)}`)
    }
    if (sourceType) {
      const kindLabel = sourceType === 'agent' && agentKind ? ` / ${AGENT_KIND_LABELS[agentKind]}` : ''
      parts.push(`来源 ${SOURCE_TYPE_LABELS[sourceType] || sourceType}${kindLabel}`)
    }
    if (parsedTags.length > 0) {
      parts.push(`标签：${parsedTags.map((t) => `#${t}`).join('、')}`)
    }
    if (privacyMode === 'normal') parts.push('仅普通')
    else if (privacyMode === 'private') parts.push('仅私密')
    else if (privacyMode === 'excludePrivate') parts.push('排除私密')
    if (dateFrom || dateTo) {
      parts.push(`日期：${dateFrom || '不限'} ~ ${dateTo || '不限'}`)
    }
    if (parts.length === 0 && browseAll) {
      return '全部条目'
    }
    return parts.join(' · ')
  }, [space, categoryPrefix, entryType, entryTypes, sourceType, agentKind, parsedTags, privacyMode, dateFrom, dateTo, browseAll])

  const nonPrivateHits = useMemo(() => {
    if (!response) return []
    return response.hits.filter((h) => h.privacy !== 'private')
  }, [response])

  const aiSummaryDisabledReason = useMemo(() => {
    if (!status?.aiConfigured) return '请先在应用「设置 → AI 服务」中配置对话模型'
    if (!status.config.aiEnabled) return '当前已在知识库设置中关闭 AI 处理'
    if (!response || response.hits.length === 0) return '暂无搜索结果'
    if (nonPrivateHits.length === 0) return '当前命中条目全部为私密内容，不发送给云端 AI'
    return null
  }, [status, response, nonPrivateHits.length])

  const handleStartSummary = async () => {
    if (!response || aiSummaryDisabledReason || summaryStreaming) return

    if (activeSummaryReqRef.current) {
      void onCancelAsk(activeSummaryReqRef.current).catch(() => {})
    }

    const reqId = generateRequestId('sum')
    const effectiveQuery =
      (lastSearchedQuery || query).trim() ||
      (browseBreadcrumbLabel ? `总结「${browseBreadcrumbLabel}」下的知识库条目` : '总结当前知识库条目')
    const effectiveFilters = lastSearchedQuery || lastWasBrowse ? lastSearchedFilters : activeFilters
    const nextScope: KbChatScope | undefined =
      effectiveFilters?.space || effectiveFilters?.categoryPrefix
        ? {
            ...(effectiveFilters.space ? { space: effectiveFilters.space } : {}),
            ...(effectiveFilters.categoryPrefix ? { categoryPrefix: effectiveFilters.categoryPrefix } : {})
          }
        : undefined
    activeSummaryReqRef.current = reqId
    setSummaryRequestId(reqId)
    setSummaryOpen(true)
    setSummaryCollapsed(false)
    setSummaryStreaming(true)
    setSummaryQuery(effectiveQuery)
    setSummaryScope(nextScope)
    setSummaryStreamText('')
    setSummaryResult(null)
    setSummaryError(null)

    try {
      const res = await onSummarizeSearch({
        requestId: reqId,
        query: effectiveQuery,
        hitPaths: nonPrivateHits.map((h) => h.path),
        ...(effectiveFilters ? { filters: effectiveFilters } : {})
      })
      if (activeSummaryReqRef.current === reqId) {
        setSummaryResult(res)
      }
    } catch (err) {
      if (activeSummaryReqRef.current === reqId) {
        const msg = err instanceof Error ? err.message : String(err)
        if (!msg.includes('取消') && !msg.toLowerCase().includes('aborted')) {
          setSummaryError(msg)
        }
      }
    } finally {
      if (activeSummaryReqRef.current === reqId) {
        activeSummaryReqRef.current = null
        setSummaryRequestId(null)
        setSummaryStreaming(false)
      }
    }
  }

  const handleStopSummary = async () => {
    const reqId = activeSummaryReqRef.current
    if (!reqId) return
    try {
      await onCancelAsk(reqId)
    } catch {
      // Ignore cancel errors
    }
  }

  const handleCloseSummary = () => {
    if (activeSummaryReqRef.current) {
      void onCancelAsk(activeSummaryReqRef.current).catch(() => {})
      activeSummaryReqRef.current = null
    }
    setSummaryRequestId(null)
    setSummaryStreaming(false)
    setSummaryOpen(false)
    setSummaryResult(null)
    setSummaryStreamText('')
    setSummaryError(null)
  }

  const handlePromoteToChat = async () => {
    if (!summaryResult || promoting) return
    setPromoting(true)
    setSummaryError(null)
    try {
      const fallbackScope: KbChatScope | undefined =
        space || categoryPrefix.trim()
          ? {
              ...(space ? { space } : {}),
              ...(categoryPrefix.trim() ? { categoryPrefix: categoryPrefix.trim() } : {})
            }
          : undefined
      const scope = summaryScope ?? fallbackScope
      const session = await onPromoteSummaryToChat({
        query: summaryQuery || lastSearchedQuery || query.trim() || '搜索结果总结',
        answer: summaryResult.answer,
        citations: summaryResult.citations,
        ...(summaryResult.conflictHints.length > 0 ? { conflictHints: summaryResult.conflictHints } : {}),
        ...(summaryResult.usage ? { usage: summaryResult.usage } : {}),
        ...(summaryResult.model ? { model: summaryResult.model } : {}),
        ...(scope ? { scope } : {})
      })
      onJumpToChat(session.id)
    } catch (err) {
      setSummaryError(err instanceof Error ? err.message : String(err))
    } finally {
      setPromoting(false)
    }
  }

  const handleInlineSyncSource = async (relativePath: string) => {
    setSyncingHitPath(relativePath)
    setSyncError(null)
    try {
      await onSyncSourceEntry(relativePath)
      const q = lastSearchedQuery || query.trim()
      if (q || lastWasBrowse) {
        await executeSearch(q, lastSearchedQuery || lastWasBrowse ? lastSearchedFilters : activeFilters, browseAll)
      }
    } catch (err) {
      setSyncError(err instanceof Error ? err.message : String(err))
    } finally {
      setSyncingHitPath(null)
    }
  }

  const highlightTerms = useMemo(() => extractHighlightTerms(query), [query])
  const spaceOptions = useMemo(() => {
    const configured = status?.config.spaces.map((s) => s.name) ?? []
    const fromTax = taxonomy?.spaces.map((s) => s.name) ?? []
    return Array.from(new Set([...configured, ...fromTax, '收件箱']))
  }, [status, taxonomy])

  const showFtsDegradationNotice = Boolean(status && !status.index.modelReady)
  const backend = status?.embeddingBackend ?? (status?.embeddingMode === 'remote' ? 'cloud' : 'onnx')
  const activeModelId = status?.embeddingModelId || status?.model.modelId || 'bge-base-zh-v1.5'
  const ftsBannerBody =
    backend === 'ollama'
      ? status?.ollamaEmbedding?.error
        ? `${status.ollamaEmbedding.error}，暂不支持语义召回，关键词检索仍可正常使用。`
        : '本机 Ollama 向量服务未就绪（请确认 Ollama 已启动并已拉取模型），关键词检索仍可正常使用。'
      : backend === 'cloud'
        ? status?.remoteEmbeddingConfigured
          ? '远程 Embedding 模型暂未就绪或向量索引尚未完成，暂不支持语义召回，关键词检索仍可正常使用。'
          : '尚未配置远程 Embedding 模型，语义混合检索暂未启用，关键词检索仍可正常使用。'
        : `本地向量模型 ${activeModelId} 尚未就绪，暂不支持语义召回，关键词检索仍可正常使用。`
  const ftsBannerActionLabel =
    backend === 'onnx' ? `前往设置下载 ${activeModelId}` : '前往设置查看向量状态'
  const hasAnyFilter = Boolean(activeFilters)
  const showBrowseBreadcrumb = Boolean(response && (lastWasBrowse || hasAnyFilter) && browseBreadcrumbLabel)

  return (
    <div className={`kb-search-layout ${sidebarOpen ? 'sidebar-open' : ''}`}>
      {sidebarOpen && (
        <TaxonomySidebar
          taxonomy={taxonomy}
          selectedSpace={space}
          selectedCategoryPrefix={categoryPrefix}
          selectedEntryType={entryType}
          selectedTags={parsedTags}
          browsingAll={browseAll}
          onBrowseAll={handleBrowseAll}
          onSelectSpace={handleSelectSpace}
          onSelectCategory={handleSelectCategory}
          onToggleEntryType={handleToggleEntryType}
          onToggleTag={handleToggleTag}
          onRenameCategory={handleRenameCategoryWithSync}
          onRenameTag={handleRenameTagWithSync}
        />
      )}

      <div className="kb-search-main">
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
            <button
              type="button"
              className={`kb-btn ${sidebarOpen ? 'kb-btn-active' : ''}`}
              title={sidebarOpen ? '收起左侧目录树与标签云' : '展开左侧目录树与标签云'}
              onClick={() => setSidebarOpen((prev) => !prev)}
            >
              📂 目录树
            </button>

            <input
              type="text"
              className="kb-input flex-1 min-w-[200px]"
              placeholder="输入问题或关键词搜索知识库，或从左侧目录树直接浏览…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  clearDebounce()
                  void executeSearch(query, activeFilters, browseAll)
                }
              }}
            />
            {query && (
              <button
                type="button"
                className="kb-btn"
                onClick={() => {
                  clearDebounce()
                  immediateSearchRef.current = true
                  setQuery('')
                }}
              >
                清空
              </button>
            )}
            <button
              type="button"
              className="kb-btn kb-btn-primary"
              disabled={(!query.trim() && !hasAnyFilter && !browseAll) || searching}
              onClick={() => {
                clearDebounce()
                void executeSearch(query, activeFilters, browseAll)
              }}
            >
              {searching ? '检索中…' : '搜索'}
            </button>
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <select
              className="kb-select"
              value={space}
              onChange={(e) => {
                immediateSearchRef.current = true
                setSpace(e.target.value)
                if (!e.target.value) setCategoryPrefix('')
              }}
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
              className="kb-input w-36"
              placeholder="分类前缀（如 前端/React）"
              value={categoryPrefix}
              onChange={(e) => setCategoryPrefix(e.target.value)}
            />

            <select
              className="kb-select"
              value={entryType}
              onChange={(e) => {
                immediateSearchRef.current = true
                setEntryType(e.target.value as '' | KbEntryType)
              }}
            >
              <option value="">全部类型</option>
              {entryTypeOptions.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>

            <select
              className="kb-select"
              value={sourceType}
              onChange={(e) => {
                immediateSearchRef.current = true
                const next = e.target.value as '' | KbSourceType
                setSourceType(next)
                if (next !== 'agent') setAgentKind('')
              }}
            >
              <option value="">全部来源</option>
              {(Object.keys(SOURCE_TYPE_LABELS) as KbSourceType[]).filter((st) => st !== 'agent' || agentSourcesAvailable).map((st) => (
                <option key={st} value={st}>
                  {SOURCE_TYPE_LABELS[st]}
                </option>
              ))}
            </select>

            {sourceType === 'agent' && agentSourcesAvailable && (
              <select className="kb-select" aria-label="AI 会话来源" value={agentKind}
                onChange={(event) => {
                  immediateSearchRef.current = true
                  setAgentKind(event.currentTarget.value as '' | KbAgentKind)
                }}>
                <option value="">全部 AI 会话</option>
                {Object.entries(AGENT_KIND_LABELS).map(([kind, label]) => <option key={kind} value={kind}>{label}</option>)}
              </select>
            )}

            <input
              type="text"
              className="kb-input w-36"
              placeholder="标签（逗号分隔）"
              value={tagsInput}
              onChange={(e) => setTagsInput(e.target.value)}
            />

            <select
              className="kb-select"
              value={privacyMode}
              onChange={(e) => {
                immediateSearchRef.current = true
                setPrivacyMode(e.target.value as PrivacyFilterValue)
              }}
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

            {(hasAnyFilter || browseAll) && (
              <button type="button" className="kb-btn kb-btn-sm" onClick={handleResetFilters}>
                重置筛选
              </button>
            )}
          </div>
        </div>

        {searchError && (
          <div className="kb-banner kb-banner-error">
            <span>搜索失败：{searchError}</span>
            <button type="button" className="kb-btn kb-btn-sm" onClick={() => setSearchError(null)}>
              关闭
            </button>
          </div>
        )}

        {syncError && (
          <div className="kb-banner kb-banner-error">
            <span>同步源文件失败：{syncError}</span>
            <button type="button" className="kb-btn kb-btn-sm" onClick={() => setSyncError(null)}>
              关闭
            </button>
          </div>
        )}

        {/* 目录浏览面包屑栏 */}
        {showBrowseBreadcrumb && response && (
          <div className="kb-browse-bar">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span style={{ color: 'var(--kb-text-muted)' }}>当前浏览：</span>
              <strong style={{ color: 'var(--kb-text-heading)' }}>{browseBreadcrumbLabel}</strong>
              <span style={{ color: 'var(--kb-text-subtle)' }}>
                ·{' '}
                {!lastSearchedQuery.trim() && response.hits.length === BROWSE_LIMIT
                  ? `已展示最新 ${BROWSE_LIMIT} 篇`
                  : `共 ${response.hits.length} 篇`}
              </span>
            </div>
            <button type="button" className="kb-btn kb-btn-sm" onClick={handleResetFilters}>
              清除筛选
            </button>
          </div>
        )}

        {/* 结果统计栏 + AI 总结入口 */}
        {response && (
          <div
            className="mb-3 flex flex-wrap items-center justify-between gap-2 px-1 text-xs"
            style={{ color: 'var(--kb-text-muted)' }}
          >
            <div className="flex flex-wrap items-center gap-2">
              <span>
                {lastWasBrowse
                  ? !lastSearchedQuery.trim() && response.hits.length === BROWSE_LIMIT
                    ? `已展示最新 ${BROWSE_LIMIT} 篇`
                    : `共展示 ${response.hits.length} 条条目`
                  : `共找到 ${response.hits.length} 条匹配条目`}
              </span>
              {lastWasBrowse ? (
                <span className="kb-badge kb-badge-info">目录浏览</span>
              ) : (
                <span className={`kb-badge ${response.mode === 'hybrid' ? 'kb-badge-ok' : 'kb-badge-warn'}`}>
                  {response.mode === 'hybrid' ? '混合语义检索' : '纯全文检索'}
                </span>
              )}
              <span>耗时 {response.tookMs.toFixed(1)} ms</span>
            </div>

            {response.hits.length > 0 && (
              <button
                type="button"
                className="kb-btn kb-btn-sm kb-btn-primary"
                disabled={Boolean(aiSummaryDisabledReason) || summaryStreaming}
                title={
                  aiSummaryDisabledReason ??
                  `基于当前 ${nonPrivateHits.length} 条非私密命中结果流式生成带引用的 AI 总结`
                }
                onClick={() => void handleStartSummary()}
              >
                {summaryStreaming ? '✨ 正在总结…' : '✨ AI 总结当前结果'}
              </button>
            )}
          </div>
        )}

        {/* 可折叠流式 AI 总结面板 */}
        {summaryOpen && (
          <div className="kb-card kb-summary-card">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-bold" style={{ color: 'var(--kb-text-heading)' }}>
                  ✨ AI 总结当前结果
                </span>
                {summaryQuery && (
                  <span className="kb-badge kb-badge-muted">「{summaryQuery}」</span>
                )}
                {summaryStreaming ? (
                  <span className="kb-badge kb-badge-info">
                    <span className="kb-pulse-dot" />
                    生成中
                  </span>
                ) : summaryResult ? (
                  <span className="kb-badge kb-badge-ok">已完成</span>
                ) : null}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {summaryStreaming && (
                  <button
                    type="button"
                    className="kb-btn kb-btn-sm kb-btn-danger"
                    disabled={!summaryRequestId}
                    onClick={() => void handleStopSummary()}
                  >
                    停止生成
                  </button>
                )}
                {!summaryStreaming && summaryResult && summaryResult.answer && (
                  <button
                    type="button"
                    className="kb-btn kb-btn-sm kb-btn-primary"
                    disabled={promoting}
                    onClick={() => void handlePromoteToChat()}
                  >
                    {promoting ? '转入中…' : '继续追问（转入 AI 问答）→'}
                  </button>
                )}
                <button
                  type="button"
                  className="kb-btn kb-btn-sm"
                  onClick={() => setSummaryCollapsed((prev) => !prev)}
                >
                  {summaryCollapsed ? '展开' : '收起'}
                </button>
                <button type="button" className="kb-btn kb-btn-sm" onClick={handleCloseSummary}>
                  关闭
                </button>
              </div>
            </div>

            {!summaryCollapsed && (
              <div className="mt-3">
                {summaryError && (
                  <div className="kb-banner kb-banner-error !mb-2">
                    <span>{summaryError}</span>
                  </div>
                )}

                {summaryStreaming ? (
                  summaryStreamText ? (
                    <SafeMarkdown content={summaryStreamText} />
                  ) : (
                    <div className="text-xs" style={{ color: 'var(--kb-text-muted)' }}>
                      正在汇总当前非私密搜索结果并生成带引用的精炼总结…
                    </div>
                  )
                ) : summaryResult ? (
                  <>
                    <SafeMarkdown
                      content={summaryResult.answer}
                      citations={summaryResult.citations}
                      onCitationClick={(cit) => void onOpenEntry(cit.path, cit.heading || undefined)}
                    />
                    <RagMessageExtras
                      citations={summaryResult.citations}
                      conflictHints={summaryResult.conflictHints}
                      usage={summaryResult.usage}
                      model={summaryResult.model}
                      onOpenEntry={onOpenEntry}
                      onMarkSuperseded={onMarkSuperseded}
                      onViewEvolution={onViewEvolution}
                    />
                  </>
                ) : summaryStreamText ? (
                  <SafeMarkdown content={summaryStreamText} />
                ) : null}
              </div>
            )}
          </div>
        )}

        {/* 搜索结果卡片 */}
        {!response && !searching && (
          <div className="kb-card kb-empty">
            <div className="mb-1.5 text-sm font-semibold" style={{ color: 'var(--kb-text-secondary)' }}>
              输入关键词检索，或点击左侧目录树 / 标签云直接浏览
            </div>
            <div className="mb-3">
              支持中文语义混合召回与多条件筛选，点击命中条目或片段可直接跳转 Markdown 编辑器定位段落。
            </div>
            {taxonomy && taxonomy.totalDocs > 0 && (
              <button type="button" className="kb-btn kb-btn-sm" onClick={handleBrowseAll}>
                浏览全部 {taxonomy.totalDocs} 篇条目
              </button>
            )}
          </div>
        )}

        {response && response.hits.length === 0 && (
          <div className="kb-card kb-empty">
            {lastWasBrowse
              ? '当前筛选范围内暂无知识库条目，可点击左侧其他空间/分类或清除筛选。'
              : `未找到与「${lastSearchedQuery || query.trim()}」匹配的知识库条目，可尝试简化关键词或调整筛选条件。`}
          </div>
        )}

        {response && response.hits.length > 0 && (
          <div className="flex flex-col gap-3">
            {response.hits.map((hit) => (
              <SearchResultCard
                key={hit.docId}
                hit={hit}
                terms={highlightTerms}
                entryTypes={entryTypes}
                selectedTags={parsedTags}
                syncing={syncingHitPath === hit.path}
                onOpenEntry={onOpenEntry}
                onViewEvolution={onViewEvolution}
                onOpenSourceFile={onOpenSourceFile}
                onRevealSourceFile={onRevealSourceFile}
                onSyncSource={() => void handleInlineSyncSource(hit.path)}
                onSelectScope={handleSelectCategory}
                onToggleTag={handleToggleTag}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

function SearchResultCard({
  hit,
  terms,
  entryTypes,
  selectedTags,
  syncing,
  onOpenEntry,
  onViewEvolution,
  onOpenSourceFile,
  onRevealSourceFile,
  onSyncSource,
  onSelectScope,
  onToggleTag
}: {
  hit: KbSearchHit
  terms: string[]
  entryTypes?: KbEntryTypeConfig[]
  selectedTags: string[]
  syncing: boolean
  onOpenEntry: (relativePath: string, heading?: string) => Promise<void>
  onViewEvolution: (relativePath: string) => void
  onOpenSourceFile: (relativePath: string) => Promise<void>
  onRevealSourceFile: (relativePath: string) => Promise<void>
  onSyncSource: () => void
  onSelectScope: (space: string, category: string) => void
  onToggleTag: (tag: string) => void
}) {
  const pathDisplay = hit.category ? `${hit.space} / ${hit.category}` : hit.space
  const dateDisplay = hit.sourceType === 'agent'
    ? formatShortDate(hit.agentOccurredAt) || '证据时间未知' : formatShortDate(hit.updatedAt || hit.capturedAt)
  const supersededPath = hit.supersededBy
  const supersededLabel = hit.supersededByTitle || (supersededPath ? extractEntryDisplayTitle(supersededPath) : '')
  const hasLinkedSource = hit.sourceType === 'file' && Boolean(hit.sourcePath)
  const isSourceMissing = hit.sourceSyncState === 'missing'
  const isSourceModified = hit.sourceSyncState === 'modified'
  const selectedTagSet = new Set(selectedTags.map((t) => t.toLowerCase()))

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

            <span className="kb-badge kb-badge-info">{getEntryTypeLabel(hit.type, entryTypes)}</span>
            <span className="kb-badge kb-badge-muted">{SOURCE_TYPE_LABELS[hit.sourceType] || hit.sourceType}</span>
            {hit.sourceType === 'agent' && hit.agentKind && (
              <span className="kb-badge kb-badge-muted">{AGENT_KIND_LABELS[hit.agentKind]}</span>
            )}
            {hit.privacy === 'private' && <span className="kb-badge kb-badge-purple">私密</span>}
            {hit.status === 'superseded' && <span className="kb-badge kb-badge-warn">已过时</span>}
            {hit.status === 'superseded' && supersededPath && (
              <button
                type="button"
                className="kb-btn kb-btn-sm kb-btn-warn"
                onClick={() => void onOpenEntry(supersededPath)}
                title={`跳转至最新条目：${supersededPath}`}
              >
                已被《{supersededLabel}》取代 →
              </button>
            )}

            {/* Source file sync state badge */}
            {hasLinkedSource && isSourceModified && (
              <span className="kb-badge kb-badge-warn" title={`源文件已变更：${hit.sourcePath}`}>
                源文件已更新
              </span>
            )}
            {hasLinkedSource && isSourceMissing && (
              <span className="kb-badge kb-badge-danger" title={`源文件不存在或不可访问：${hit.sourcePath}`}>
                源文件失效
              </span>
            )}
            {hasLinkedSource && !isSourceModified && !isSourceMissing && hit.sourceMode === 'link' && (
              <span className="kb-badge kb-badge-muted" title={`引用源文件：${hit.sourcePath}`}>
                引用源文件
              </span>
            )}
          </div>

          <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs" style={{ color: 'var(--kb-text-subtle)' }}>
            <button
              type="button"
              className="kb-meta-pill-btn"
              title={`点击筛选「${pathDisplay}」下的条目`}
              onClick={() => onSelectScope(hit.space, hit.category || '')}
            >
              📁 {pathDisplay}
            </button>
            {dateDisplay && <span>· {hit.agentOccurredAt ? '结论 ' : ''}{dateDisplay}</span>}
            {hit.tags.map((tag) => {
              const tagActive = selectedTagSet.has(tag.toLowerCase())
              return (
                <button
                  key={tag}
                  type="button"
                  className={`kb-meta-pill-btn ${tagActive ? 'active' : ''}`}
                  title={tagActive ? `点击取消按 #${tag} 筛选` : `点击按 #${tag} 筛选`}
                  onClick={() => onToggleTag(tag)}
                >
                  #{tag}
                </button>
              )
            })}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {hasLinkedSource && isSourceModified && (
            <button
              type="button"
              className="kb-btn kb-btn-sm kb-btn-warn"
              disabled={syncing}
              onClick={onSyncSource}
              title="重新解析源文件并刷新知识库内容与索引"
            >
              {syncing ? '同步中…' : '同步更新'}
            </button>
          )}
          {hasLinkedSource && (
            <>
              <button
                type="button"
                className="kb-btn kb-btn-sm"
                disabled={isSourceMissing}
                onClick={() => void onOpenSourceFile(hit.path)}
                title={isSourceMissing ? '源文件已失效' : `使用系统默认程序打开：${hit.sourcePath}`}
              >
                打开源文件
              </button>
              <button
                type="button"
                className="kb-btn kb-btn-sm"
                disabled={isSourceMissing}
                onClick={() => void onRevealSourceFile(hit.path)}
                title={isSourceMissing ? '源文件已失效' : `在资源管理器中定位：${hit.sourcePath}`}
              >
                定位
              </button>
            </>
          )}
          <button
            type="button"
            className="kb-btn kb-btn-sm"
            onClick={() => onViewEvolution(hit.path)}
            title="查看该条目的主题演变脉络"
          >
            演变
          </button>
          <button
            type="button"
            className="kb-btn kb-btn-sm"
            onClick={() => void onOpenEntry(hit.path)}
          >
            打开编辑
          </button>
        </div>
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
