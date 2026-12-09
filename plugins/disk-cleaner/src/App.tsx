import React, { useCallback, useEffect, useRef, useState } from 'react'
import {
  getSDK,
  type DiskCleanElevatedActionId,
  type DiskCleanExecutionResult,
  type DiskCleanHistoryEntry,
  type DiskCleanRuleHit,
  type DiskCleanSystemSettingTarget,
  type DiskDriveInfo,
  type DiskDriveOverview,
  type DiskMigrationCandidate,
  type DiskMigrationRecord,
  type DiskScanProgressEvent,
  type DiskScanResult,
  type DiskTaskProgressEvent,
} from '@doujiao/plugin-sdk'
import { OverviewTab } from './components/OverviewTab'
import { CacheCleanTab } from './components/CacheCleanTab'
import { LargeFilesTab } from './components/LargeFilesTab'
import { MigrationTab } from './components/MigrationTab'
import { HistoryTab } from './components/HistoryTab'
import { formatBytes } from './utils/format'

type TabId = 'overview' | 'cache' | 'large' | 'migrate' | 'history'

const FIRST_RUN_KEY = 'doujiao.disk-cleaner.first-run-dismissed.v1'

export default function App() {
  const [tab, setTab] = useState<TabId>('overview')
  const [overview, setOverview] = useState<DiskDriveOverview | null>(null)
  const [scanResult, setScanResult] = useState<DiskScanResult | null>(null)
  const [interimRules, setInterimRules] = useState<DiskCleanRuleHit[]>([])
  const [scanProgress, setScanProgress] = useState<DiskScanProgressEvent | null>(null)
  const [taskProgress, setTaskProgress] = useState<DiskTaskProgressEvent | null>(null)

  const [migrationCandidates, setMigrationCandidates] = useState<DiskMigrationCandidate[]>([])
  const [eligibleDrives, setEligibleDrives] = useState<DiskDriveInfo[]>([])
  const [loadingMigrations, setLoadingMigrations] = useState(false)

  const [history, setHistory] = useState<DiskCleanHistoryEntry[]>([])
  const [migrations, setMigrations] = useState<DiskMigrationRecord[]>([])
  const [recoveryNotices, setRecoveryNotices] = useState<string[]>([])

  const [busy, setBusy] = useState(false)
  const [lastCleanResult, setLastCleanResult] = useState<DiskCleanExecutionResult | null>(null)
  const [backupCleanNotice, setBackupCleanNotice] = useState<{ actualFreedBytes: number } | null>(null)
  const taskDoneTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [showFirstRun, setShowFirstRun] = useState(() => {
    try {
      return localStorage.getItem(FIRST_RUN_KEY) !== '1'
    } catch {
      return true
    }
  })

  const api = (() => {
    try {
      return getSDK().diskCleaner ?? null
    } catch {
      return null
    }
  })()

  const refreshOverview = useCallback(async () => {
    if (!api) return
    try {
      const ov = await api.getDriveOverview()
      setOverview(ov)
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    }
  }, [api])

  const refreshHistory = useCallback(async () => {
    if (!api) return
    try {
      const res = await api.getHistory()
      setHistory(res.history)
      setMigrations(res.migrations)
      setRecoveryNotices(res.recoveryNotices)
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    }
  }, [api])

  const refreshMigrations = useCallback(async () => {
    if (!api) return
    setLoadingMigrations(true)
    try {
      const res = await api.listMigrationCandidates()
      setMigrationCandidates(res.candidates)
      setEligibleDrives(res.eligibleDrives)
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setLoadingMigrations(false)
    }
  }, [api])

  useEffect(() => {
    if (!api) return
    void refreshOverview()
    void refreshHistory()
    void refreshMigrations()

    const unsubScan = api.onScanProgress((ev) => {
      setScanProgress(ev)
      if (ev.rulesResult) {
        setInterimRules(ev.rulesResult)
      }
      if (ev.phase === 'done' && ev.result) {
        setScanResult(ev.result)
        setInterimRules(ev.result.rules)
        void refreshOverview()
      } else if (ev.phase === 'error') {
        setErrorMsg(ev.error || '扫描过程中出现异常')
      }
    })

    const unsubTask = api.onTaskProgress((ev) => {
      setTaskProgress(ev)
      if (taskDoneTimerRef.current) {
        clearTimeout(taskDoneTimerRef.current)
        taskDoneTimerRef.current = null
      }
      if (ev.done) {
        taskDoneTimerRef.current = setTimeout(() => {
          taskDoneTimerRef.current = null
          setTaskProgress(null)
        }, 2000)
      }
    })

    return () => {
      unsubScan()
      unsubTask()
      if (taskDoneTimerRef.current) {
        clearTimeout(taskDoneTimerRef.current)
        taskDoneTimerRef.current = null
      }
    }
  }, [api, refreshOverview, refreshHistory, refreshMigrations])

  const scanning = scanProgress?.phase === 'rules' || scanProgress?.phase === 'full'
  const rulesToShow = scanResult?.rules ?? interimRules

  const handleStartScan = async () => {
    if (!api) return
    setErrorMsg(null)
    setLastCleanResult(null)
    setBackupCleanNotice(null)
    // 清空上一次扫描结果与中间态，避免重扫期间展示过期数据并被误操作
    setScanResult(null)
    setInterimRules([])
    try {
      await api.startScan({ minFileBytes: 100 * 1024 * 1024 })
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    }
  }

  const handleCancelScan = async () => {
    if (!api) return
    await api.cancelScan().catch(() => {})
  }

  const applyCleanResultToState = useCallback((res: DiskCleanExecutionResult) => {
    const delIndices = new Set(res.deletedLargeFileIndices ?? [])
    const updMap = new Map((res.updatedRules ?? []).map((u) => [u.id, u]))

    if (updMap.size > 0) {
      setInterimRules((prev) =>
        prev.map((r) => {
          const u = updMap.get(r.id)
          return u ? { ...r, sizeBytes: u.sizeBytes, fileCount: u.fileCount, defaultChecked: r.defaultChecked && u.sizeBytes > 0 } : r
        }),
      )
    }

    if (delIndices.size > 0 || updMap.size > 0) {
      setScanResult((prev) => {
        if (!prev) return prev
        const nextRules =
          updMap.size > 0
            ? prev.rules.map((r) => {
                const u = updMap.get(r.id)
                return u
                  ? { ...r, sizeBytes: u.sizeBytes, fileCount: u.fileCount, defaultChecked: r.defaultChecked && u.sizeBytes > 0 }
                  : r
              })
            : prev.rules
        const nextLargeFiles =
          delIndices.size > 0 ? prev.largeFiles.filter((f) => !delIndices.has(f.index)) : prev.largeFiles
        const safeCleanBytes = nextRules
          .filter((r) => r.risk === 'safe' && r.cleanKind !== 'guide')
          .reduce((a, b) => a + b.sizeBytes, 0)
        const cautionBytes = nextRules
          .filter((r) => r.risk === 'caution' && r.cleanKind !== 'guide')
          .reduce((a, b) => a + b.sizeBytes, 0)
        return {
          ...prev,
          rules: nextRules,
          largeFiles: nextLargeFiles,
          summary: {
            ...prev.summary,
            safeCleanBytes,
            cautionBytes,
          },
        }
      })
    }
  }, [])

  const handleCleanNormal = async (ruleIds: string[]) => {
    if (!api) return
    setBusy(true)
    setErrorMsg(null)
    try {
      const res = await api.cleanItems({ ruleIds, scanId: scanResult?.scanId })
      if (!res.canceled) {
        setLastCleanResult(res)
        applyCleanResultToState(res)
        await Promise.all([refreshOverview(), refreshHistory()])
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleEmptyRecycleBin = async (drives: string[]) => {
    if (!api) return
    setBusy(true)
    setErrorMsg(null)
    try {
      const res = await api.cleanItems({ ruleIds: ['system.recycle-bin'], recycleBinDrives: drives })
      if (!res.canceled) {
        setLastCleanResult(res)
        applyCleanResultToState(res)
        await Promise.all([refreshOverview(), refreshHistory()])
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleCleanElevated = async (actionIds: DiskCleanElevatedActionId[]) => {
    if (!api) return
    setBusy(true)
    setErrorMsg(null)
    try {
      const res = await api.cleanElevated({ actionIds })
      if (!res.canceled) {
        setLastCleanResult(res)
        applyCleanResultToState(res)
        await Promise.all([refreshOverview(), refreshHistory()])
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleDeleteLargeFiles = async (indices: number[], mode: 'trash' | 'permanent') => {
    if (!api || !scanResult) return
    setBusy(true)
    setErrorMsg(null)
    try {
      const res = await api.cleanItems({ scanId: scanResult.scanId, indices, mode })
      if (!res.canceled) {
        setLastCleanResult(res)
        applyCleanResultToState(res)
        await Promise.all([refreshOverview(), refreshHistory()])
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleRunMigration = async (candidateId: string, targetDrive: string) => {
    if (!api) return
    setBusy(true)
    setErrorMsg(null)
    try {
      const res = await api.runMigration({ candidateId, targetDrive })
      if (res.error) setErrorMsg(res.error)
      else if (!res.canceled) {
        await Promise.all([refreshOverview(), refreshMigrations(), refreshHistory()])
        setTab('history')
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleRollback = async (migrationId: string) => {
    if (!api) return
    setBusy(true)
    setErrorMsg(null)
    try {
      const res = await api.rollbackMigration({ migrationId })
      if (res.error) setErrorMsg(res.error)
      else if (!res.canceled) {
        await Promise.all([refreshOverview(), refreshMigrations(), refreshHistory()])
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleCleanupBackup = async (migrationId: string) => {
    if (!api) return
    setBusy(true)
    setErrorMsg(null)
    try {
      const res = await api.cleanupMigrationBackup({ migrationId })
      if (res.error) setErrorMsg(res.error)
      else if (!res.canceled) {
        // 删除备份是独立成功提示，不伪造 DiskCleanExecutionResult 冒充宿主清理结果
        setBackupCleanNotice({ actualFreedBytes: res.actualFreedBytes ?? 0 })
        await Promise.all([refreshOverview(), refreshHistory()])
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const handleOpenSetting = async (target: DiskCleanSystemSettingTarget) => {
    if (!api) return
    await api.openSystemSetting({ target }).catch((err) => {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    })
  }

  if (!api) {
    return (
      <div className="dc-shell">
        <div className="dc-banner dc-banner-error">
          未检测到宿主 diskCleaner 能力，请确认在豆角工具箱（v1.4+）中以官方插件运行。
        </div>
      </div>
    )
  }

  const pendingBackupCount = migrations.filter((m) => m.status === 'pending-cleanup').length

  return (
    <div className="dc-shell">
      <header className="dc-header">
        <div className="dc-brand">
          <div className="dc-logo">🧹</div>
          <div>
            <h1 className="dc-title">C 盘清理</h1>
            <p className="dc-subtitle">
              纯离线规则引擎 · 普通权限为主按需 UAC · 支持目录联接迁移与一键回滚
            </p>
          </div>
        </div>

        <div className="dc-header-actions">
          {scanning ? (
            <button className="dc-btn dc-btn-danger" onClick={handleCancelScan}>
              取消扫描
            </button>
          ) : (
            <button className="dc-btn dc-btn-primary" disabled={busy} onClick={handleStartScan}>
              {scanResult ? '重新扫描' : '一键扫描 C 盘'}
            </button>
          )}
        </div>
      </header>

      {/* 启动恢复提醒 */}
      {recoveryNotices.length > 0 && tab !== 'history' && (
        <div className="dc-banner dc-banner-warn">
          <div>
            <strong>上次未完成迁移已自动恢复：</strong> {recoveryNotices[0]}
          </div>
          <button className="dc-btn dc-btn-sm" onClick={() => setTab('history')}>
            查看详情
          </button>
        </div>
      )}

      {/* 扫描进度条 */}
      {scanning && scanProgress && (
        <div className="dc-banner dc-banner-info">
          <div style={{ minWidth: 0, flex: 1 }}>
            <strong>
              {scanProgress.phase === 'rules'
                ? '阶段 1/2：正在扫描已知缓存规则…'
                : '阶段 2/2：后台线程正在全盘分析大文件与目录占用…'}
            </strong>
            <div className="dc-row-path" style={{ marginTop: 4 }}>
              {scanProgress.currentPath || '准备中…'}
            </div>
            <div style={{ fontSize: 11, color: 'var(--dc-text-muted)', marginTop: 3 }}>
              已扫描 {scanProgress.scannedFiles.toLocaleString()} 文件（{formatBytes(scanProgress.scannedBytes)}），跳过无权目录 {scanProgress.inaccessibleDirs} 个
            </div>
          </div>
        </div>
      )}

      {/* 写操作进度条 */}
      {taskProgress && !taskProgress.done && (
        <div className="dc-banner dc-banner-info">
          <div style={{ flex: 1 }}>
            <strong>{taskProgress.message}</strong>
            {typeof taskProgress.percent === 'number' && (
              <div className="dc-bar-track" style={{ marginTop: 8 }}>
                <div className="dc-bar-fill" style={{ width: `${taskProgress.percent}%`, background: '#10b981' }} />
              </div>
            )}
          </div>
        </div>
      )}

      {/* 清理结果横幅（实测腾出空间） */}
      {lastCleanResult && (
        <div className="dc-banner dc-banner-success">
          <div>
            <strong>
              操作完成：实际腾出 C 盘空间 {formatBytes(lastCleanResult.actualFreedBytes)}
            </strong>
            <span style={{ marginLeft: 10, color: 'var(--dc-text-muted)' }}>
              （处理 {lastCleanResult.deletedFiles} 项
              {lastCleanResult.skipped.length > 0 ? `，跳过 ${lastCleanResult.skipped.length} 项` : ''}）
            </span>
            {lastCleanResult.discrepancyNote && (
              <div style={{ marginTop: 4, color: 'var(--dc-amber)' }}>{lastCleanResult.discrepancyNote}</div>
            )}
            {lastCleanResult.errors.length > 0 && (
              <div style={{ marginTop: 4, color: 'var(--dc-red)' }}>
                部分错误：{lastCleanResult.errors.slice(0, 3).join('；')}
              </div>
            )}
          </div>
          <button className="dc-btn dc-btn-sm" onClick={() => setLastCleanResult(null)}>关闭</button>
        </div>
      )}

      {/* 删除迁移备份成功提示（独立于清理结果横幅） */}
      {backupCleanNotice && (
        <div className="dc-banner dc-banner-success">
          <div>
            <strong>C 盘迁移备份已删除，实际腾出 C 盘空间 {formatBytes(backupCleanNotice.actualFreedBytes)}</strong>
          </div>
          <button className="dc-btn dc-btn-sm" onClick={() => setBackupCleanNotice(null)}>关闭</button>
        </div>
      )}

      {/* 错误提示 */}
      {errorMsg && (
        <div className="dc-banner dc-banner-error">
          <div>{errorMsg}</div>
          <button className="dc-btn dc-btn-sm" onClick={() => setErrorMsg(null)}>关闭</button>
        </div>
      )}

      {/* 5 个标签页导航 */}
      <nav className="dc-tabs">
        <button className={`dc-tab ${tab === 'overview' ? 'active' : ''}`} onClick={() => setTab('overview')}>
          概览
        </button>
        <button className={`dc-tab ${tab === 'cache' ? 'active' : ''}`} onClick={() => setTab('cache')}>
          垃圾清理
          {rulesToShow.length > 0 && <span className="dc-tab-badge">{rulesToShow.length}</span>}
        </button>
        <button className={`dc-tab ${tab === 'large' ? 'active' : ''}`} onClick={() => setTab('large')}>
          大文件
          {scanResult && <span className="dc-tab-badge">{scanResult.largeFiles.length}</span>}
        </button>
        <button className={`dc-tab ${tab === 'migrate' ? 'active' : ''}`} onClick={() => setTab('migrate')}>
          迁移建议
          {migrationCandidates.length > 0 && <span className="dc-tab-badge">{migrationCandidates.length}</span>}
        </button>
        <button className={`dc-tab ${tab === 'history' ? 'active' : ''}`} onClick={() => setTab('history')}>
          历史与回滚
          {pendingBackupCount > 0 && <span className="dc-tab-badge">{pendingBackupCount} 待删备份</span>}
        </button>
      </nav>

      {tab === 'overview' && (
        <OverviewTab
          overview={overview}
          scanResult={scanResult}
          scanning={scanning}
          showFirstRunGuide={showFirstRun}
          onDismissFirstRun={() => {
            setShowFirstRun(false)
            try {
              localStorage.setItem(FIRST_RUN_KEY, '1')
            } catch {}
          }}
          onStartScan={handleStartScan}
          onGoTab={(t) => setTab(t)}
          onEmptyRecycleBin={handleEmptyRecycleBin}
        />
      )}

      {tab === 'cache' && (
        <CacheCleanTab
          rules={rulesToShow}
          busy={busy}
          onCleanNormal={handleCleanNormal}
          onCleanElevated={handleCleanElevated}
          onOpenRulePath={(ruleId) => void api.openInExplorer({ ruleId })}
          onOpenSetting={handleOpenSetting}
          onGoMigrate={() => setTab('migrate')}
        />
      )}

      {tab === 'large' && (
        <LargeFilesTab
          scanId={scanResult?.scanId ?? null}
          largeFiles={scanResult?.largeFiles ?? []}
          dirTree={scanResult?.dirTree ?? []}
          scanningFull={scanProgress?.phase === 'full'}
          busy={busy}
          onDeleteFiles={handleDeleteLargeFiles}
          onOpenFile={(index) => {
            if (scanResult) void api.openInExplorer({ scanId: scanResult.scanId, index })
          }}
          onOpenSetting={handleOpenSetting}
          onGoMigrate={() => setTab('migrate')}
        />
      )}

      {tab === 'migrate' && (
        <MigrationTab
          candidates={migrationCandidates}
          eligibleDrives={eligibleDrives}
          loading={loadingMigrations}
          busy={busy}
          taskProgress={taskProgress}
          onRefresh={refreshMigrations}
          onRunMigration={handleRunMigration}
          onOpenCandidate={(candidateId) => void api.openInExplorer({ candidateId })}
        />
      )}

      {tab === 'history' && (
        <HistoryTab
          history={history}
          migrations={migrations}
          recoveryNotices={recoveryNotices}
          busy={busy}
          onRefresh={refreshHistory}
          onRollback={handleRollback}
          onCleanupBackup={handleCleanupBackup}
          onOpenMigration={(migrationId) => void api.openInExplorer({ migrationId })}
        />
      )}
    </div>
  )
}
