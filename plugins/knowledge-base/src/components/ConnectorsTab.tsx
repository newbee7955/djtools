import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  getSDK,
  type KbConnectorInput,
  type KbConnectorPlanAction,
  type KbConnectorPlanItem,
  type KbConnectorProgressEvent,
  type KbConnectorProvider,
  type KbConnectorSyncState,
  type KbConnectorView,
  type KbStatusResponse
} from '@doujiao/plugin-sdk'
import { formatDateTime } from '../utils/format'

interface ConnectorsTabProps {
  status: KbStatusResponse | null
  active: boolean
}

const CONNECTOR_STATUS_META: Record<string, { label: string; badgeClass: string }> = {
  ok: { label: '正常', badgeClass: 'kb-badge-ok' },
  syncing: { label: '同步中', badgeClass: 'kb-badge-info' },
  'auth-failed': { label: '认证失败', badgeClass: 'kb-badge-danger' },
  unreachable: { label: '内网不可达', badgeClass: 'kb-badge-warn' },
  paused: { label: '已暂停', badgeClass: 'kb-badge-muted' },
  error: { label: '同步异常', badgeClass: 'kb-badge-danger' }
}

interface DraftState {
  editingId?: string
  provider: KbConnectorProvider
  label: string
  baseUrl: string
  authMode: 'pat' | 'basic'
  username: string
  secret: string
  hasSecret: boolean
  remoteItems: Array<{ key: string; name: string }>
  selectedScopes: string[]
  pageIdsText: string
  extraFilter: string
  space: string
  category: string
  entryType: string
  privacy: 'normal' | 'private'
  mirrorPageTree: boolean
  includeComments: boolean
  enabled: boolean
  intervalMinutes: number
  reprocessAiOnSync: boolean
  maxItems: number
}

interface PreviewState {
  connectorId: string
  items: Array<{ externalId: string; title: string; updatedAt?: string; version?: string; existingPath?: string }>
  truncated: boolean
  selected: Set<string>
}

interface PlanState {
  connectorId: string
  connectorLabel: string
  items: KbConnectorPlanItem[]
  truncated: boolean
  selected: Set<string>
}

const PLAN_ACTION_META: Record<KbConnectorPlanAction, { label: string; badgeClass: string }> = {
  create: { label: '新增', badgeClass: 'kb-badge-ok' },
  update: { label: '待更新', badgeClass: 'kb-badge-warn' },
  unchanged: { label: '无变化', badgeClass: 'kb-badge-muted' },
  missing: { label: '源已删除', badgeClass: 'kb-badge-danger' }
}
const PLAN_ACTION_ORDER: KbConnectorPlanAction[] = ['create', 'update', 'unchanged', 'missing']

function defaultDraft(provider: KbConnectorProvider, defaultSpace: string): DraftState {
  return {
    provider,
    label: provider === 'confluence' ? 'Confluence' : 'Jira',
    baseUrl: '',
    authMode: 'pat',
    username: '',
    secret: '',
    hasSecret: false,
    remoteItems: [],
    selectedScopes: [],
    pageIdsText: '',
    extraFilter: '',
    space: defaultSpace,
    category: '',
    entryType: 'reference',
    privacy: 'private',
    mirrorPageTree: false,
    includeComments: true,
    enabled: false,
    intervalMinutes: 60,
    reprocessAiOnSync: false,
    maxItems: 5000
  }
}

export function ConnectorsTab({ status, active }: ConnectorsTabProps) {
  const [connectors, setConnectors] = useState<KbConnectorView[]>([])
  const [stateMap, setStateMap] = useState<Map<string, KbConnectorSyncState>>(new Map())
  const [loading, setLoading] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null)
  const [progressById, setProgressById] = useState<Record<string, KbConnectorProgressEvent>>({})
  const [draft, setDraft] = useState<DraftState | null>(null)
  const [draftBusy, setDraftBusy] = useState(false)
  const [testResult, setTestResult] = useState<string | null>(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [urlConnectorId, setUrlConnectorId] = useState('')
  const [urlText, setUrlText] = useState('')
  const [urlBusy, setUrlBusy] = useState(false)
  const [preview, setPreview] = useState<PreviewState | null>(null)
  const [previewBusy, setPreviewBusy] = useState(false)
  const [plan, setPlan] = useState<PlanState | null>(null)
  const [planBusy, setPlanBusy] = useState(false)

  const kbSpaces = useMemo(
    () => (status?.config.spaces ?? []).filter((s) => s.name !== '收件箱').map((s) => s.name),
    [status]
  )
  const entryTypes = useMemo(
    () => status?.config.entryTypes ?? [{ id: 'reference', label: '参考资料', fields: [] }],
    [status]
  )

  const refreshStatuses = useCallback(async () => {
    const kb = getSDK().kb
    if (!kb?.connectors) return
    try {
      const states = await kb.connectors.status()
      setStateMap(new Map(states.map((s) => [s.connectorId, s])))
    } catch {
      // keep previous states
    }
  }, [])

  const refresh = useCallback(async () => {
    const kb = getSDK().kb
    if (!kb?.connectors) return
    setLoading(true)
    try {
      const [list, states] = await Promise.all([kb.connectors.list(), kb.connectors.status()])
      setConnectors(list)
      setStateMap(new Map(states.map((s) => [s.connectorId, s])))
      setUrlConnectorId((prev) => prev || list[0]?.id || '')
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  useEffect(() => {
    if (active) void refresh()
  }, [active, refresh])

  useEffect(() => {
    const kb = getSDK().kb
    if (!kb?.connectors) return
    const unsubscribe = kb.connectors.onProgress((event) => {
      setProgressById((prev) => ({ ...prev, [event.connectorId]: event }))
      if (event.phase === 'done' || event.phase === 'error') {
        void refreshStatuses()
      }
    })
    return unsubscribe
  }, [refreshStatuses])

  const buildInput = useCallback(
    (d: DraftState): KbConnectorInput => ({
      ...(d.editingId ? { id: d.editingId } : {}),
      provider: d.provider,
      label: d.label.trim(),
      baseUrl: d.baseUrl.trim(),
      auth: {
        mode: d.authMode,
        ...(d.authMode === 'basic' ? { username: d.username.trim() } : {}),
        ...(d.secret.trim() ? { secret: d.secret.trim() } : {})
      },
      scope:
        d.provider === 'confluence'
          ? {
              spaceKeys: d.selectedScopes,
              pageIds: d.pageIdsText
                .split(',')
                .map((s) => s.trim())
                .filter((s) => /^\d+$/.test(s)),
              ...(d.extraFilter.trim() ? { extraCql: d.extraFilter.trim() } : {})
            }
          : {
              projectKeys: d.selectedScopes,
              ...(d.extraFilter.trim() ? { extraJql: d.extraFilter.trim() } : {})
            },
      target: {
        space: d.space,
        ...(d.category.trim() ? { category: d.category.trim() } : {}),
        entryType: d.entryType,
        privacy: d.privacy,
        mirrorPageTree: d.provider === 'confluence' ? d.mirrorPageTree : undefined
      },
      sync: {
        enabled: d.enabled,
        intervalMinutes: d.intervalMinutes,
        includeComments: d.includeComments,
        reprocessAiOnSync: d.reprocessAiOnSync,
        directConnection: false,
        allowSelfSignedCert: false,
        maxItems: d.maxItems,
        requestIntervalMs: 150
      }
    }),
    []
  )

  const openCreate = (provider: KbConnectorProvider) => {
    setTestResult(null)
    setDraft(defaultDraft(provider, kbSpaces[0] ?? '工作'))
  }

  const openEdit = (view: KbConnectorView) => {
    setTestResult(null)
    setDraft({
      editingId: view.id,
      provider: view.provider,
      label: view.label,
      baseUrl: view.baseUrl,
      authMode: view.auth.mode,
      username: view.auth.username ?? '',
      secret: '',
      hasSecret: view.auth.hasSecret,
      remoteItems: [],
      selectedScopes: [...(view.scope.spaceKeys ?? view.scope.projectKeys ?? [])],
      pageIdsText: (view.scope.pageIds ?? []).join(', '),
      extraFilter: view.scope.extraCql ?? view.scope.extraJql ?? '',
      space: view.target.space,
      category: view.target.category ?? '',
      entryType: view.target.entryType,
      privacy: view.target.privacy,
      mirrorPageTree: view.target.mirrorPageTree ?? false,
      includeComments: view.sync.includeComments,
      enabled: view.sync.enabled,
      intervalMinutes: view.sync.intervalMinutes,
      reprocessAiOnSync: view.sync.reprocessAiOnSync,
      maxItems: view.sync.maxItems
    })
  }

  const handleTest = async () => {
    if (!draft) return
    const kb = getSDK().kb
    if (!kb?.connectors) return
    setDraftBusy(true)
    setTestResult(null)
    try {
      const result = await kb.connectors.test(buildInput(draft))
      setTestResult(
        result.ok
          ? `连接成功${result.user ? `（当前账号：${result.user}）` : ''}${result.serverVersion ? `，服务端版本 ${result.serverVersion}` : ''}`
          : `连接失败：${result.error ?? '未知错误'}`
      )
    } catch (err) {
      setTestResult(`连接失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setDraftBusy(false)
    }
  }

  const handleLoadRemoteItems = async () => {
    if (!draft) return
    const kb = getSDK().kb
    if (!kb?.connectors) return
    setDraftBusy(true)
    try {
      const ref =
        draft.editingId && !draft.secret.trim()
          ? { connectorId: draft.editingId }
          : { draft: buildInput(draft) }
      const items =
        draft.provider === 'confluence'
          ? await kb.connectors.remoteSpaces(ref)
          : await kb.connectors.remoteProjects(ref)
      setDraft((prev) => (prev ? { ...prev, remoteItems: items } : prev))
      if (items.length === 0) setTestResult('服务器返回了空列表，请先确认连接是否成功。')
    } catch (err) {
      setTestResult(`拉取列表失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setDraftBusy(false)
    }
  }

  const handleSave = async () => {
    if (!draft) return
    const kb = getSDK().kb
    if (!kb?.connectors) return
    setDraftBusy(true)
    setErrorMsg(null)
    try {
      await kb.connectors.save(buildInput(draft))
      setDraft(null)
      setNoticeMsg('连接器已保存。')
      await refresh()
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setDraftBusy(false)
    }
  }

  const handleDelete = async (id: string) => {
    const kb = getSDK().kb
    if (!kb?.connectors) return
    try {
      await kb.connectors.remove(id)
      setConfirmDeleteId(null)
      await refresh()
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    }
  }

  const handleOpenPlan = async (connector: KbConnectorView) => {
    const kb = getSDK().kb
    if (!kb?.connectors) return
    setPlanBusy(true)
    setErrorMsg(null)
    try {
      const result = await kb.connectors.planSync(connector.id)
      setPlan({
        connectorId: connector.id,
        connectorLabel: connector.label,
        items: result.items,
        truncated: result.truncated,
        selected: new Set(
          result.items.filter((i) => i.action !== 'unchanged').map((i) => i.externalId)
        )
      })
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setPlanBusy(false)
    }
  }

  const handleExecutePlan = async () => {
    if (!plan) return
    const kb = getSDK().kb
    if (!kb?.connectors) return
    setPlanBusy(true)
    setErrorMsg(null)
    try {
      const syncIds = plan.items
        .filter((i) => i.action !== 'missing' && plan.selected.has(i.externalId))
        .map((i) => i.externalId)
      const missingIds = plan.items
        .filter((i) => i.action === 'missing' && plan.selected.has(i.externalId))
        .map((i) => i.externalId)
      const summary = await kb.connectors.executePlan(plan.connectorId, syncIds, missingIds)
      setNoticeMsg(
        `同步完成：新增 ${summary.created}，更新 ${summary.updated}，未变化 ${summary.unchanged}，标记失效 ${summary.missing}，失败 ${summary.failed}。`
      )
      setPlan(null)
      await refresh()
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setPlanBusy(false)
    }
  }

  const handleReconcile = async (id: string) => {
    const kb = getSDK().kb
    if (!kb?.connectors) return
    try {
      const result = await kb.connectors.fullReconcile(id)
      setNoticeMsg(result.started ? '全量核对已启动。' : '该连接器已在同步中，请稍后再试。')
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    }
  }

  const handleCancel = async (id: string) => {
    const kb = getSDK().kb
    if (!kb?.connectors) return
    await kb.connectors.cancel(id).catch(() => {})
  }

  const handlePreview = async (connectorId: string) => {
    const kb = getSDK().kb
    if (!kb?.connectors) return
    setPreviewBusy(true)
    setErrorMsg(null)
    try {
      const result = await kb.connectors.importPreview(connectorId)
      setPreview({
        connectorId,
        items: result.items,
        truncated: result.truncated,
        selected: new Set(result.items.filter((i) => !i.existingPath).map((i) => i.externalId))
      })
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setPreviewBusy(false)
    }
  }

  const handleImportSelected = async () => {
    if (!preview) return
    const kb = getSDK().kb
    if (!kb?.connectors) return
    setPreviewBusy(true)
    try {
      const summary = await kb.connectors.importSelected(preview.connectorId, [...preview.selected])
      setNoticeMsg(
        `导入完成：新增 ${summary.created}，更新 ${summary.updated}，未变化 ${summary.unchanged}，失败 ${summary.failed}。`
      )
      setPreview(null)
      await refresh()
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setPreviewBusy(false)
    }
  }

  const handleImportUrl = async () => {
    const kb = getSDK().kb
    if (!kb?.connectors || !urlConnectorId || !urlText.trim()) return
    setUrlBusy(true)
    setErrorMsg(null)
    try {
      await kb.connectors.importUrl(urlConnectorId, urlText.trim())
      setNoticeMsg('单页导入完成（已收录或已更新到知识库）。')
      setUrlText('')
      await refreshStatuses()
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setUrlBusy(false)
    }
  }

  const toggleScope = (key: string) => {
    setDraft((prev) =>
      prev
        ? {
            ...prev,
            selectedScopes: prev.selectedScopes.includes(key)
              ? prev.selectedScopes.filter((s) => s !== key)
              : [...prev.selectedScopes, key]
          }
        : prev
    )
  }

  return (
    <div className="kb-tab-panel">
      {errorMsg && (
        <div className="kb-banner kb-banner-error">
          <span>{errorMsg}</span>
          <button type="button" className="kb-btn kb-btn-sm" onClick={() => setErrorMsg(null)}>
            关闭
          </button>
        </div>
      )}
      {noticeMsg && (
        <div className="kb-banner">
          <span>{noticeMsg}</span>
          <button type="button" className="kb-btn kb-btn-sm" onClick={() => setNoticeMsg(null)}>
            关闭
          </button>
        </div>
      )}

      <div className="kb-card">
        <div className="kb-card-title">远程连接器</div>
        <p className="kb-card-desc">
          从本地部署的 Confluence / Jira 只读拉取文档到知识库。连接器仅发起 GET 请求；条目默认私密、不发送云端 AI。源文档更新后可手动或定时增量同步。
        </p>

        {connectors.length === 0 && !draft && (
          <div className="flex flex-wrap gap-2" style={{ marginTop: 12 }}>
            <button type="button" className="kb-btn kb-btn-primary" onClick={() => openCreate('confluence')}>
              接入 Confluence
            </button>
            <button type="button" className="kb-btn kb-btn-primary" onClick={() => openCreate('jira')}>
              接入 Jira
            </button>
          </div>
        )}

        {connectors.length > 0 && (
          <div className="flex flex-wrap gap-2" style={{ marginTop: 12 }}>
            <button type="button" className="kb-btn" disabled={loading} onClick={() => void refresh()}>
              刷新
            </button>
            <button type="button" className="kb-btn" onClick={() => openCreate('confluence')}>
              新建 Confluence 连接器
            </button>
            <button type="button" className="kb-btn" onClick={() => openCreate('jira')}>
              新建 Jira 连接器
            </button>
          </div>
        )}

        <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 10 }}>
          {connectors.map((conn) => {
            const st = stateMap.get(conn.id)
            const meta = CONNECTOR_STATUS_META[st?.status ?? (conn.sync.enabled ? 'ok' : 'paused')] ?? CONNECTOR_STATUS_META.ok
            const progress = progressById[conn.id]
            const syncing = st?.status === 'syncing' || (progress && progress.phase !== 'done' && progress.phase !== 'error')
            const last = st?.lastResult
            return (
              <div key={conn.id} className="kb-row" style={{ alignItems: 'flex-start' }}>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-semibold" style={{ color: 'var(--kb-text-heading)' }}>
                      {conn.label}
                    </span>
                    <span className={`kb-badge ${conn.provider === 'confluence' ? 'kb-badge-info' : 'kb-badge-ok'}`}>
                      {conn.provider === 'confluence' ? 'Confluence' : 'Jira'}
                    </span>
                    <span className={`kb-badge ${meta.badgeClass}`}>{meta.label}</span>
                    {conn.auth.hasSecret && <span className="kb-badge kb-badge-muted">已配置凭据</span>}
                  </div>
                  <div className="mt-1 font-mono text-xs break-all" style={{ color: 'var(--kb-text-subtle)' }}>
                    {conn.baseUrl}
                  </div>
                  <div className="mt-1 text-[11px]" style={{ color: 'var(--kb-text-subtle)' }}>
                    目标空间：{conn.target.space}
                    {conn.target.category ? ` / ${conn.target.category}` : ''}
                    {last ? ` · 上次同步 ${formatDateTime(last.finishedAt)}` : ' · 尚未同步'}
                    {last
                      ? ` · 新增 ${last.created} / 更新 ${last.updated} / 未变 ${last.unchanged} / 失败 ${last.failed}`
                      : ''}
                  </div>
                  {last && last.errors.length > 0 && (
                    <div className="mt-1 text-[11px]" style={{ color: 'var(--kb-red)' }}>
                      {last.errors[0].message}
                      {last.errors.length > 1 ? `（共 ${last.errors.length} 条错误，详见同步结果）` : ''}
                    </div>
                  )}
                  {syncing && progress && (
                    <div className="mt-2">
                      <div className="kb-progress">
                        <div
                          className="kb-progress-bar"
                          style={{
                            width: `${progress.total > 0 ? Math.min(100, Math.round((progress.processed / progress.total) * 100)) : 0}%`
                          }}
                        />
                      </div>
                      <div className="mt-1 text-[11px]" style={{ color: 'var(--kb-text-subtle)' }}>
                        {progress.phase === 'listing' ? '正在拉取列表…' : `处理中 ${progress.processed}/${progress.total || '?'} · 新增 ${progress.created} / 更新 ${progress.updated} / 未变 ${progress.unchanged} / 失败 ${progress.failed}`}
                        {progress.message ? ` · ${progress.message}` : ''}
                      </div>
                    </div>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {syncing ? (
                    <button type="button" className="kb-btn kb-btn-sm kb-btn-danger" onClick={() => void handleCancel(conn.id)}>
                      取消同步
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="kb-btn kb-btn-sm kb-btn-primary"
                      disabled={planBusy}
                      onClick={() => void handleOpenPlan(conn)}
                    >
                      {planBusy ? '生成清单中…' : '立即同步'}
                    </button>
                  )}
                  <button
                    type="button"
                    className="kb-btn kb-btn-sm"
                    disabled={previewBusy}
                    onClick={() => void handlePreview(conn.id)}
                  >
                    按范围导入
                  </button>
                  <button type="button" className="kb-btn kb-btn-sm" onClick={() => void handleReconcile(conn.id)}>
                    全量核对
                  </button>
                  <button type="button" className="kb-btn kb-btn-sm" onClick={() => openEdit(conn)}>
                    编辑
                  </button>
                  {confirmDeleteId === conn.id ? (
                    <button type="button" className="kb-btn kb-btn-sm kb-btn-danger" onClick={() => void handleDelete(conn.id)}>
                      确认删除
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="kb-btn kb-btn-sm kb-btn-danger"
                      onClick={() => setConfirmDeleteId(conn.id)}
                    >
                      删除
                    </button>
                  )}
                </div>
              </div>
            )
          })}
          {loading && connectors.length === 0 && (
            <div className="text-[11px]" style={{ color: 'var(--kb-text-subtle)' }}>
              正在加载连接器…
            </div>
          )}
        </div>
      </div>

      {connectors.length > 0 && (
        <div className="kb-card">
          <div className="kb-card-title">单页快速导入</div>
          <p className="kb-card-desc">粘贴 Confluence 页面链接 / 页面 ID，或 Jira 的 /browse/KEY 链接 / Issue Key，导入为一条知识库条目（已收录则更新）。</p>
          <div className="flex flex-wrap items-center gap-2" style={{ marginTop: 10 }}>
            <select
              className="kb-select"
              value={urlConnectorId}
              onChange={(e) => setUrlConnectorId(e.target.value)}
              disabled={urlBusy}
            >
              {connectors.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}（{c.provider === 'confluence' ? 'Confluence' : 'Jira'}）
                </option>
              ))}
            </select>
            <input
              className="kb-input"
              style={{ flex: 1, minWidth: 220 }}
              placeholder="http://confluence.internal/pages/viewpage.action?pageId=123456 或 PAY-123"
              value={urlText}
              disabled={urlBusy}
              onChange={(e) => setUrlText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleImportUrl()
              }}
            />
            <button
              type="button"
              className="kb-btn kb-btn-primary"
              disabled={urlBusy || !urlText.trim() || !urlConnectorId}
              onClick={() => void handleImportUrl()}
            >
              {urlBusy ? '导入中…' : '导入'}
            </button>
          </div>
        </div>
      )}

      {preview && (
        <div className="kb-card">
          <div className="kb-card-title">按范围导入预览</div>
          <p className="kb-card-desc">
            共 {preview.items.length} 条{preview.truncated ? '（已截断，只显示前 200 条，请缩小范围或使用同步）' : ''}。默认勾选未收录条目。
          </p>
          <div className="flex flex-wrap gap-2" style={{ margin: '10px 0' }}>
            <button
              type="button"
              className="kb-btn kb-btn-sm"
              onClick={() =>
                setPreview((prev) =>
                  prev ? { ...prev, selected: new Set(prev.items.map((i) => i.externalId)) } : prev
                )
              }
            >
              全选
            </button>
            <button
              type="button"
              className="kb-btn kb-btn-sm"
              onClick={() => setPreview((prev) => (prev ? { ...prev, selected: new Set<string>() } : prev))}
            >
              全不选
            </button>
            <button
              type="button"
              className="kb-btn kb-btn-sm"
              onClick={() =>
                setPreview((prev) =>
                  prev
                    ? {
                        ...prev,
                        selected: new Set(prev.items.filter((i) => !i.existingPath).map((i) => i.externalId))
                      }
                    : prev
                )
              }
            >
              只选未收录
            </button>
          </div>
          <div style={{ maxHeight: 320, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}>
            {preview.items.map((item) => (
              <label key={item.externalId} className="kb-row" style={{ alignItems: 'center', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={preview.selected.has(item.externalId)}
                  onChange={(e) =>
                    setPreview((prev) => {
                      if (!prev) return prev
                      const next = new Set(prev.selected)
                      if (e.target.checked) next.add(item.externalId)
                      else next.delete(item.externalId)
                      return { ...prev, selected: next }
                    })
                  }
                />
                <span className="min-w-0 flex-1 text-sm" style={{ color: 'var(--kb-text-body)' }}>
                  {item.title}
                </span>
                {item.existingPath ? (
                  <span className="kb-badge kb-badge-muted">已收录</span>
                ) : (
                  <span className="kb-badge kb-badge-ok">未收录</span>
                )}
                {item.updatedAt && (
                  <span className="text-[11px]" style={{ color: 'var(--kb-text-subtle)' }}>
                    {formatDateTime(item.updatedAt)}
                  </span>
                )}
              </label>
            ))}
            {preview.items.length === 0 && (
              <div className="text-[11px]" style={{ color: 'var(--kb-text-subtle)' }}>
                未拉取到条目，请检查连接器范围设置。
              </div>
            )}
          </div>
          <div className="flex flex-wrap gap-2" style={{ marginTop: 12 }}>
            <button
              type="button"
              className="kb-btn kb-btn-primary"
              disabled={previewBusy || preview.selected.size === 0}
              onClick={() => void handleImportSelected()}
            >
              {previewBusy ? '导入中…' : `导入选中（${preview.selected.size}）`}
            </button>
            <button type="button" className="kb-btn" disabled={previewBusy} onClick={() => setPreview(null)}>
              关闭
            </button>
          </div>
        </div>
      )}

      {plan && (
        <div className="kb-card">
          <div className="kb-card-title">同步前预览 — {plan.connectorLabel}</div>
          <p className="kb-card-desc">
            与本地知识库比对后的差异清单（尚未拉取正文）。默认勾选新增、待更新与源已删除；无变化默认不勾选。
            {plan.truncated ? ' 范围较大已截断，只显示条数上限内的条目。' : ''}
          </p>
          <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 14 }}>
            {PLAN_ACTION_ORDER.map((action) => {
              const groupItems = plan.items.filter((i) => i.action === action)
              if (groupItems.length === 0) return null
              const meta = PLAN_ACTION_META[action]
              const allSelected = groupItems.every((i) => plan.selected.has(i.externalId))
              return (
                <div key={action}>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={`kb-badge ${meta.badgeClass}`}>{meta.label} {groupItems.length}</span>
                    <button
                      type="button"
                      className="kb-btn kb-btn-sm"
                      disabled={planBusy}
                      onClick={() =>
                        setPlan((prev) => {
                          if (!prev) return prev
                          const next = new Set(prev.selected)
                          if (allSelected) groupItems.forEach((i) => next.delete(i.externalId))
                          else groupItems.forEach((i) => next.add(i.externalId))
                          return { ...prev, selected: next }
                        })
                      }
                    >
                      {allSelected ? '取消本组' : '全选本组'}
                    </button>
                    {action === 'missing' && (
                      <span className="text-[11px]" style={{ color: 'var(--kb-text-subtle)' }}>
                        勾选后仅标记本地条目失效，不删除本地副本
                      </span>
                    )}
                  </div>
                  <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 260, overflowY: 'auto' }}>
                    {groupItems.map((item) => (
                      <label
                        key={item.externalId}
                        className="kb-row"
                        style={{ alignItems: 'center', cursor: 'pointer' }}
                        title={item.existingPath ? `本地条目：${item.existingPath}` : undefined}
                      >
                        <input
                          type="checkbox"
                          checked={plan.selected.has(item.externalId)}
                          disabled={planBusy}
                          onChange={(e) =>
                            setPlan((prev) => {
                              if (!prev) return prev
                              const next = new Set(prev.selected)
                              if (e.target.checked) next.add(item.externalId)
                              else next.delete(item.externalId)
                              return { ...prev, selected: next }
                            })
                          }
                        />
                        <span className="min-w-0 flex-1 text-sm" style={{ color: 'var(--kb-text-body)' }}>
                          {item.title}
                        </span>
                        {item.version && (
                          <span className="kb-badge kb-badge-muted">v{item.version}</span>
                        )}
                        {item.updatedAt && (
                          <span className="text-[11px]" style={{ color: 'var(--kb-text-subtle)' }}>
                            {formatDateTime(item.updatedAt)}
                          </span>
                        )}
                      </label>
                    ))}
                  </div>
                </div>
              )
            })}
            {plan.items.length === 0 && (
              <div className="text-[11px]" style={{ color: 'var(--kb-text-subtle)' }}>
                范围内没有可同步的条目。
              </div>
            )}
          </div>
          <div className="flex flex-wrap gap-2" style={{ marginTop: 14 }}>
            <button
              type="button"
              className="kb-btn kb-btn-primary"
              disabled={planBusy || plan.selected.size === 0}
              onClick={() => void handleExecutePlan()}
            >
              {planBusy ? '同步中…' : `确认同步（已选 ${plan.selected.size} 项）`}
            </button>
            <button type="button" className="kb-btn" disabled={planBusy} onClick={() => setPlan(null)}>
              取消
            </button>
          </div>
        </div>
      )}

      {draft && (
        <div className="kb-card">
          <div className="kb-card-title">{draft.editingId ? '编辑连接器' : '新建连接器'}</div>

          <div className="kb-form-grid" style={{ marginTop: 12 }}>
            <label className="kb-field">
              <span>类型</span>
              <div className="flex gap-2">
                <button
                  type="button"
                  className={`kb-btn kb-btn-sm ${draft.provider === 'confluence' ? 'kb-btn-primary' : ''}`}
                  disabled={!!draft.editingId}
                  onClick={() =>
                    setDraft((prev) =>
                      prev ? { ...prev, provider: 'confluence', label: prev.label === 'Jira' ? 'Confluence' : prev.label, selectedScopes: [], remoteItems: [] } : prev
                    )
                  }
                >
                  Confluence
                </button>
                <button
                  type="button"
                  className={`kb-btn kb-btn-sm ${draft.provider === 'jira' ? 'kb-btn-primary' : ''}`}
                  disabled={!!draft.editingId}
                  onClick={() =>
                    setDraft((prev) =>
                      prev ? { ...prev, provider: 'jira', label: prev.label === 'Confluence' ? 'Jira' : prev.label, selectedScopes: [], remoteItems: [] } : prev
                    )
                  }
                >
                  Jira
                </button>
              </div>
            </label>

            <label className="kb-field">
              <span>连接器名称</span>
              <input
                className="kb-input w-full"
                value={draft.label}
                onChange={(e) => setDraft((prev) => (prev ? { ...prev, label: e.target.value } : prev))}
              />
            </label>

            <label className="kb-field">
              <span>服务地址</span>
              <input
                className="kb-input w-full font-mono"
                placeholder={draft.provider === 'confluence' ? 'http://confluence.internal' : 'http://jira.internal'}
                value={draft.baseUrl}
                onChange={(e) => setDraft((prev) => (prev ? { ...prev, baseUrl: e.target.value } : prev))}
              />
              <span className="kb-field-hint">仅发起 GET 只读请求。建议在源站创建仅有查看权限的专用账号 / PAT。</span>
              {draft.baseUrl.trim().toLowerCase().startsWith('http://') && (
                <span className="kb-field-hint" style={{ color: 'var(--kb-amber)' }}>
                  ⚠️ 当前使用明文 HTTP，PAT / 密码将以明文传输——仅限可信内网环境。
                </span>
              )}
            </label>

            <label className="kb-field">
              <span>认证方式</span>
              <select
                className="kb-select"
                value={draft.authMode}
                onChange={(e) =>
                  setDraft((prev) => (prev ? { ...prev, authMode: e.target.value as 'pat' | 'basic' } : prev))
                }
              >
                <option value="pat">Personal Access Token (PAT)</option>
                <option value="basic">账号密码 (Basic Auth)</option>
              </select>
            </label>

            {draft.authMode === 'basic' && (
              <label className="kb-field">
                <span>用户名</span>
                <input
                  className="kb-input w-full"
                  value={draft.username}
                  onChange={(e) => setDraft((prev) => (prev ? { ...prev, username: e.target.value } : prev))}
                />
              </label>
            )}

            <label className="kb-field">
              <span>{draft.authMode === 'pat' ? 'PAT' : '密码'}{draft.hasSecret && !draft.secret ? '（已保存，留空保持不变）' : ''}</span>
              <input
                className="kb-input w-full font-mono"
                type="password"
                autoComplete="off"
                placeholder={draft.hasSecret ? '********' : draft.authMode === 'pat' ? '粘贴 Personal Access Token' : '输入密码'}
                value={draft.secret}
                onChange={(e) => setDraft((prev) => (prev ? { ...prev, secret: e.target.value } : prev))}
              />
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-2" style={{ marginTop: 10 }}>
            <button type="button" className="kb-btn kb-btn-sm" disabled={draftBusy} onClick={() => void handleTest()}>
              测试连接
            </button>
            <button type="button" className="kb-btn kb-btn-sm" disabled={draftBusy} onClick={() => void handleLoadRemoteItems()}>
              拉取{draft.provider === 'confluence' ? '空间' : '项目'}列表
            </button>
            {testResult && (
              <span className="text-[11px]" style={{ color: testResult.startsWith('连接成功') ? 'var(--kb-green)' : 'var(--kb-red)' }}>
                {testResult}
              </span>
            )}
          </div>

          <div className="kb-section-title" style={{ marginTop: 16 }}>
            同步范围{draft.provider === 'confluence' ? '（空间）' : '（项目）'}
          </div>
          {draft.remoteItems.length > 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8, maxHeight: 220, overflowY: 'auto' }}>
              {draft.remoteItems.map((item) => (
                <label key={item.key} className="kb-row" style={{ alignItems: 'center', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={draft.selectedScopes.includes(item.key)}
                    onChange={() => toggleScope(item.key)}
                  />
                  <span className="font-mono text-xs">{item.key}</span>
                  <span className="text-sm" style={{ color: 'var(--kb-text-body)' }}>
                    {item.name}
                  </span>
                </label>
              ))}
            </div>
          ) : (
            <p className="kb-field-hint" style={{ marginTop: 6 }}>
              点击「拉取列表」从服务器读取{draft.provider === 'confluence' ? '空间' : '项目'}后勾选。也可以在下方填写已选键（逗号分隔）后保存，拉取后会以勾选为准。
            </p>
          )}
          <label className="kb-field" style={{ marginTop: 8 }}>
            <span>手动填写{draft.provider === 'confluence' ? '空间 Key' : '项目 Key'}（逗号分隔）</span>
            <input
              className="kb-input w-full font-mono"
              placeholder={draft.provider === 'confluence' ? 'DEV, OPS' : 'PAY, APR'}
              value={draft.selectedScopes.join(', ')}
              onChange={(e) =>
                setDraft((prev) =>
                  prev
                    ? {
                        ...prev,
                        selectedScopes: e.target.value
                          .split(',')
                          .map((s) => s.trim())
                          .filter(Boolean)
                      }
                    : prev
                )
              }
            />
          </label>
          {draft.provider === 'confluence' && (
            <label className="kb-field" style={{ marginTop: 8 }}>
              <span>指定页面 ID（仅同步该页面及其子页面，可与空间范围同时使用）</span>
              <input
                className="kb-input w-full font-mono"
                placeholder="123456, 789012（页面 URL 中 pageId= 后面的数字）"
                value={draft.pageIdsText}
                onChange={(e) => setDraft((prev) => (prev ? { ...prev, pageIdsText: e.target.value } : prev))}
              />
              <span className="kb-field-hint">范围较小时推荐用页面 ID：例如只同步某个手册页及其子页，不必整空间导入。</span>
            </label>
          )}
          <label className="kb-field" style={{ marginTop: 8 }}>
            <span>附加过滤（可选 {draft.provider === 'confluence' ? 'CQL' : 'JQL'} 片段，将以 AND 拼接）</span>
            <input
              className="kb-input w-full font-mono"
              placeholder={draft.provider === 'confluence' ? 'label = "release"' : 'labels in (auth)'}
              value={draft.extraFilter}
              onChange={(e) => setDraft((prev) => (prev ? { ...prev, extraFilter: e.target.value } : prev))}
            />
          </label>

          <div className="kb-section-title" style={{ marginTop: 16 }}>
            归档位置
          </div>
          <div className="kb-form-grid" style={{ marginTop: 8 }}>
            <label className="kb-field">
              <span>知识库空间</span>
              <select
                className="kb-select"
                value={draft.space}
                onChange={(e) => setDraft((prev) => (prev ? { ...prev, space: e.target.value } : prev))}
              >
                {kbSpaces.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </label>
            <label className="kb-field">
              <span>分类前缀（留空按来源自动生成）</span>
              <input
                className="kb-input w-full"
                placeholder={draft.provider === 'confluence' ? 'Confluence/{空间}' : 'Jira/{项目}'}
                value={draft.category}
                onChange={(e) => setDraft((prev) => (prev ? { ...prev, category: e.target.value } : prev))}
              />
            </label>
            <label className="kb-field">
              <span>条目类型</span>
              <select
                className="kb-select"
                value={draft.entryType}
                onChange={(e) => setDraft((prev) => (prev ? { ...prev, entryType: e.target.value } : prev))}
              >
                {entryTypes.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="kb-field">
              <span>默认隐私</span>
              <select
                className="kb-select"
                value={draft.privacy}
                onChange={(e) =>
                  setDraft((prev) => (prev ? { ...prev, privacy: e.target.value as 'normal' | 'private' } : prev))
                }
              >
                <option value="private">私密（推荐：不发送云端 AI）</option>
                <option value="normal">普通（同步后可手动补做 AI）</option>
              </select>
            </label>
          </div>
          <div className="flex flex-wrap gap-4" style={{ marginTop: 10 }}>
            {draft.provider === 'confluence' && (
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={draft.mirrorPageTree}
                  onChange={(e) => setDraft((prev) => (prev ? { ...prev, mirrorPageTree: e.target.checked } : prev))}
                />
                按页面树镜像分类
              </label>
            )}
            {draft.provider === 'jira' && (
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={draft.includeComments}
                  onChange={(e) => setDraft((prev) => (prev ? { ...prev, includeComments: e.target.checked } : prev))}
                />
                包含评论
              </label>
            )}
          </div>

          <div className="kb-section-title" style={{ marginTop: 16 }}>
            同步策略
          </div>
          <div className="kb-form-grid" style={{ marginTop: 8 }}>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={draft.enabled}
                onChange={(e) => setDraft((prev) => (prev ? { ...prev, enabled: e.target.checked } : prev))}
              />
              启用定时轮询
            </label>
            <label className="kb-field">
              <span>轮询间隔（分钟，5–1440）</span>
              <input
                className="kb-input w-full"
                type="number"
                min={5}
                max={1440}
                value={draft.intervalMinutes}
                disabled={!draft.enabled}
                onChange={(e) =>
                  setDraft((prev) => (prev ? { ...prev, intervalMinutes: Number(e.target.value) || 60 } : prev))
                }
              />
            </label>
            <label className="kb-field">
              <span>条数上限</span>
              <input
                className="kb-input w-full"
                type="number"
                min={1}
                max={50000}
                value={draft.maxItems}
                onChange={(e) =>
                  setDraft((prev) => (prev ? { ...prev, maxItems: Number(e.target.value) || 5000 } : prev))
                }
              />
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={draft.reprocessAiOnSync}
                onChange={(e) => setDraft((prev) => (prev ? { ...prev, reprocessAiOnSync: e.target.checked } : prev))}
              />
              源更新后重跑 AI（仅对普通条目生效）
            </label>
          </div>

          <div className="flex flex-wrap gap-2" style={{ marginTop: 16 }}>
            <button type="button" className="kb-btn kb-btn-primary" disabled={draftBusy} onClick={() => void handleSave()}>
              {draftBusy ? '保存中…' : '保存连接器'}
            </button>
            <button type="button" className="kb-btn" disabled={draftBusy} onClick={() => setDraft(null)}>
              取消
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
