import React, { useEffect, useRef, useState } from 'react'
import type { ThemeConfig } from '../App'
import {
  AI_PROVIDER_PRESETS,
  DEFAULT_AI_TIMEOUT_MS,
  DEFAULT_LOCAL_EMBEDDING_MODEL_ID,
  DEFAULT_OLLAMA_BASE_URL,
  LOCAL_EMBEDDING_MODEL_OPTIONS,
  MAX_AI_TIMEOUT_MS,
  MIN_AI_TIMEOUT_MS,
  RECOMMENDED_OLLAMA_EMBEDDING_MODELS,
  type AiEmbeddingMode,
  type AiEmbeddingTestResult,
  type AiProviderInput,
  type AiDiscoveredModel,
  type AiServiceStatus,
  type AiTestResult,
  type LocalEmbeddingModelId,
  type OllamaGpuStatus,
  type OllamaProbeResult,
  type PublicAiProviderProfile
} from '../../../shared/ai-service'

const PURPOSE_LABELS: Record<string, string> = {
  'test-chat': '连接测试',
  'test-vision': '图片测试',
  'test-embedding': '向量测试',
  classify: '归类总结',
  'vision-ingest': '图片收录',
  relation: '关系判断',
  rewrite: '问题改写',
  ask: '知识库问答',
  embedding: '向量计算'
}

function formatMb(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`
}

function formatGpuStatusLabel(gpu: OllamaGpuStatus): { text: string; cls: string } {
  if (gpu.accelerator === 'gpu') {
    return {
      text: `GPU 加速中（显存 ${formatMb(gpu.sizeVramBytes)}）`,
      cls: 'text-emerald-500'
    }
  }
  if (gpu.accelerator === 'hybrid') {
    return {
      text: `GPU + CPU 混合（显存 ${formatMb(gpu.sizeVramBytes)} / 总计 ${formatMb(gpu.sizeBytes)}）`,
      cls: 'text-amber-500'
    }
  }
  if (gpu.accelerator === 'cpu') {
    return {
      text: 'CPU 运行（未命中 GPU，若对话模型也在 Ollama 中请检查显存占用）',
      cls: 'text-amber-500'
    }
  }
  return {
    text: '已响应（未上报显存详情）',
    cls: 'text-emerald-500'
  }
}

function isOllamaModelInstalled(models: OllamaProbeResult['models'], target: string): boolean {
  const norm = (s: string) => {
    const t = s.trim().toLowerCase()
    return t.includes(':') ? t : `${t}:latest`
  }
  const expected = norm(target)
  return models.some((m) => norm(m.name) === expected || m.name.trim().toLowerCase() === target.trim().toLowerCase())
}

function formatError(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  const cleaned = raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '').trim()
  return cleaned || fallback
}

export default function AiServicePanel({ theme, embedded = false }: { theme: ThemeConfig; embedded?: boolean }): JSX.Element {
  const api = window.hostAPI
  const [status, setStatus] = useState<AiServiceStatus | null>(null)
  const [loading, setLoading] = useState(Boolean(api?.aiServiceStatus))
  const [editing, setEditing] = useState<AiProviderInput | null>(null)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [testResults, setTestResults] = useState<Record<string, AiTestResult>>({})
  const [models, setModels] = useState<AiDiscoveredModel[]>([])
  const [modelHint, setModelHint] = useState('')
  const [ollamaBaseUrlDraft, setOllamaBaseUrlDraft] = useState(DEFAULT_OLLAMA_BASE_URL)
  const [ollamaModelDraft, setOllamaModelDraft] = useState('')
  const [ollamaProbe, setOllamaProbe] = useState<OllamaProbeResult | null>(null)
  const [ollamaProbing, setOllamaProbing] = useState(false)
  const [embeddingTestResult, setEmbeddingTestResult] = useState<AiEmbeddingTestResult | null>(null)
  const [copiedCmd, setCopiedCmd] = useState('')
  const mounted = useRef(true)

  const refresh = async (): Promise<void> => {
    if (!api?.aiServiceStatus) return
    try {
      const next = await api.aiServiceStatus()
      if (mounted.current) {
        setStatus(next)
        setOllamaBaseUrlDraft(next.roles.ollamaEmbeddingBaseUrl || DEFAULT_OLLAMA_BASE_URL)
        setOllamaModelDraft(next.roles.ollamaEmbeddingModel || '')
      }
    } catch (err: unknown) {
      if (mounted.current) setError(formatError(err, '无法加载 AI 服务配置'))
    } finally {
      if (mounted.current) setLoading(false)
    }
  }

  useEffect(() => {
    mounted.current = true
    void refresh()
    return () => {
      mounted.current = false
    }
  }, [])

  const runProbeOllama = async (targetUrl?: string): Promise<void> => {
    if (!api?.aiServiceProbeOllama) return
    setOllamaProbing(true)
    try {
      const res = await api.aiServiceProbeOllama(targetUrl ?? ollamaBaseUrlDraft)
      if (mounted.current) {
        setOllamaProbe(res)
      }
    } catch (err: unknown) {
      if (mounted.current) {
        setOllamaProbe({
          online: false,
          baseUrl: (targetUrl ?? ollamaBaseUrlDraft).trim() || DEFAULT_OLLAMA_BASE_URL,
          models: [],
          error: formatError(err, '检测 Ollama 失败')
        })
      }
    } finally {
      if (mounted.current) setOllamaProbing(false)
    }
  }

  useEffect(() => {
    if (status?.roles.embeddingMode === 'ollama') {
      void runProbeOllama(status.roles.ollamaEmbeddingBaseUrl || DEFAULT_OLLAMA_BASE_URL)
    }
  }, [status?.roles.embeddingMode, status?.roles.ollamaEmbeddingBaseUrl])

  const startCreate = (presetId?: string): void => {
    const preset = AI_PROVIDER_PRESETS.find((p) => p.id === presetId)
    setError('')
    setNotice('')
    setModels([])
    setModelHint('')
    setEditing({
      name: preset?.name ?? '',
      baseUrl: preset?.baseUrl ?? 'https://api.deepseek.com/v1',
      model: preset?.model ?? 'deepseek-flash',
      apiKey: '',
      supportsVision: preset?.supportsVision ?? true,
      timeoutMs: DEFAULT_AI_TIMEOUT_MS,
      presetId: preset?.id
    })
  }

  const startEdit = (provider: PublicAiProviderProfile): void => {
    setError('')
    setNotice('')
    setModels([])
    setModelHint('')
    setEditing({
      id: provider.id,
      name: provider.name,
      baseUrl: provider.baseUrl,
      model: provider.model,
      apiKey: '',
      supportsVision: provider.supportsVision,
      timeoutMs: provider.timeoutMs,
      presetId: provider.presetId,
      sessionId: provider.sessionId
    })
  }

  const clearProviderTestResults = (providerId: string): void => {
    setTestResults((prev) => {
      if (!prev[`chat:${providerId}`] && !prev[`vision:${providerId}`]) return prev
      const next = { ...prev }
      delete next[`chat:${providerId}`]
      delete next[`vision:${providerId}`]
      return next
    })
  }

  const handleSave = async (): Promise<void> => {
    if (!editing || !api?.aiServiceSaveProvider) return
    setBusy('save')
    setError('')
    setNotice('')
    try {
      const editingId = editing.id
      const next = await api.aiServiceSaveProvider(editing)
      if (!mounted.current) return
      if (editingId) clearProviderTestResults(editingId)
      setStatus(next)
      setEditing(null)
      setNotice('AI 模型配置已安全加密保存')
    } catch (err: unknown) {
      if (mounted.current) setError(formatError(err, '保存失败'))
    } finally {
      if (mounted.current) setBusy('')
    }
  }

  const handleDelete = async (id: string): Promise<void> => {
    if (!api?.aiServiceDeleteProvider) return
    setBusy(`delete:${id}`)
    setError('')
    setNotice('')
    try {
      const next = await api.aiServiceDeleteProvider(id)
      if (!mounted.current) return
      clearProviderTestResults(id)
      if (editing?.id === id) setEditing(null)
      setStatus(next)
    } catch (err: unknown) {
      if (mounted.current) setError(formatError(err, '删除失败'))
    } finally {
      if (mounted.current) setBusy('')
    }
  }

  const handleRoleChange = async (patch: Partial<AiServiceStatus['roles']>): Promise<void> => {
    if (!api?.aiServiceSetRoles) return
    setBusy('roles')
    setError('')
    setNotice('')
    setEmbeddingTestResult(null)
    try {
      const next = await api.aiServiceSetRoles(patch)
      if (mounted.current) {
        setStatus(next)
        setOllamaBaseUrlDraft(next.roles.ollamaEmbeddingBaseUrl || DEFAULT_OLLAMA_BASE_URL)
        setOllamaModelDraft(next.roles.ollamaEmbeddingModel || '')
        if (
          patch.embeddingMode !== undefined ||
          patch.localEmbeddingModelId !== undefined ||
          patch.ollamaEmbeddingModel !== undefined ||
          patch.ollamaEmbeddingBaseUrl !== undefined ||
          patch.remoteEmbeddingProviderId !== undefined
        ) {
          setNotice('向量配置已保存；若与当前知识库索引模型不同，请在知识库中重建向量索引')
        }
      }
    } catch (err: unknown) {
      if (mounted.current) setError(formatError(err, '更新角色分配失败'))
    } finally {
      if (mounted.current) setBusy('')
    }
  }

  const handleTestEmbedding = async (mode: 'ollama' | 'remote'): Promise<void> => {
    if (!api?.aiServiceTestEmbedding) return
    setBusy(`test-embedding:${mode}`)
    setError('')
    setNotice('')
    setEmbeddingTestResult(null)
    try {
      const res = await api.aiServiceTestEmbedding(
        mode === 'ollama'
          ? {
              mode: 'ollama',
              baseUrl: ollamaBaseUrlDraft.trim() || DEFAULT_OLLAMA_BASE_URL,
              model: ollamaModelDraft.trim() || status?.roles.ollamaEmbeddingModel || ''
            }
          : {
              mode: 'remote',
              providerId: status?.roles.remoteEmbeddingProviderId ?? undefined
            }
      )
      if (!mounted.current) return
      setEmbeddingTestResult(res)
      await refresh()
    } catch (err: unknown) {
      if (mounted.current) setError(formatError(err, 'Embedding 测试失败'))
    } finally {
      if (mounted.current) setBusy('')
    }
  }

  const handleCopyCommand = async (cmd: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(cmd)
      if (mounted.current) {
        setCopiedCmd(cmd)
        setTimeout(() => {
          if (mounted.current) setCopiedCmd((cur) => (cur === cmd ? '' : cur))
        }, 2000)
      }
    } catch {
      setError('无法写入剪贴板，请手动复制命令')
    }
  }

  const runTest = async (id: string, kind: 'chat' | 'vision'): Promise<void> => {
    if (!api?.aiServiceTestConnection || !api?.aiServiceTestVision) return
    setBusy(`${kind}:${id}`)
    setError('')
    setNotice('')
    try {
      const res = kind === 'chat' ? await api.aiServiceTestConnection(id) : await api.aiServiceTestVision(id)
      if (!mounted.current) return
      setTestResults((prev) => ({ ...prev, [`${kind}:${id}`]: res }))
      await refresh()
    } catch (err: unknown) {
      if (mounted.current) setError(formatError(err, '测试调用失败'))
    } finally {
      if (mounted.current) setBusy('')
    }
  }

  const handleListModels = async (): Promise<void> => {
    if (!editing || !api?.aiServiceListModels) return
    setBusy('models')
    setError('')
    setNotice('')
    setModelHint('')
    try {
      const list = await api.aiServiceListModels({ providerId: editing.id, draft: editing })
      if (!mounted.current) return
      setModels(list)
      setModelHint(list.length === 0 ? '该服务未返回可用的对话模型' : `已获取 ${list.length} 个可用模型`)
    } catch (err: unknown) {
      if (mounted.current) setError(formatError(err, '获取模型列表失败'))
    } finally {
      if (mounted.current) setBusy('')
    }
  }

  const handleClearUsage = async (): Promise<void> => {
    if (!api?.aiServiceClearUsage) return
    setBusy('clear-usage')
    setError('')
    setNotice('')
    try {
      const next = await api.aiServiceClearUsage()
      if (mounted.current) setStatus(next)
    } catch (err: unknown) {
      if (mounted.current) setError(formatError(err, '清空记录失败'))
    } finally {
      if (mounted.current) setBusy('')
    }
  }

  const visionProviders = (status?.providers ?? []).filter((p) => p.supportsVision)
  const inputClass = `w-full px-2.5 py-1.5 text-xs rounded border outline-none focus:ring-2 focus:ring-emerald-500/50 ${theme.subcardBg} ${theme.border} ${theme.textPrimary}`
  const selectClass = `w-full px-2 py-1.5 text-xs rounded border outline-none focus:ring-2 focus:ring-emerald-500/50 ${theme.subcardBg} ${theme.border} ${theme.textPrimary}`
  const optionClass = `${theme.drawerBg} ${theme.textPrimary}`

  return (
    <section
      aria-labelledby="ai-service-title"
      className={embedded ? 'space-y-5' : `p-5 rounded-xl border space-y-5 ${theme.cardBg} ${theme.border}`}
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 id="ai-service-title" className={`text-sm font-medium ${theme.textPrimary}`}>
            AI 服务（大模型与向量配置）
          </h2>
          <p className={`text-xs ${theme.textSecondary} mt-0.5`}>
            统一管理 OpenAI 兼容接口（如 DeepSeek-V4.1-Flash、OpenAI、Ollama）。API Key 由系统加密保存在本机，不暴露给插件。
          </p>
        </div>
        <button
          type="button"
          disabled={!api?.aiServiceStatus || !!busy}
          onClick={() => startCreate('deepseek-flash')}
          className="px-3 py-1.5 text-xs rounded-lg bg-emerald-500 text-white hover:bg-emerald-600 disabled:opacity-50 transition-colors shrink-0"
        >
          + 添加模型
        </button>
      </div>

      {!api?.aiServiceStatus && (
        <p className={`text-xs ${theme.textSecondary}`}>请在豆角桌面应用中使用 AI 服务配置。</p>
      )}

      {status && !status.encryptionAvailable && (
        <div role="alert" className="text-xs px-3 py-2 rounded-lg bg-amber-500/10 text-amber-500 border border-amber-500/30">
          当前操作系统安全加密存储不可用，无法保存 API Key。
        </div>
      )}

      {error && (
        <div role="alert" className="text-xs px-3 py-2 rounded-lg bg-rose-500/10 text-rose-500 border border-rose-500/30">
          {error}
        </div>
      )}
      {notice && (
        <div role="status" className="text-xs px-3 py-2 rounded-lg bg-emerald-500/10 text-emerald-500 border border-emerald-500/30">
          {notice}
        </div>
      )}

      {/* 模型配置表单 */}
      {editing && (
        <div className={`p-4 rounded-lg border space-y-3 ${theme.border}`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className={`text-xs font-medium ${theme.textPrimary}`}>
              {editing.id ? '编辑模型配置' : '新增模型配置'}
            </div>
            {!editing.id && (
              <div className="flex flex-wrap gap-1.5">
                {AI_PROVIDER_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => {
                      setModels([])
                      setModelHint('')
                      setEditing((prev) =>
                        prev
                          ? {
                              ...prev,
                              name: preset.name,
                              baseUrl: preset.baseUrl,
                              model: preset.model,
                              supportsVision: preset.supportsVision,
                              presetId: preset.id
                            }
                          : prev
                      )
                    }}
                    className={`text-[11px] px-2 py-0.5 rounded border ${theme.border} ${theme.textSecondary} hover:text-emerald-500`}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="space-y-1">
              <span className={`text-xs ${theme.textSecondary}`}>名称</span>
              <input
                value={editing.name}
                onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                placeholder="例如 DeepSeek-V4.1-Flash"
                className={inputClass}
              />
            </label>
            <label className="space-y-1">
              <span className={`text-xs ${theme.textSecondary}`}>模型 ID</span>
              <div className="flex gap-1.5">
                <input
                  value={editing.model}
                  onChange={(e) => setEditing({ ...editing, model: e.target.value })}
                  placeholder="deepseek-flash"
                  className={`${inputClass} font-mono`}
                />
                <button
                  type="button"
                  disabled={!api?.aiServiceListModels || busy === 'models'}
                  onClick={() => void handleListModels()}
                  className={`shrink-0 px-2 text-[11px] rounded border ${theme.border} ${theme.textSecondary} hover:text-emerald-500 disabled:opacity-50`}
                >
                  {busy === 'models' ? '获取中…' : '获取列表'}
                </button>
              </div>
            </label>
            {models.length > 0 && (
              <label className="sm:col-span-2 space-y-1">
                <span className={`text-xs ${theme.textSecondary}`}>选择模型（共 {models.length} 个）</span>
                <select
                  value={models.some((m) => m.id === editing.model) ? editing.model : ''}
                  onChange={(e) => {
                    const picked = models.find((m) => m.id === e.target.value)
                    if (!picked) return
                    setEditing({
                      ...editing,
                      model: picked.id,
                      supportsVision: picked.vision
                    })
                  }}
                  className={selectClass}
                >
                  <option value="" className={optionClass}>
                    请选择…
                  </option>
                  {models.map((model) => (
                    <option key={model.id} value={model.id} className={optionClass}>
                      {model.name}
                      {model.vision ? ' · 视觉' : ''}
                      {model.contextLimit ? ` · ${Math.round(model.contextLimit / 1000)}k` : ''}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {modelHint && <p className={`sm:col-span-2 text-[11px] ${theme.textSecondary}`}>{modelHint}</p>}
            <label className="sm:col-span-2 space-y-1">
              <span className={`text-xs ${theme.textSecondary}`}>Base URL（须 HTTPS，仅 localhost 允许 HTTP）</span>
              <input
                value={editing.baseUrl}
                onChange={(e) => setEditing({ ...editing, baseUrl: e.target.value })}
                placeholder="https://api.deepseek.com/v1"
                className={`${inputClass} font-mono`}
              />
            </label>
            <label className="space-y-1">
              <span className={`text-xs ${theme.textSecondary}`}>
                API Key{editing.id ? '（留空保持原有密钥）' : ''}
              </span>
              <input
                type="password"
                value={editing.apiKey ?? ''}
                onChange={(e) => setEditing({ ...editing, apiKey: e.target.value })}
                placeholder={editing.id ? '••••••••（留空不修改）' : 'sk-...'}
                className={`${inputClass} font-mono`}
              />
            </label>
            <label className="space-y-1">
              <span className={`text-xs ${theme.textSecondary}`}>超时（毫秒）</span>
              <input
                type="number"
                min={MIN_AI_TIMEOUT_MS}
                max={MAX_AI_TIMEOUT_MS}
                step={1000}
                placeholder={String(DEFAULT_AI_TIMEOUT_MS)}
                value={Number.isFinite(editing.timeoutMs) ? editing.timeoutMs : ''}
                onChange={(e) => {
                  const raw = e.target.value
                  const parsed = raw === '' ? undefined : Number(raw)
                  setEditing({
                    ...editing,
                    timeoutMs: parsed !== undefined && Number.isFinite(parsed) ? parsed : undefined
                  })
                }}
                className={`${inputClass} font-mono`}
              />
            </label>
          </div>

          <label className="flex items-center gap-2 text-xs cursor-pointer">
            <input
              type="checkbox"
              className="accent-emerald-500"
              checked={editing.supportsVision}
              onChange={(e) => setEditing({ ...editing, supportsVision: e.target.checked })}
            />
            <span className={theme.textPrimary}>支持图片输入（视觉理解，截图与图片将直接发给此模型）</span>
          </label>

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setEditing(null)}
              className={`px-3 py-1.5 text-xs rounded border ${theme.border} ${theme.textSecondary}`}
            >
              取消
            </button>
            <button
              type="button"
              disabled={busy === 'save'}
              onClick={() => void handleSave()}
              className="px-3 py-1.5 text-xs rounded bg-emerald-500 text-white hover:bg-emerald-600 disabled:opacity-50"
            >
              {busy === 'save' ? '保存中…' : '保存'}
            </button>
          </div>
        </div>
      )}

      {/* 已配置模型列表 */}
      {api?.aiServiceStatus && (
        <div className="space-y-2">
          {loading && !status ? (
            <div className={`text-xs py-4 text-center rounded-lg border border-dashed ${theme.border} ${theme.textSecondary}`}>
              正在加载 AI 服务配置…
            </div>
          ) : (status?.providers ?? []).length === 0 ? (
            <div className={`text-xs py-4 text-center rounded-lg border border-dashed ${theme.border} ${theme.textSecondary}`}>
              暂未配置 AI 模型。点击右上角「+ 添加模型」可一键载入 DeepSeek-V4.1-Flash 预设。
            </div>
          ) : (
            (status?.providers ?? []).map((p) => {
              const chatTest = testResults[`chat:${p.id}`]
              const visionTest = testResults[`vision:${p.id}`]
              return (
                <div key={p.id} className={`p-3 rounded-lg border space-y-2 ${theme.border}`}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className={`text-xs font-medium flex flex-wrap items-center gap-2 ${theme.textPrimary}`}>
                        <span className="truncate">{p.name}</span>
                        <span className="font-mono text-[11px] px-1.5 py-0.5 rounded bg-slate-500/10">{p.model}</span>
                        {p.supportsVision && (
                          <span className="text-[11px] px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-500">支持图片</span>
                        )}
                      </div>
                      <div className={`text-[11px] font-mono truncate ${theme.textSecondary}`}>
                        {p.baseUrl} · Key: {p.hasApiKey ? p.maskedApiKey : '无（本地服务）'}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        disabled={!!busy}
                        onClick={() => void runTest(p.id, 'chat')}
                        className={`px-2 py-1 text-[11px] rounded border disabled:opacity-50 ${theme.border} ${theme.textPrimary}`}
                      >
                        {busy === `chat:${p.id}` ? '测试中…' : '测试连接'}
                      </button>
                      {p.supportsVision && (
                        <button
                          type="button"
                          disabled={!!busy}
                          onClick={() => void runTest(p.id, 'vision')}
                          className={`px-2 py-1 text-[11px] rounded border disabled:opacity-50 ${theme.border} ${theme.textPrimary}`}
                        >
                          {busy === `vision:${p.id}` ? '测试中…' : '测试图片输入'}
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={!!busy}
                        onClick={() => startEdit(p)}
                        className={`px-2 py-1 text-[11px] rounded border disabled:opacity-50 ${theme.border} ${theme.textSecondary}`}
                      >
                        编辑
                      </button>
                      <button
                        type="button"
                        disabled={!!busy}
                        onClick={() => void handleDelete(p.id)}
                        className="px-2 py-1 text-[11px] rounded border border-rose-500/30 text-rose-500 disabled:opacity-50"
                      >
                        删除
                      </button>
                    </div>
                  </div>
                  {[
                    { key: 'chat', label: '连接测试', res: chatTest },
                    { key: 'vision', label: '图片输入测试', res: visionTest }
                  ].map(
                    ({ key, label, res }) =>
                      res && (
                        <div key={key} className={`text-[11px] ${res.ok ? 'text-emerald-500' : 'text-rose-500'}`}>
                          {label}：
                          {res.ok
                            ? `成功（${res.latencyMs}ms${res.replyPreview ? `，回复：${res.replyPreview}` : ''}）`
                            : res.error || '测试失败'}
                        </div>
                      )
                  )}
                </div>
              )
            })
          )}
        </div>
      )}

      {/* 用途分配 */}
      {status && (
        <div className={`pt-4 border-t grid grid-cols-1 md:grid-cols-3 gap-3 ${theme.border}`}>
          <label className="space-y-1">
            <span className={`text-xs ${theme.textSecondary}`}>对话模型（归类 / 总结 / 问答）</span>
            <select
              value={status.roles.chatProviderId ?? ''}
              disabled={!!busy}
              onChange={(e) => void handleRoleChange({ chatProviderId: e.target.value || null })}
              className={selectClass}
            >
              {status.providers.length === 0 && (
                <option value="" className={optionClass}>未选择</option>
              )}
              {status.providers.map((p) => (
                <option key={p.id} value={p.id} className={optionClass}>
                  {p.name} ({p.model})
                </option>
              ))}
            </select>
          </label>

          <label className="space-y-1">
            <span className={`text-xs ${theme.textSecondary}`}>图片模型（留空沿用对话模型）</span>
            <select
              value={status.roles.visionProviderId ?? ''}
              disabled={!!busy}
              onChange={(e) => void handleRoleChange({ visionProviderId: e.target.value || null })}
              className={selectClass}
            >
              <option value="" className={optionClass}>跟随对话模型</option>
              {visionProviders.map((p) => (
                <option key={p.id} value={p.id} className={optionClass}>
                  {p.name} ({p.model})
                </option>
              ))}
            </select>
          </label>

          <label className="space-y-1">
            <span className={`text-xs ${theme.textSecondary}`}>向量（Embedding）模式</span>
            <select
              value={status.roles.embeddingMode}
              disabled={!!busy}
              onChange={(e) =>
                void handleRoleChange({ embeddingMode: e.target.value as AiEmbeddingMode })
              }
              className={selectClass}
            >
              <option value="local" className={optionClass}>本地内置 ONNX（离线免安装）</option>
              <option value="ollama" className={optionClass}>本机 Ollama（GPU 加速 · 推荐）</option>
              <option value="remote" className={optionClass}>云端 OpenAI 兼容 /embeddings</option>
            </select>
          </label>

          {status.roles.embeddingMode === 'local' && (() => {
            const activeLocalId = status.roles.localEmbeddingModelId ?? DEFAULT_LOCAL_EMBEDDING_MODEL_ID
            const selectedOpt =
              LOCAL_EMBEDDING_MODEL_OPTIONS.find((item) => item.id === activeLocalId) ??
              LOCAL_EMBEDDING_MODEL_OPTIONS[0]
            const lowRam =
              selectedOpt.minRecommendedRamGb > 0 &&
              typeof status.systemTotalMemoryBytes === 'number' &&
              status.systemTotalMemoryBytes > 0 &&
              status.systemTotalMemoryBytes < selectedOpt.minRecommendedRamGb * 1024 * 1024 * 1024
            return (
              <div className="md:col-span-3 space-y-2">
                <label className="block space-y-1">
                  <span className={`text-xs ${theme.textSecondary}`}>
                    本地 ONNX 向量模型（切换后需在「知识库 → 设置」下载模型并重建索引）
                  </span>
                  <select
                    value={activeLocalId}
                    disabled={!!busy}
                    onChange={(e) =>
                      void handleRoleChange({ localEmbeddingModelId: e.target.value as LocalEmbeddingModelId })
                    }
                    className={selectClass}
                  >
                    {LOCAL_EMBEDDING_MODEL_OPTIONS.map((opt) => (
                      <option key={opt.id} value={opt.id} className={optionClass}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </label>
                <p className={`text-[11px] ${theme.textSecondary}`}>
                  {selectedOpt.description} · 上下文 {selectedOpt.maxTokens} token · 维度 {selectedOpt.dims}d
                </p>
                {lowRam && (
                  <div
                    role="note"
                    className="text-xs px-3 py-2 rounded-lg bg-amber-500/10 text-amber-500 border border-amber-500/30"
                  >
                    当前系统总内存不足 {selectedOpt.minRecommendedRamGb} GB，运行 1024 维大模型（约 {selectedOpt.approxSizeMb} MB）可能导致后台索引内存紧张，建议优先选用 bge-base-zh-v1.5 或本机 Ollama。
                  </div>
                )}
              </div>
            )
          })()}

          {status.roles.embeddingMode === 'ollama' && (() => {
            const installedModels = ollamaProbe?.models ?? []
            const embeddingModels = installedModels.filter((m) => m.isEmbedding)
            const otherModels = installedModels.filter((m) => !m.isEmbedding)
            const selectedInList = installedModels.some((m) => m.name === ollamaModelDraft)
            return (
              <div className={`md:col-span-3 p-3 rounded-lg border space-y-3 ${theme.subcardBg} ${theme.border}`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className={`text-xs font-medium ${theme.textPrimary}`}>本机 Ollama 向量配置</span>
                    {ollamaProbe && (
                      <span
                        className={`text-[10px] px-1.5 py-0.5 rounded ${
                          ollamaProbe.online
                            ? 'bg-emerald-500/10 text-emerald-500'
                            : 'bg-rose-500/10 text-rose-500'
                        }`}
                      >
                        {ollamaProbe.online ? '服务在线' : '未检测到服务'}
                      </span>
                    )}
                    <span className={`text-[10px] px-1.5 py-0.5 rounded bg-sky-500/10 text-sky-500`}>
                      纯本地计算 · 私密条目可向量化
                    </span>
                  </div>
                  <button
                    type="button"
                    disabled={ollamaProbing || !!busy}
                    onClick={() => void runProbeOllama(ollamaBaseUrlDraft)}
                    className={`px-2.5 py-1 text-[11px] rounded border disabled:opacity-50 ${theme.border} ${theme.textPrimary}`}
                  >
                    {ollamaProbing ? '检测中…' : '检测服务 / 刷新模型'}
                  </button>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                  <label className="space-y-1">
                    <span className={`text-[11px] ${theme.textSecondary}`}>本机地址（仅支持回环地址）</span>
                    <div className="flex gap-1.5">
                      <input
                        type="text"
                        value={ollamaBaseUrlDraft}
                        onChange={(e) => setOllamaBaseUrlDraft(e.target.value)}
                        placeholder={DEFAULT_OLLAMA_BASE_URL}
                        className={inputClass}
                      />
                      <button
                        type="button"
                        disabled={!!busy}
                        onClick={() => void handleRoleChange({ ollamaEmbeddingBaseUrl: ollamaBaseUrlDraft })}
                        className={`px-2.5 py-1 text-[11px] rounded border shrink-0 disabled:opacity-50 ${theme.border} ${theme.textPrimary}`}
                      >
                        保存地址
                      </button>
                    </div>
                  </label>

                  <label className="space-y-1">
                    <span className={`text-[11px] ${theme.textSecondary}`}>向量模型（已装列表或手填名称）</span>
                    <div className="flex gap-1.5">
                      {ollamaProbe?.online && installedModels.length > 0 ? (
                        <select
                          value={selectedInList ? ollamaModelDraft : '__custom__'}
                          disabled={!!busy}
                          onChange={(e) => {
                            const val = e.target.value
                            if (val === '__custom__') return
                            setOllamaModelDraft(val)
                            void handleRoleChange({
                              ollamaEmbeddingBaseUrl: ollamaBaseUrlDraft,
                              ollamaEmbeddingModel: val
                            })
                          }}
                          className={selectClass}
                        >
                          <option value="__custom__" className={optionClass}>
                            {ollamaModelDraft ? `自定义：${ollamaModelDraft}` : '请选择或手填模型…'}
                          </option>
                          {embeddingModels.length > 0 && (
                            <optgroup label="检测到的向量模型">
                              {embeddingModels.map((m) => (
                                <option key={m.name} value={m.name} className={optionClass}>
                                  {m.name}（{formatMb(m.sizeBytes)}）
                                </option>
                              ))}
                            </optgroup>
                          )}
                          {otherModels.length > 0 && (
                            <optgroup label="其他已安装模型">
                              {otherModels.map((m) => (
                                <option key={m.name} value={m.name} className={optionClass}>
                                  {m.name}（{formatMb(m.sizeBytes)}）
                                </option>
                              ))}
                            </optgroup>
                          )}
                        </select>
                      ) : (
                        <input
                          type="text"
                          value={ollamaModelDraft}
                          onChange={(e) => setOllamaModelDraft(e.target.value)}
                          placeholder="如 bge-m3 或 qwen3-embedding:0.6b"
                          className={inputClass}
                        />
                      )}
                    </div>
                  </label>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    value={ollamaModelDraft}
                    onChange={(e) => setOllamaModelDraft(e.target.value)}
                    placeholder="手填模型 ID（如 bge-m3 / qwen3-embedding:0.6b）"
                    className={`${inputClass} !w-64`}
                  />
                  <button
                    type="button"
                    disabled={!!busy || !ollamaModelDraft.trim()}
                    onClick={() =>
                      void handleRoleChange({
                        ollamaEmbeddingBaseUrl: ollamaBaseUrlDraft,
                        ollamaEmbeddingModel: ollamaModelDraft
                      })
                    }
                    className="px-2.5 py-1 text-[11px] rounded bg-emerald-500 text-white hover:bg-emerald-600 disabled:opacity-50"
                  >
                    应用模型
                  </button>
                  <button
                    type="button"
                    disabled={!!busy || !ollamaModelDraft.trim()}
                    onClick={() => void handleTestEmbedding('ollama')}
                    className={`px-2.5 py-1 text-[11px] rounded border disabled:opacity-50 ${theme.border} ${theme.textPrimary}`}
                  >
                    {busy === 'test-embedding:ollama' ? '测试中…' : '测试向量与 GPU'}
                  </button>
                  {ollamaProbe && !ollamaProbe.online && api?.openExternal && (
                    <button
                      type="button"
                      onClick={() => void api?.openExternal?.('https://ollama.com/download')}
                      className={`px-2.5 py-1 text-[11px] rounded border border-sky-500/40 text-sky-500`}
                    >
                      下载 Ollama (ollama.com)
                    </button>
                  )}
                </div>

                {ollamaProbe && !ollamaProbe.online && (
                  <div className="text-[11px] text-amber-500">
                    未检测到运行中的本机 Ollama 服务（{ollamaProbe.baseUrl}）
                    {ollamaProbe.error ? `：${ollamaProbe.error}` : ''}。安装并启动 Ollama 后点击「检测服务」。
                  </div>
                )}

                <div className="space-y-1.5 pt-1 border-t border-dashed border-zinc-500/20">
                  <div className={`text-[11px] ${theme.textSecondary}`}>
                    推荐向量模型（若未安装可一键复制命令在终端拉取）：
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-1.5">
                    {RECOMMENDED_OLLAMA_EMBEDDING_MODELS.map((rec) => {
                      const installed = ollamaProbe?.online && isOllamaModelInstalled(installedModels, rec.model)
                      return (
                        <div
                          key={rec.model}
                          className={`flex items-center justify-between gap-2 px-2 py-1.5 rounded border text-[11px] ${theme.border}`}
                        >
                          <div className="min-w-0 truncate">
                            <span className={`font-medium ${theme.textPrimary}`}>{rec.model}</span>
                            <span className={`ml-1.5 ${theme.textSecondary}`}>{rec.dims}d</span>
                            {installed && (
                              <span className="ml-1.5 text-[10px] px-1 py-0.5 rounded bg-emerald-500/10 text-emerald-500">
                                已安装
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-1 shrink-0">
                            {installed && (
                              <button
                                type="button"
                                disabled={!!busy}
                                onClick={() => {
                                  setOllamaModelDraft(rec.model)
                                  void handleRoleChange({
                                    ollamaEmbeddingBaseUrl: ollamaBaseUrlDraft,
                                    ollamaEmbeddingModel: rec.model
                                  })
                                }}
                                className="px-1.5 py-0.5 text-[10px] rounded bg-emerald-500/10 text-emerald-500 hover:bg-emerald-500/20"
                              >
                                选用
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => void handleCopyCommand(rec.pullCommand)}
                              className={`px-1.5 py-0.5 text-[10px] rounded border ${theme.border} ${theme.textSecondary} hover:${theme.textPrimary}`}
                            >
                              {copiedCmd === rec.pullCommand ? '已复制' : `复制 ${rec.pullCommand}`}
                            </button>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                </div>

                {embeddingTestResult && (
                  <div
                    className={`text-[11px] px-2.5 py-1.5 rounded border ${
                      embeddingTestResult.ok
                        ? 'border-emerald-500/30 bg-emerald-500/5 text-emerald-500'
                        : 'border-rose-500/30 bg-rose-500/5 text-rose-500'
                    }`}
                  >
                    {embeddingTestResult.ok ? (
                      <div className="flex flex-wrap items-center gap-2">
                        <span>
                          向量测试成功：{embeddingTestResult.latencyMs}ms · {embeddingTestResult.dims ?? '?'} 维
                          {embeddingTestResult.model ? `（${embeddingTestResult.model}）` : ''}
                        </span>
                        {embeddingTestResult.gpu && (() => {
                          const gpuLabel = formatGpuStatusLabel(embeddingTestResult.gpu)
                          return <span className={gpuLabel.cls}>· {gpuLabel.text}</span>
                        })()}
                      </div>
                    ) : (
                      <span>测试失败：{embeddingTestResult.error || '未知错误'}</span>
                    )}
                  </div>
                )}
              </div>
            )
          })()}

          {status.roles.embeddingMode === 'remote' && (
            <div className="md:col-span-3 space-y-2">
              <label className="block space-y-1">
                <span className={`text-xs ${theme.textSecondary}`}>云端 Embedding 模型配置（切换后需重建知识库索引）</span>
                <div className="flex gap-2">
                  <select
                    value={status.roles.remoteEmbeddingProviderId ?? ''}
                    disabled={!!busy}
                    onChange={(e) => void handleRoleChange({ remoteEmbeddingProviderId: e.target.value || null })}
                    className={selectClass}
                  >
                    <option value="" className={optionClass}>请选择支持 /embeddings 的配置</option>
                    {status.providers.map((p) => (
                      <option key={p.id} value={p.id} className={optionClass}>
                        {p.name} ({p.model})
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    disabled={!!busy || !status.roles.remoteEmbeddingProviderId}
                    onClick={() => void handleTestEmbedding('remote')}
                    className={`px-2.5 py-1 text-xs rounded border shrink-0 disabled:opacity-50 ${theme.border} ${theme.textPrimary}`}
                  >
                    {busy === 'test-embedding:remote' ? '测试中…' : '测试 Embedding'}
                  </button>
                </div>
              </label>
              {embeddingTestResult && (
                <div className={`text-[11px] ${embeddingTestResult.ok ? 'text-emerald-500' : 'text-rose-500'}`}>
                  {embeddingTestResult.ok
                    ? `Embedding 测试成功：${embeddingTestResult.latencyMs}ms · ${embeddingTestResult.dims ?? '?'} 维（${embeddingTestResult.model ?? ''}）`
                    : `Embedding 测试失败：${embeddingTestResult.error || '测试失败'}`}
                </div>
              )}
            </div>
          )}
          {status.roles.chatProviderId && !status.effectiveVisionProviderId && (
            <div
              role="note"
              className="md:col-span-3 text-xs px-3 py-2 rounded-lg bg-amber-500/10 text-amber-500 border border-amber-500/30"
            >
              当前对话模型不支持图片输入，且未单独指定图片模型；截图或图片将先进入「收件箱」标记为待处理（pending）。
            </div>
          )}
        </div>
      )}

      {/* 用量统计与日志 */}
      {status && (
        <div className={`pt-4 border-t space-y-2 ${theme.border}`}>
          <div className="flex items-center justify-between">
            <div className={`text-xs ${theme.textSecondary}`}>
              近期调用：{status.usageSummary.totalCalls} 次（成功 {status.usageSummary.successCalls}），累计 Token：
              <span className={`font-mono ml-1 ${theme.textPrimary}`}>
                {status.usageSummary.totalTokens.toLocaleString()}
              </span>
            </div>
            {status.recentUsage.length > 0 && (
              <button
                type="button"
                disabled={!!busy}
                onClick={() => void handleClearUsage()}
                className={`text-[11px] disabled:opacity-50 ${theme.textSecondary} hover:text-rose-500`}
              >
                清空记录
              </button>
            )}
          </div>
          {status.recentUsage.length > 0 && (
            <div className="max-h-36 overflow-y-auto space-y-1">
              {status.recentUsage.slice(0, 10).map((r) => (
                <div
                  key={r.id}
                  className={`text-[11px] flex items-center justify-between px-2 py-1 rounded border ${theme.border}`}
                >
                  <span className={theme.textPrimary}>
                    {PURPOSE_LABELS[r.purpose] ?? r.purpose} · <span className="font-mono">{r.model}</span>
                  </span>
                  <span className={r.success ? theme.textSecondary : 'text-rose-500'}>
                    {r.success ? `${r.totalTokens} tok · ${r.latencyMs}ms` : `失败(${r.errorKind ?? 'error'}) · ${r.latencyMs}ms`}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  )
}
