import React, { useCallback, useEffect, useState } from 'react'
import {
  getSDK,
  type KbConfigPatch,
  type KbJobRecord,
  type KbPendingEntry,
  type KbSearchFilters,
  type KbStatusResponse
} from '@doujiao/plugin-sdk'
import { SearchTab } from './components/SearchTab'
import { RecordsTab } from './components/RecordsTab'
import { SettingsTab } from './components/SettingsTab'

type TabId = 'search' | 'records' | 'settings'

export default function App() {
  const [tab, setTab] = useState<TabId>('search')
  const [status, setStatus] = useState<KbStatusResponse | null>(null)
  const [pendingEntries, setPendingEntries] = useState<KbPendingEntry[]>([])
  const [jobs, setJobs] = useState<KbJobRecord[]>([])
  const [busy, setBusy] = useState(false)
  const [downloadingPending, setDownloadingPending] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null)

  const sdk = (() => {
    try {
      return getSDK()
    } catch {
      return null
    }
  })()
  const api = sdk?.kb ?? null

  const refreshStatus = useCallback(async () => {
    if (!api) return
    const nextStatus = await api.getStatus()
    setStatus(nextStatus)
  }, [api])

  const refreshRecords = useCallback(async () => {
    if (!api) return
    const [nextPending, nextJobs] = await Promise.all([api.listPendingEntries(), api.listJobs(100)])
    setPendingEntries(nextPending)
    setJobs(nextJobs)
  }, [api])

  const refreshAll = useCallback(async () => {
    if (!api) return
    try {
      await Promise.all([refreshStatus(), refreshRecords()])
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    }
  }, [api, refreshStatus, refreshRecords])

  useEffect(() => {
    if (!api) return
    void refreshAll()

    const unsubProgress = api.onProgress((ev) => {
      if (ev.type === 'index') {
        setStatus((prev) => (prev ? { ...prev, index: ev.status } : prev))
      } else if (ev.type === 'model') {
        setStatus((prev) => (prev ? { ...prev, model: ev.status } : prev))
        if (ev.status.state === 'downloading') {
          setDownloadingPending(false)
        }
        if (ev.status.state === 'ready') {
          void refreshStatus().catch(() => {})
        }
      }
    })

    const unsubShown = sdk?.lifecycle.onShown?.(() => {
      void refreshAll()
    })

    return () => {
      unsubProgress()
      unsubShown?.()
    }
  }, [api, sdk, refreshAll, refreshStatus])

  const runAction = async (fn: () => Promise<void>) => {
    setBusy(true)
    setErrorMsg(null)
    try {
      await fn()
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  if (!api) {
    return (
      <div className="kb-shell">
        <div className="kb-banner kb-banner-error">
          未检测到宿主 knowledge.base 能力，请确认在豆角工具箱（v1.4+）中以官方插件运行。
        </div>
      </div>
    )
  }

  const handleSearch = async (query: string, filters?: KbSearchFilters) => {
    return api.search({ query, filters, limit: 20 })
  }

  const handleOpenEntry = async (relativePath: string, heading?: string) => {
    setErrorMsg(null)
    try {
      await api.openEntry(relativePath, heading)
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    }
  }

  const handleCaptureClipboard = () =>
    runAction(async () => {
      const created = await api.captureClipboard()
      if (created.length === 0) {
        setNoticeMsg('当前剪贴板为空或无支持收录的内容')
      } else {
        setNoticeMsg(`已触发剪贴板收录（${created.length} 项）`)
      }
      await refreshRecords()
    })

  const handleCaptureScreenshot = () =>
    runAction(async () => {
      const created = await api.captureScreenshot()
      if (!created) {
        setNoticeMsg('已取消截图收录')
      } else {
        setNoticeMsg('已触发截图收录')
      }
      await refreshRecords()
    })

  const handleReprocessEntry = async (relativePath: string) => {
    setErrorMsg(null)
    try {
      const res = await api.reprocessEntry(relativePath)
      setNoticeMsg(
        res.updated
          ? `已完成 AI 归类：${res.classification.title} → ${res.relativePath}`
          : `处理完成（AI 状态：${res.classification.ai.status}）`
      )
      await Promise.all([refreshRecords(), refreshStatus()])
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    }
  }

  const handleUndoJob = async (jobId: string) => {
    setErrorMsg(null)
    try {
      await api.undoJob(jobId)
      setNoticeMsg('已撤销该收录记录并将文件移入回收站')
      await Promise.all([refreshRecords(), refreshStatus()])
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    }
  }

  const handleSelectDirectory = () =>
    runAction(async () => {
      const res = await api.selectDirectory()
      if (!res.canceled) {
        if (res.status) setStatus(res.status)
        else await refreshStatus()
        await refreshRecords()
        setNoticeMsg(`已切换知识库目录至 ${res.rootDir}`)
      }
    })

  const handleOpenExistingDirectory = () =>
    runAction(async () => {
      const res = await api.openExistingDirectory()
      if (!res.canceled) {
        if (res.status) setStatus(res.status)
        else await refreshStatus()
        await refreshRecords()
        setNoticeMsg(`已打开知识库目录 ${res.rootDir}`)
      }
    })

  const handleUpdateConfig = (patch: KbConfigPatch) =>
    runAction(async () => {
      const next = await api.updateConfig(patch)
      setStatus(next)
      setNoticeMsg('知识库配置已保存')
    })

  const handleDownloadModel = async () => {
    setErrorMsg(null)
    setDownloadingPending(true)
    setNoticeMsg('已开始下载 bge-base-zh-v1.5 本地向量模型…')
    try {
      const nextModel = await api.downloadModel()
      setStatus((prev) => (prev ? { ...prev, model: nextModel } : prev))
      await refreshStatus()
      if (nextModel.state === 'ready') {
        setNoticeMsg('本地向量模型 bge-base-zh-v1.5 已就绪，正在后台补全向量索引')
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

  const handleImportModel = (mode: 'zip' | 'directory') =>
    runAction(async () => {
      const res = await api.importModel({ mode })
      if (!res.canceled) {
        await refreshStatus()
        setNoticeMsg('离线向量模型导入成功')
      }
    })

  const handlePauseIndex = () =>
    runAction(async () => {
      await api.pauseIndex()
      await refreshStatus()
    })

  const handleResumeIndex = () =>
    runAction(async () => {
      await api.resumeIndex()
      await refreshStatus()
    })

  const handleRebuildIndex = () =>
    runAction(async () => {
      await api.rebuildIndex()
      await refreshStatus()
      setNoticeMsg('已触发全量重建索引')
    })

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

        <div className="flex items-center gap-2">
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
        <button className={`kb-tab ${tab === 'records' ? 'active' : ''}`} onClick={() => setTab('records')}>
          收录记录
          {pendingEntries.length > 0 && <span className="kb-tab-badge">{pendingEntries.length} 待归类</span>}
        </button>
        <button className={`kb-tab ${tab === 'settings' ? 'active' : ''}`} onClick={() => setTab('settings')}>
          设置
          {status && !status.index.modelReady && (
            <span className="kb-tab-badge">
              {status.embeddingMode === 'remote' ? '未就绪' : '未下模型'}
            </span>
          )}
        </button>
      </nav>

      {tab === 'search' && (
        <SearchTab
          status={status}
          onSearch={handleSearch}
          onOpenEntry={handleOpenEntry}
          onGoSettings={() => setTab('settings')}
        />
      )}

      {tab === 'records' && (
        <RecordsTab
          pendingEntries={pendingEntries}
          jobs={jobs}
          busy={busy}
          onRefresh={refreshRecords}
          onCaptureClipboard={handleCaptureClipboard}
          onCaptureScreenshot={handleCaptureScreenshot}
          onReprocessEntry={handleReprocessEntry}
          onUndoJob={handleUndoJob}
          onOpenEntry={handleOpenEntry}
        />
      )}

      {tab === 'settings' && (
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
      )}
    </div>
  )
}
