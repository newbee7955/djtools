import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  getSDK,
  type KbAskRequest,
  type KbBatchIngestProgress,
  type KbConfigPatch,
  type KbDirectoryBatchIngestRequest,
  type KbDirectoryBatchIngestResult,
  type KbDirectoryScanResult,
  type KbJobRecord,
  type KbPendingEntry,
  type KbPromoteSummaryInput,
  type KbRagStreamEvent,
  type KbRenameCategoryRequest,
  type KbRenameTagRequest,
  type KbSearchFilters,
  type KbSourceEntryStatus,
  type KbSourceRemapMapping,
  type KbSourceSyncOptions,
  type KbStatusResponse,
  type KbSummarizeSearchRequest,
  type KbTaxonomyResponse,
  type KbTimelineRequest
} from '@doujiao/plugin-sdk'
import { SearchTab } from './components/SearchTab'
import { ChatTab } from './components/ChatTab'
import { TimelineTab } from './components/TimelineTab'
import { RecordsTab } from './components/RecordsTab'
import { ConnectorsTab } from './components/ConnectorsTab'
import { AgentSessionsTab } from './components/AgentSessionsTab'
import { SettingsTab } from './components/SettingsTab'
import { DirectoryIngestModal } from './components/DirectoryIngestModal'

type TabId = 'search' | 'chat' | 'timeline' | 'records' | 'connectors' | 'agents' | 'settings'
type RecordSource = '' | 'agent' | 'confluence' | 'jira'

export default function App() {
  const [tab, setTab] = useState<TabId>('search')
  const [status, setStatus] = useState<KbStatusResponse | null>(null)
  const [taxonomy, setTaxonomy] = useState<KbTaxonomyResponse | null>(null)
  const [pendingEntries, setPendingEntries] = useState<KbPendingEntry[]>([])
  const [jobs, setJobs] = useState<KbJobRecord[]>([])
  const [recordSource, setRecordSource] = useState<RecordSource>('')
  const recordSourceRef = useRef<RecordSource>('')
  const jobsRequest = useRef(0)
  const [indexRevision, setIndexRevision] = useState(0)
  const [sourceStatuses, setSourceStatuses] = useState<KbSourceEntryStatus[]>([])
  const [busy, setBusy] = useState(false)
  const [downloadingPending, setDownloadingPending] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null)

  // Cross-tab navigation targets
  const navSeqRef = useRef(0)
  const [targetChatSession, setTargetChatSession] = useState<{ id: string; seq: number } | null>(null)
  const [evolutionTarget, setEvolutionTarget] = useState<{ path: string; seq: number } | null>(null)

  // Directory batch ingest modal state
  const dirScanReqIdRef = useRef(0)
  const batchTokenRef = useRef(0)
  const activeBatchRef = useRef<{ dirPath: string; token: number } | null>(null)
  const [dirModalOpen, setDirModalOpen] = useState(false)
  const [dirScanLoading, setDirScanLoading] = useState(false)
  const [dirScan, setDirScan] = useState<KbDirectoryScanResult | null>(null)
  const [dirScanError, setDirScanError] = useState<string | null>(null)
  const [dirIngestProgress, setDirIngestProgress] = useState<KbBatchIngestProgress | null>(null)
  const [dirIngestResult, setDirIngestResult] = useState<KbDirectoryBatchIngestResult | null>(null)

  // RAG streaming event listeners forwarded from single api.onProgress subscription
  const ragListenersRef = useRef<Set<(ev: KbRagStreamEvent) => void>>(new Set())
  const taxonomyRefreshTimerRef = useRef<number | null>(null)
  const indexStatusTimerRef = useRef<number | null>(null)
  const pendingIndexStatusRef = useRef<KbStatusResponse['index'] | null>(null)

  const subscribeRagEvent = useCallback((listener: (ev: KbRagStreamEvent) => void) => {
    ragListenersRef.current.add(listener)
    return () => {
      ragListenersRef.current.delete(listener)
    }
  }, [])

  const sdk = useMemo(() => {
    try {
      return getSDK()
    } catch {
      return null
    }
  }, [])
  const api = sdk?.kb ?? null

  const refreshStatus = useCallback(async () => {
    if (!api) return
    const nextStatus = await api.getStatus()
    setStatus(nextStatus)
  }, [api])

  const refreshTaxonomy = useCallback(async () => {
    if (!api) return
    const nextTaxonomy = await api.getTaxonomy()
    setTaxonomy(nextTaxonomy)
  }, [api])

  const refreshSources = useCallback(async (force = false) => {
    if (!api) return
    const nextSources = await api.listSourceStatuses(force)
    setSourceStatuses(nextSources)
  }, [api])

  const refreshJobs = useCallback(async () => {
    if (!api) return
    const seq = ++jobsRequest.current
    const next = await api.listJobs(100, recordSourceRef.current || undefined)
    if (seq === jobsRequest.current) setJobs(next)
  }, [api])

  useEffect(() => {
    if (tab === 'records') void refreshJobs().catch(() => setErrorMsg('无法读取收录记录，请刷新。'))
  }, [tab, recordSource, indexRevision, refreshJobs])

  const refreshRecords = useCallback(async () => {
    if (!api) return
    const [nextPending, nextSources] = await Promise.all([
      api.listPendingEntries(),
      api.listSourceStatuses(),
      refreshJobs()
    ])
    setPendingEntries(nextPending)
    setSourceStatuses(nextSources)
  }, [api, refreshJobs])

  const refreshAll = useCallback(async () => {
    if (!api) return
    try {
      await Promise.all([refreshStatus(), refreshRecords(), refreshTaxonomy()])
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    }
  }, [api, refreshStatus, refreshRecords, refreshTaxonomy])

  const handleOpenDirectoryScanByPath = useCallback(
    async (dirPath: string) => {
      if (!api) return
      if (activeBatchRef.current) {
        setNoticeMsg('当前目录批量收录尚未完成，请等待完成后再收录其他目录')
        setDirModalOpen(true)
        return
      }
      const reqId = ++dirScanReqIdRef.current
      setTab('records')
      setDirModalOpen(true)
      setDirScanLoading(true)
      setDirScan(null)
      setDirScanError(null)
      setDirIngestProgress(null)
      setDirIngestResult(null)
      try {
        const scan = await api.scanDirectoryForIngest(dirPath)
        if (dirScanReqIdRef.current !== reqId || activeBatchRef.current) return
        setDirScan(scan)
      } catch (err) {
        if (dirScanReqIdRef.current !== reqId || activeBatchRef.current) return
        setDirScanError(err instanceof Error ? err.message : String(err))
      } finally {
        if (dirScanReqIdRef.current === reqId) {
          setDirScanLoading(false)
        }
      }
    },
    [api]
  )

  const handleSelectDirectoryForIngest = useCallback(async () => {
    if (!api) return
    if (activeBatchRef.current) {
      setNoticeMsg('当前目录批量收录尚未完成，请等待完成后再选择其他文件夹')
      setDirModalOpen(true)
      return
    }
    setErrorMsg(null)
    try {
      const res = await api.selectDirectoryForIngest()
      if (res.canceled || activeBatchRef.current) return
      if (res.scan) {
        dirScanReqIdRef.current += 1
        setDirScan(res.scan)
        setDirScanLoading(false)
        setDirScanError(null)
        setDirIngestProgress(null)
        setDirIngestResult(null)
        setDirModalOpen(true)
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    }
  }, [api])

  const handleConfirmDirectoryIngest = useCallback(
    async (req: KbDirectoryBatchIngestRequest) => {
      if (!api || activeBatchRef.current) return
      const token = ++batchTokenRef.current
      activeBatchRef.current = { dirPath: req.dirPath, token }
      setBusy(true)
      setDirScanError(null)
      setDirIngestResult(null)
      setDirIngestProgress({
        batchId: '',
        dirPath: req.dirPath,
        processed: 0,
        total: req.filePaths.length,
        succeeded: 0,
        skipped: 0,
        failed: 0,
        done: false
      })
      try {
        const res = await api.ingestDirectoryBatch(req)
        if (activeBatchRef.current?.token !== token) return
        setDirIngestResult(res)
        setDirIngestProgress((prev) =>
          prev
            ? {
                ...prev,
                batchId: res.batchId,
                processed: res.total,
                total: res.total,
                succeeded: res.succeeded,
                skipped: res.skipped,
                failed: res.failed,
                done: true
              }
            : null
        )
        await refreshAll()
        setNoticeMsg(
          `目录批量收录完成：成功 ${res.succeeded} 条 · 跳过 ${res.skipped} 条 · 失败 ${res.failed} 条`
        )
      } catch (err) {
        if (activeBatchRef.current?.token !== token) return
        setDirIngestProgress(null)
        setDirScanError(err instanceof Error ? err.message : String(err))
      } finally {
        if (activeBatchRef.current?.token === token) {
          activeBatchRef.current = null
          setBusy(false)
        }
      }
    },
    [api, refreshAll]
  )

  const handleCloseDirectoryModal = useCallback(() => {
    if (activeBatchRef.current || (dirIngestProgress && !dirIngestProgress.done)) return
    dirScanReqIdRef.current += 1
    setDirModalOpen(false)
    setDirScanLoading(false)
    setDirScan(null)
    setDirScanError(null)
    setDirIngestProgress(null)
    setDirIngestResult(null)
  }, [dirIngestProgress])

  useEffect(() => {
    if (!api) return
    void refreshAll()

    const unsubProgress = api.onProgress((ev) => {
      if (ev.type === 'index') {
        const applyIndexStatus = (status: KbStatusResponse['index']) => {
          setStatus((prev) => (prev ? { ...prev, index: status } : prev))
          if (status.state === 'idle') {
            if (taxonomyRefreshTimerRef.current !== null) {
              window.clearTimeout(taxonomyRefreshTimerRef.current)
            }
            taxonomyRefreshTimerRef.current = window.setTimeout(() => {
              taxonomyRefreshTimerRef.current = null
              setIndexRevision(n => n + 1)
              void refreshTaxonomy().catch(() => {})
            }, 350)
          }
        }
        if (ev.status.state === 'indexing' || ev.status.state === 'scanning') {
          pendingIndexStatusRef.current = ev.status
          if (indexStatusTimerRef.current === null) {
            indexStatusTimerRef.current = window.setTimeout(() => {
              indexStatusTimerRef.current = null
              const pending = pendingIndexStatusRef.current
              pendingIndexStatusRef.current = null
              if (pending) applyIndexStatus(pending)
            }, 200)
          }
        } else {
          if (indexStatusTimerRef.current !== null) {
            window.clearTimeout(indexStatusTimerRef.current)
            indexStatusTimerRef.current = null
          }
          pendingIndexStatusRef.current = null
          applyIndexStatus(ev.status)
        }
      } else if (ev.type === 'model') {
        setStatus((prev) => (prev ? { ...prev, model: ev.status } : prev))
        if (ev.status.state === 'downloading') {
          setDownloadingPending(false)
        }
        if (ev.status.state === 'ready') {
          void refreshStatus().catch(() => {})
        }
      } else if (ev.type === 'rag') {
        for (const listener of ragListenersRef.current) {
          try {
            listener(ev.event)
          } catch {
            // Isolate listener errors
          }
        }
      } else if (ev.type === 'batch-ingest') {
        const active = activeBatchRef.current
        if (active && ev.progress.dirPath.toLowerCase() === active.dirPath.toLowerCase()) {
          setDirIngestProgress(ev.progress)
        }
      }
    })

    const unsubShown = sdk?.lifecycle.onShown?.(() => {
      void refreshAll()
    })

    const unsubIntent = sdk?.lifecycle.onIntent?.((intent) => {
      if (intent.type === 'ingest-directory' && typeof intent.dirPath === 'string' && intent.dirPath.trim()) {
        void handleOpenDirectoryScanByPath(intent.dirPath)
      }
    })

    return () => {
      if (taxonomyRefreshTimerRef.current !== null) {
        window.clearTimeout(taxonomyRefreshTimerRef.current)
        taxonomyRefreshTimerRef.current = null
      }
      if (indexStatusTimerRef.current !== null) {
        window.clearTimeout(indexStatusTimerRef.current)
        indexStatusTimerRef.current = null
      }
      unsubProgress()
      unsubShown?.()
      unsubIntent?.()
    }
  }, [api, sdk, refreshAll, refreshStatus, refreshTaxonomy, handleOpenDirectoryScanByPath])

  const runAction = async (fn: () => Promise<void>): Promise<boolean> => {
    setBusy(true)
    setErrorMsg(null)
    try {
      await fn()
      return true
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
      return false
    } finally {
      setBusy(false)
    }
  }

  const handleJumpToChat = useCallback((sessionId: string) => {
    navSeqRef.current += 1
    setTargetChatSession({ id: sessionId, seq: navSeqRef.current })
    setTab('chat')
  }, [])

  const handleViewEvolution = useCallback((relativePath: string) => {
    navSeqRef.current += 1
    setEvolutionTarget({ path: relativePath, seq: navSeqRef.current })
    setTab('timeline')
  }, [])

  const handleSearch = useCallback(
    async (query: string, filters?: KbSearchFilters, limit?: number) => {
      if (!api) throw new Error('知识库接口不可用')
      return api.search({ query, filters, limit: limit ?? 20 })
    },
    [api]
  )

  const handleRenameCategory = useCallback(
    async (req: KbRenameCategoryRequest) => {
      if (!api) throw new Error('知识库接口不可用')
      setErrorMsg(null)
      const res = await api.renameCategory(req)
      await Promise.all([
        refreshTaxonomy().catch(() => {}),
        refreshRecords().catch(() => {}),
        refreshStatus().catch(() => {})
      ])
      const targetDesc = req.toCategory.trim()
        ? `${req.space}/${req.toCategory.trim()}`
        : `${req.space}（根目录）`
      setNoticeMsg(
        `分类整理完成：已将「${req.space}/${req.fromCategory}」下 ${res.movedCount} 篇条目移动至「${targetDesc}」${
          res.updatedRefCount > 0 ? `，同步更新 ${res.updatedRefCount} 处关联引用` : ''
        }${res.failedItems?.length ? `；${res.failedItems.length} 个文件移动失败，请稍后重试` : ''}`
      )
      return res
    },
    [api, refreshTaxonomy, refreshRecords, refreshStatus]
  )

  const handleRenameTag = useCallback(
    async (req: KbRenameTagRequest) => {
      if (!api) throw new Error('知识库接口不可用')
      setErrorMsg(null)
      const res = await api.renameTag(req)
      await Promise.all([
        refreshTaxonomy().catch(() => {}),
        refreshRecords().catch(() => {}),
        refreshStatus().catch(() => {})
      ])
      const toTrimmed = req.toTag.trim()
      if (toTrimmed) {
        setNoticeMsg(
          `标签整理完成：已将 #${req.fromTag} 重命名/合并为 #${toTrimmed}（共更新 ${res.updatedCount} 篇条目）`
        )
      } else {
        setNoticeMsg(`标签整理完成：已从 ${res.updatedCount} 篇条目中移除标签 #${req.fromTag}`)
      }
      return res
    },
    [api, refreshTaxonomy, refreshRecords, refreshStatus]
  )

  const handleOpenEntry = useCallback(
    async (relativePath: string, heading?: string) => {
      if (!api) return
      setErrorMsg(null)
      try {
        await api.openEntry(relativePath, heading)
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err))
      }
    },
    [api]
  )

  const handleOpenSourceFile = useCallback(
    async (relativePath: string) => {
      if (!api) return
      setErrorMsg(null)
      try {
        await api.openSourceFile(relativePath)
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err))
      }
    },
    [api]
  )

  const handleRevealSourceFile = useCallback(
    async (relativePath: string) => {
      if (!api) return
      setErrorMsg(null)
      try {
        await api.revealSourceFile(relativePath)
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err))
      }
    },
    [api]
  )

  const handleSyncSourceEntry = useCallback(
    async (relativePath: string, options?: KbSourceSyncOptions) => {
      if (!api) throw new Error('知识库接口不可用')
      setErrorMsg(null)
      const res = await api.syncSourceEntry(relativePath, options)
      if (res.error) {
        setErrorMsg(`源文件同步失败：${res.error}`)
      } else if (res.updated) {
        setNoticeMsg('源文件已同步更新，索引将自动刷新')
      }
      await Promise.all([refreshSources().catch(() => {}), refreshStatus().catch(() => {})])
      return res
    },
    [api, refreshSources, refreshStatus]
  )

  const handleSyncSourcesBatch = useCallback(
    async (relativePaths: string[], options?: KbSourceSyncOptions) => {
      if (!api) throw new Error('知识库接口不可用')
      setErrorMsg(null)
      const results = await api.syncSourceEntriesBatch(relativePaths, options)
      await Promise.all([refreshSources().catch(() => {}), refreshStatus().catch(() => {})])
      return results
    },
    [api, refreshSources, refreshStatus]
  )

  const handlePreviewSourceRemap = useCallback(async () => {
    if (!api) throw new Error('知识库接口不可用')
    setErrorMsg(null)
    return api.previewSourceRemap()
  }, [api])

  const handleApplySourceRemap = useCallback(
    async (mappings: KbSourceRemapMapping[]) => {
      if (!api) throw new Error('知识库接口不可用')
      setErrorMsg(null)
      const result = await api.applySourceRemap(mappings)
      await Promise.all([refreshSources().catch(() => {}), refreshStatus().catch(() => {})])
      return result
    },
    [api, refreshSources, refreshStatus]
  )

  const handleMarkSuperseded = useCallback(
    async (oldPath: string, newPath: string) => {
      if (!api) throw new Error('知识库接口不可用')
      setErrorMsg(null)
      const res = await api.markSuperseded(oldPath, newPath)
      setNoticeMsg('已将旧条目标记为「已过时」并关联至新条目')
      return res
    },
    [api]
  )

  const handleSummarizeSearch = useCallback(
    async (req: KbSummarizeSearchRequest) => {
      if (!api) throw new Error('知识库接口不可用')
      return api.summarizeSearch(req)
    },
    [api]
  )

  const handleAsk = useCallback(
    async (req: KbAskRequest) => {
      if (!api) throw new Error('知识库接口不可用')
      return api.ask(req)
    },
    [api]
  )

  const handleCancelAsk = useCallback(
    async (requestId: string) => {
      if (!api) return { canceled: false }
      return api.cancelAsk(requestId)
    },
    [api]
  )

  const handlePromoteSummaryToChat = useCallback(
    async (input: KbPromoteSummaryInput) => {
      if (!api) throw new Error('知识库接口不可用')
      return api.promoteSummaryToChat(input)
    },
    [api]
  )

  const handleListChats = useCallback(async () => {
    if (!api) return []
    return api.listChats()
  }, [api])

  const handleGetChat = useCallback(
    async (sessionId: string) => {
      if (!api) return null
      return api.getChat(sessionId)
    },
    [api]
  )

  const handleRenameChat = useCallback(
    async (sessionId: string, title: string) => {
      if (!api) throw new Error('知识库接口不可用')
      return api.renameChat(sessionId, title)
    },
    [api]
  )

  const handleDeleteChat = useCallback(
    async (sessionId: string) => {
      if (!api) return false
      return api.deleteChat(sessionId)
    },
    [api]
  )

  const handleGetTimeline = useCallback(
    async (req?: KbTimelineRequest) => {
      if (!api) return { groups: [], total: 0, hasMore: false }
      return api.getTimeline(req)
    },
    [api]
  )

  const handleGetTopicEvolution = useCallback(
    async (relativePath: string) => {
      if (!api) return { anchorPath: relativePath, nodes: [], edges: [] }
      return api.getTopicEvolution(relativePath)
    },
    [api]
  )

  const sourceIssueCount = useMemo(
    () => sourceStatuses.filter((s) => s.state === 'modified' || s.state === 'missing').length,
    [sourceStatuses]
  )

  if (!api) {
    return (
      <div className="kb-shell">
        <div className="kb-banner kb-banner-error">
          未检测到宿主 knowledge.base 能力，请确认在豆角工具箱（v1.4+）中以官方插件运行。
        </div>
      </div>
    )
  }

  const handleCaptureClipboard = async () => {
    await runAction(async () => {
      const created = await api.captureClipboard()
      if (created.length === 0) {
        setNoticeMsg('当前剪贴板为空或无支持收录的内容')
      } else {
        setNoticeMsg(`已触发剪贴板收录（${created.length} 项）`)
      }
      await refreshRecords()
    })
  }

  const handleCaptureScreenshot = async () => {
    await runAction(async () => {
      const created = await api.captureScreenshot()
      if (!created) {
        setNoticeMsg('已取消截图收录')
      } else {
        setNoticeMsg('已触发截图收录')
      }
      await refreshRecords()
    })
  }

  const handleReprocessEntry = async (relativePath: string) => {
    setErrorMsg(null)
    try {
      const res = await api.reprocessEntry(relativePath)
      setNoticeMsg(
        res.updated
          ? `已完成 AI 归类：${res.classification.title} → ${res.relativePath}`
          : `处理完成（AI 状态：${res.classification.ai.status}）`
      )
      await Promise.all([refreshRecords(), refreshStatus(), refreshTaxonomy()])
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    }
  }

  const handleUndoJob = async (jobId: string) => {
    setErrorMsg(null)
    try {
      const reverted = await api.undoJob(jobId)
      setNoticeMsg(
        reverted.mergedIntoPath
          ? '已撤销该合并记录并恢复原条目内容'
          : '已撤销该收录记录并将文件移入回收站'
      )
      await Promise.all([refreshRecords(), refreshStatus(), refreshTaxonomy()])
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    }
  }

  const handleSelectDirectory = async () => {
    await runAction(async () => {
      const res = await api.selectDirectory()
      if (!res.canceled) {
        setTargetChatSession(null)
        setEvolutionTarget(null)
        if (res.status) setStatus(res.status)
        else await refreshStatus()
        await Promise.all([refreshRecords(), refreshTaxonomy()])
        const brokenCount = res.brokenSourceCount ?? 0
        if (brokenCount > 0) {
          setNoticeMsg(
            `已切换知识库目录至 ${res.rootDir}；检测到 ${brokenCount} 条失效的源文件引用，请前往「收录记录 → 全部已收录文件位置与同步」批量修复`
          )
        } else {
          setNoticeMsg(`已切换知识库目录至 ${res.rootDir}`)
        }
      }
    })
  }

  const handleOpenExistingDirectory = async () => {
    await runAction(async () => {
      const res = await api.openExistingDirectory()
      if (!res.canceled) {
        setTargetChatSession(null)
        setEvolutionTarget(null)
        if (res.status) setStatus(res.status)
        else await refreshStatus()
        await Promise.all([refreshRecords(), refreshTaxonomy()])
        const brokenCount = res.brokenSourceCount ?? 0
        if (brokenCount > 0) {
          setNoticeMsg(
            `已打开知识库目录 ${res.rootDir}；检测到 ${brokenCount} 条失效的源文件引用，请前往「收录记录 → 全部已收录文件位置与同步」批量修复`
          )
        } else {
          setNoticeMsg(`已打开知识库目录 ${res.rootDir}`)
        }
      }
    })
  }

  const handleUpdateConfig = (patch: KbConfigPatch): Promise<boolean> =>
    runAction(async () => {
      const next = await api.updateConfig(patch)
      setStatus(next)
      await refreshTaxonomy().catch(() => {})
      setNoticeMsg('知识库配置已保存')
    })

  const handleDownloadModel = async () => {
    setErrorMsg(null)
    setDownloadingPending(true)
    const activeModelName = status?.embeddingModelId || status?.model.modelId || 'bge-base-zh-v1.5'
    setNoticeMsg(`已开始下载 ${activeModelName} 本地向量模型…`)
    try {
      const nextModel = await api.downloadModel()
      setStatus((prev) => (prev ? { ...prev, model: nextModel } : prev))
      await refreshStatus()
      if (nextModel.state === 'ready') {
        setNoticeMsg(`本地向量模型 ${nextModel.modelId || activeModelName} 已就绪，正在后台补全向量索引`)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (!msg.includes('已取消')) {
        setErrorMsg(msg)
      }
    } finally {
      setDownloadingPending(false)
    }
  }

  const handleCancelModelDownload = async () => {
    await api.cancelModelDownload().catch(() => {})
    await refreshStatus().catch(() => {})
    setNoticeMsg('已取消模型下载')
  }

  const handleImportModel = async (mode: 'zip' | 'directory') => {
    await runAction(async () => {
      const res = await api.importModel({ mode })
      if (!res.canceled) {
        await refreshStatus()
        setNoticeMsg('离线向量模型导入成功')
      }
    })
  }

  const handlePauseIndex = async () => {
    await runAction(async () => {
      await api.pauseIndex()
      await refreshStatus()
    })
  }

  const handleResumeIndex = async () => {
    await runAction(async () => {
      await api.resumeIndex()
      await refreshStatus()
    })
  }

  const handleRebuildIndex = async () => {
    await runAction(async () => {
      await api.rebuildIndex()
      await refreshStatus()
      setNoticeMsg('已触发全量重建索引')
    })
  }

  const kbRootKey = status?.config.rootDir ?? 'default'

  return (
    <div className="kb-shell">
      <header className="kb-header">
        <div className="kb-brand">
          <div className="kb-logo">📚</div>
          <div>
            <h1 className="kb-title">豆角 AI 知识库</h1>
            <p className="kb-subtitle">
              {status
                ? `${status.config.rootDir} · ${status.index.docCount} 篇文档 · ${
                    status.index.modelReady ? '混合语义检索就绪' : '纯全文检索模式'
                  }`
                : '本地 Markdown 优先 · 中文全文与 int8 向量混合检索'}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            className="kb-btn kb-btn-primary"
            disabled={busy}
            onClick={() => void handleSelectDirectoryForIngest()}
          >
            📁 导入文件夹
          </button>
          <button className="kb-btn" disabled={busy} onClick={() => void refreshAll()}>
            刷新状态
          </button>
        </div>
      </header>

      {noticeMsg && (
        <div className="kb-banner kb-banner-success">
          <span>{noticeMsg}</span>
          <button className="kb-btn kb-btn-sm" onClick={() => setNoticeMsg(null)}>
            关闭
          </button>
        </div>
      )}

      {errorMsg && (
        <div className="kb-banner kb-banner-error">
          <span>{errorMsg}</span>
          <button className="kb-btn kb-btn-sm" onClick={() => setErrorMsg(null)}>
            关闭
          </button>
        </div>
      )}

      <nav className="kb-tabs">
        <button className={`kb-tab ${tab === 'search' ? 'active' : ''}`} onClick={() => setTab('search')}>
          搜索
        </button>
        <button className={`kb-tab ${tab === 'chat' ? 'active' : ''}`} onClick={() => setTab('chat')}>
          AI 问答
        </button>
        <button className={`kb-tab ${tab === 'timeline' ? 'active' : ''}`} onClick={() => setTab('timeline')}>
          时间线
        </button>
        <button className={`kb-tab ${tab === 'records' ? 'active' : ''}`} onClick={() => setTab('records')}>
          收录记录
          {pendingEntries.length > 0 && (
            <span className="kb-tab-badge">{pendingEntries.length} 待归类</span>
          )}
          {sourceIssueCount > 0 && (
            <span className="kb-tab-badge kb-tab-badge-warn" title="检测到已修改或已失效的引用源文件">
              {sourceIssueCount} 源文件
            </span>
          )}
        </button>
        <button
          className={`kb-tab ${tab === 'connectors' ? 'active' : ''}`}
          onClick={() => setTab('connectors')}
        >
          连接器
        </button>
        <button
          className={`kb-tab ${tab === 'agents' ? 'active' : ''}`}
          aria-current={tab === 'agents' ? 'page' : undefined}
          onClick={() => setTab('agents')}
        >
          AI 会话
        </button>
        <button className={`kb-tab ${tab === 'settings' ? 'active' : ''}`} onClick={() => setTab('settings')}>
          设置
          {status && !status.index.modelReady && (
            <span className="kb-tab-badge">
              {(status.embeddingBackend ?? (status.embeddingMode === 'remote' ? 'cloud' : 'onnx')) === 'onnx'
                ? '未下模型'
                : '未就绪'}
            </span>
          )}
        </button>
      </nav>

      {/* Keep SearchTab and ChatTab mounted to preserve search state & in-flight streams across tab switches; key on rootDir to reset on KB switch */}
      <div className={tab === 'search' ? '' : 'hidden'}>
        <SearchTab
          key={kbRootKey}
          status={status}
          taxonomy={taxonomy}
          agentSourcesAvailable={Boolean(api?.agents)}
          onSearch={handleSearch}
          onOpenEntry={handleOpenEntry}
          onGoSettings={() => setTab('settings')}
          onViewEvolution={handleViewEvolution}
          onJumpToChat={handleJumpToChat}
          onSummarizeSearch={handleSummarizeSearch}
          onCancelAsk={handleCancelAsk}
          onPromoteSummaryToChat={handlePromoteSummaryToChat}
          onOpenSourceFile={handleOpenSourceFile}
          onRevealSourceFile={handleRevealSourceFile}
          onSyncSourceEntry={handleSyncSourceEntry}
          onMarkSuperseded={handleMarkSuperseded}
          onRenameCategory={handleRenameCategory}
          onRenameTag={handleRenameTag}
          subscribeRagEvent={subscribeRagEvent}
        />
      </div>

      <div className={tab === 'chat' ? '' : 'hidden'}>
        <ChatTab
          key={kbRootKey}
          status={status}
          active={tab === 'chat'}
          targetSession={targetChatSession}
          onListChats={handleListChats}
          onGetChat={handleGetChat}
          onRenameChat={handleRenameChat}
          onDeleteChat={handleDeleteChat}
          onAsk={handleAsk}
          onCancelAsk={handleCancelAsk}
          onOpenEntry={handleOpenEntry}
          onMarkSuperseded={handleMarkSuperseded}
          onViewEvolution={handleViewEvolution}
          onGoSettings={() => setTab('settings')}
          subscribeRagEvent={subscribeRagEvent}
        />
      </div>

      <div className={tab === 'timeline' ? '' : 'hidden'}>
        <TimelineTab
          key={kbRootKey}
          status={status}
          entryTypes={status?.config.entryTypes}
          active={tab === 'timeline'}
          indexRevision={indexRevision}
          evolutionTarget={evolutionTarget}
          onGetTimeline={handleGetTimeline}
          onGetTopicEvolution={handleGetTopicEvolution}
          onOpenEntry={handleOpenEntry}
        />
      </div>

      {tab === 'records' && (
        <RecordsTab
          key={kbRootKey}
          entryTypes={status?.config.entryTypes}
          pendingEntries={pendingEntries}
          jobs={jobs}
          recordSource={recordSource}
          onRecordSourceChange={source => {
            recordSourceRef.current = source
            setRecordSource(source)
            setJobs([])
          }}
          sourceStatuses={sourceStatuses}
          busy={busy}
          onRefresh={refreshRecords}
          onRefreshSources={refreshSources}
          onSyncSourceEntry={handleSyncSourceEntry}
          onSyncSourcesBatch={handleSyncSourcesBatch}
          onPreviewSourceRemap={handlePreviewSourceRemap}
          onApplySourceRemap={handleApplySourceRemap}
          onOpenSourceFile={handleOpenSourceFile}
          onRevealSourceFile={handleRevealSourceFile}
          onCaptureClipboard={handleCaptureClipboard}
          onCaptureScreenshot={handleCaptureScreenshot}
          onSelectDirectoryForIngest={handleSelectDirectoryForIngest}
          onReprocessEntry={handleReprocessEntry}
          onUndoJob={handleUndoJob}
          onOpenEntry={handleOpenEntry}
        />
      )}

      <div className={tab === 'connectors' ? '' : 'hidden'}>
        <ConnectorsTab key={kbRootKey} status={status} active={tab === 'connectors'} />
      </div>

      <div className={tab === 'agents' ? '' : 'hidden'}>
        <AgentSessionsTab key={kbRootKey} api={api?.agents} active={tab === 'agents'}
          onPublished={() => { void refreshAll() }} />
      </div>

      <div className={tab === 'settings' ? '' : 'hidden'}>
        <SettingsTab
          status={status}
          busy={busy}
          downloadingPending={downloadingPending}
          onSelectDirectory={handleSelectDirectory}
          onOpenExistingDirectory={handleOpenExistingDirectory}
          onUpdateConfig={handleUpdateConfig}
          onDownloadModel={handleDownloadModel}
          onCancelModelDownload={handleCancelModelDownload}
          onImportModel={handleImportModel}
          onPauseIndex={handlePauseIndex}
          onResumeIndex={handleResumeIndex}
          onRebuildIndex={handleRebuildIndex}
        />
      </div>
      <DirectoryIngestModal
        open={dirModalOpen}
        loading={dirScanLoading}
        scan={dirScan}
        error={dirScanError}
        spaces={status?.config.spaces ?? []}
        defaultFileIngestMode={status?.config.fileIngestMode ?? 'link'}
        progress={dirIngestProgress}
        result={dirIngestResult}
        onConfirm={handleConfirmDirectoryIngest}
        onOpenEntry={handleOpenEntry}
        onClose={handleCloseDirectoryModal}
      />
    </div>
  )
}
