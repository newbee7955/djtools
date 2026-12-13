import React, { useEffect, useRef, useState } from 'react'
import type {
  KbConfigPatch,
  KbEntryTypeConfig,
  KbEntryTypeFieldDef,
  KbFileIngestMode,
  KbPrivacy,
  KbSpaceConfig,
  KbStatusResponse
} from '@doujiao/plugin-sdk'
import { formatBytes } from '../utils/format'

interface SettingsTabProps {
  status: KbStatusResponse | null
  busy: boolean
  downloadingPending: boolean
  onSelectDirectory: () => Promise<void>
  onOpenExistingDirectory: () => Promise<void>
  onUpdateConfig: (patch: KbConfigPatch) => Promise<boolean | void>
  onDownloadModel: () => Promise<void>
  onCancelModelDownload: () => Promise<void>
  onImportModel: (mode: 'zip' | 'directory') => Promise<void>
  onPauseIndex: () => Promise<void>
  onResumeIndex: () => Promise<void>
  onRebuildIndex: () => Promise<void>
}

const INVALID_SPACE_RE =
  /[\\/:*?"<>|\u0000-\u001f]|^[. ]|[. ]$|^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i
const ENTRY_TYPE_ID_RE = /^[a-z][a-z0-9_-]{1,31}$/
const FIELD_KEY_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,31}$/
const BUILTIN_TYPE_IDS = new Set(['problem', 'knowledge', 'reference', 'journal', 'idea'])
const MAX_ENTRY_TYPES = 30
const MAX_ENTRY_TYPE_FIELDS = 8

interface FieldDraft {
  uid: number
  key: string
  label: string
  kind: 'text' | 'list'
  keyTouched: boolean
}

function makeDefaultFieldKey(index: number, usedKeys: Set<string>): string {
  let n = index + 1
  while (usedKeys.has(`field_${n}`)) {
    n += 1
  }
  return `field_${n}`
}

// 暴力检索规模水位：块数或向量内存接近上限时提示考虑 HNSW/IVF 或拆分知识库
const VECTOR_SCALE_CHUNK_WARN = 40000
const VECTOR_SCALE_BYTES_WARN = 150 * 1024 * 1024

function isVectorScaleHot(index: { chunkCount?: number; vectorBytes?: number }): boolean {
  return (index.chunkCount ?? 0) >= VECTOR_SCALE_CHUNK_WARN || (index.vectorBytes ?? 0) >= VECTOR_SCALE_BYTES_WARN
}

const INDEX_STATE_LABELS: Record<string, { label: string; cls: string }> = {
  idle: { label: '空闲就绪', cls: 'kb-badge-ok' },
  scanning: { label: '扫描文件中', cls: 'kb-badge-info' },
  indexing: { label: '正在构建索引', cls: 'kb-badge-info' },
  paused: { label: '已暂停', cls: 'kb-badge-warn' },
  error: { label: '索引异常', cls: 'kb-badge-danger' }
}

export function SettingsTab({
  status,
  busy,
  downloadingPending,
  onSelectDirectory,
  onOpenExistingDirectory,
  onUpdateConfig,
  onDownloadModel,
  onCancelModelDownload,
  onImportModel,
  onPauseIndex,
  onResumeIndex,
  onRebuildIndex
}: SettingsTabProps) {
  const config = status?.config
  const index = status?.index
  const model = status?.model

  const [newSpaceName, setNewSpaceName] = useState('')
  const [newSpacePrivacy, setNewSpacePrivacy] = useState<KbPrivacy>('normal')
  const [spaceError, setSpaceError] = useState<string | null>(null)

  // Custom entry type editor state
  const fieldUidRef = useRef(1)
  const [typeEditorOpen, setTypeEditorOpen] = useState(false)
  const [editingTypeId, setEditingTypeId] = useState<string | null>(null)
  const [typeLabel, setTypeLabel] = useState('')
  const [typeIdInput, setTypeIdInput] = useState('')
  const [typeDesc, setTypeDesc] = useState('')
  const [typeFields, setTypeFields] = useState<FieldDraft[]>([])
  const [typeError, setTypeError] = useState<string | null>(null)
  const [confirmDeleteTypeId, setConfirmDeleteTypeId] = useState<string | null>(null)

  const [clipboardShortcut, setClipboardShortcut] = useState('')
  const [screenshotShortcut, setScreenshotShortcut] = useState('')
  const [maxAttachmentMb, setMaxAttachmentMb] = useState('20')
  const [thresholdError, setThresholdError] = useState<string | null>(null)

  const cfgRootDir = config?.rootDir
  const cfgEntryTypes = config?.entryTypes
  const cfgClipboardShortcut = config?.clipboardShortcut
  const cfgScreenshotShortcut = config?.screenshotShortcut
  const cfgMaxAttachmentBytes = config?.maxAttachmentBytes

  useEffect(() => {
    setConfirmDeleteTypeId(null)
    if (editingTypeId && cfgEntryTypes && !cfgEntryTypes.some((t) => t.id === editingTypeId)) {
      setTypeEditorOpen(false)
      setEditingTypeId(null)
      setTypeError(null)
    }
  }, [cfgRootDir, cfgEntryTypes, editingTypeId])

  useEffect(() => {
    if (cfgClipboardShortcut === undefined) return
    setClipboardShortcut(cfgClipboardShortcut)
  }, [cfgClipboardShortcut])

  useEffect(() => {
    if (cfgScreenshotShortcut === undefined) return
    setScreenshotShortcut(cfgScreenshotShortcut)
  }, [cfgScreenshotShortcut])

  useEffect(() => {
    if (cfgMaxAttachmentBytes === undefined) return
    setMaxAttachmentMb(String(Number((cfgMaxAttachmentBytes / (1024 * 1024)).toFixed(2))))
    setThresholdError(null)
  }, [cfgMaxAttachmentBytes])

  if (!status || !config || !index || !model) {
    return (
      <div className="kb-card kb-empty">正在加载知识库配置与索引状态…</div>
    )
  }

  const handleAddSpace = async () => {
    const trimmed = newSpaceName.trim()
    setSpaceError(null)
    if (!trimmed) {
      setSpaceError('空间名称不能为空')
      return
    }
    if (trimmed.length > 40 || INVALID_SPACE_RE.test(trimmed)) {
      setSpaceError('空间名称包含非法字符或格式无效')
      return
    }
    if (trimmed === '收件箱' || /^assets$/i.test(trimmed)) {
      setSpaceError(`「${trimmed}」为系统保留目录，不能作为用户空间`)
      return
    }
    if (config.spaces.some((s) => s.name === trimmed)) {
      setSpaceError(`空间「${trimmed}」已存在`)
      return
    }
    const nextSpaces: KbSpaceConfig[] = [
      ...config.spaces,
      { name: trimmed, defaultPrivacy: newSpacePrivacy }
    ]
    const ok = await onUpdateConfig({ spaces: nextSpaces })
    if (ok !== false) {
      setNewSpaceName('')
    }
  }

  const handleToggleSpacePrivacy = async (targetName: string) => {
    const nextSpaces = config.spaces.map((s) =>
      s.name === targetName
        ? { ...s, defaultPrivacy: (s.defaultPrivacy === 'private' ? 'normal' : 'private') as KbPrivacy }
        : s
    )
    await onUpdateConfig({ spaces: nextSpaces })
  }

  const handleDeleteSpace = async (targetName: string) => {
    if (config.spaces.length <= 1) {
      setSpaceError('至少需要保留一个知识库空间')
      return
    }
    setSpaceError(null)
    const nextSpaces = config.spaces.filter((s) => s.name !== targetName)
    await onUpdateConfig({ spaces: nextSpaces })
  }

  const handleSaveShortcuts = async () => {
    await onUpdateConfig({
      clipboardShortcut: clipboardShortcut.trim(),
      screenshotShortcut: screenshotShortcut.trim()
    })
  }

  const handleSaveAttachmentThreshold = async () => {
    const trimmed = maxAttachmentMb.trim()
    if (trimmed === '') {
      setThresholdError('大文件阈值不能为空，请输入大于 0 的数字（MB）')
      return
    }
    const mb = Number(trimmed)
    if (!Number.isFinite(mb) || mb <= 0) {
      setThresholdError('大文件阈值必须为大于 0 的有效数字（MB）')
      return
    }
    if (mb > 1024) {
      setThresholdError('大文件阈值不能超过 1024 MB')
      return
    }
    setThresholdError(null)
    await onUpdateConfig({ maxAttachmentBytes: Math.round(mb * 1024 * 1024) })
  }

  const entryTypes = config.entryTypes ?? []

  const openCreateTypeEditor = () => {
    const uid = fieldUidRef.current++
    setEditingTypeId(null)
    setTypeLabel('')
    setTypeIdInput('')
    setTypeDesc('')
    setTypeFields([{ uid, key: '', label: '', kind: 'text', keyTouched: false }])
    setTypeError(null)
    setConfirmDeleteTypeId(null)
    setTypeEditorOpen(true)
  }

  const openEditTypeEditor = (item: KbEntryTypeConfig) => {
    setEditingTypeId(item.id)
    setTypeLabel(item.label)
    setTypeIdInput(item.id)
    setTypeDesc(item.description ?? '')
    setTypeFields(
      item.fields.map((f) => ({
        uid: fieldUidRef.current++,
        key: f.key,
        label: f.label,
        kind: f.kind,
        keyTouched: true
      }))
    )
    setTypeError(null)
    setConfirmDeleteTypeId(null)
    setTypeEditorOpen(true)
  }

  const closeTypeEditor = () => {
    setTypeEditorOpen(false)
    setEditingTypeId(null)
    setTypeError(null)
  }

  const handleAddFieldRow = () => {
    if (typeFields.length >= MAX_ENTRY_TYPE_FIELDS) return
    const uid = fieldUidRef.current++
    setTypeFields((prev) => [...prev, { uid, key: '', label: '', kind: 'text', keyTouched: false }])
    setTypeError(null)
  }

  const handleRemoveFieldRow = (uid: number) => {
    if (typeFields.length <= 1) return
    setTypeFields((prev) => prev.filter((f) => f.uid !== uid))
    setTypeError(null)
  }

  const handleFieldLabelChange = (uid: number, nextLabel: string) => {
    setTypeFields((prev) => {
      const usedKeys = new Set(
        prev.filter((item) => item.uid !== uid && item.key.trim()).map((item) => item.key.trim())
      )
      return prev.map((item, idx) => {
        if (item.uid !== uid) return item
        let nextKey = item.key
        if (!item.keyTouched && !item.key.trim() && nextLabel.trim()) {
          nextKey = makeDefaultFieldKey(idx, usedKeys)
        }
        return { ...item, label: nextLabel, key: nextKey }
      })
    })
    setTypeError(null)
  }

  const handleFieldKeyChange = (uid: number, nextKey: string) => {
    setTypeFields((prev) =>
      prev.map((item) =>
        item.uid === uid ? { ...item, key: nextKey, keyTouched: true } : item
      )
    )
    setTypeError(null)
  }

  const handleFieldKindChange = (uid: number, nextKind: 'text' | 'list') => {
    setTypeFields((prev) =>
      prev.map((item) => (item.uid === uid ? { ...item, kind: nextKind } : item))
    )
  }

  const handleSaveEntryType = async () => {
    const trimmedLabel = typeLabel.trim()
    const trimmedId = (editingTypeId ?? typeIdInput).trim().toLowerCase()
    const trimmedDesc = typeDesc.trim()

    if (!trimmedLabel) {
      setTypeError('类型中文名称不能为空')
      return
    }
    if (trimmedLabel.length > 24) {
      setTypeError('类型中文名称不能超过 24 个字符')
      return
    }
    if (!ENTRY_TYPE_ID_RE.test(trimmedId)) {
      setTypeError('类型标识须以小写英文字母开头，仅含小写字母、数字、_ 或 -，长度 2~32 位（如 meeting、decision）')
      return
    }
    if (!editingTypeId && entryTypes.some((t) => t.id === trimmedId)) {
      setTypeError(`类型标识「${trimmedId}」已存在，请更换其他标识`)
      return
    }
    if (!editingTypeId && entryTypes.length >= MAX_ENTRY_TYPES) {
      setTypeError(`条目类型总数不能超过 ${MAX_ENTRY_TYPES} 个`)
      return
    }
    if (trimmedDesc.length > 120) {
      setTypeError('简要说明不能超过 120 个字符')
      return
    }
    if (typeFields.length < 1 || typeFields.length > MAX_ENTRY_TYPE_FIELDS) {
      setTypeError(`模板小节数量需为 1 ~ ${MAX_ENTRY_TYPE_FIELDS} 个`)
      return
    }

    const usedKeys = new Set<string>()
    for (const f of typeFields) {
      const explicitKey = f.key.trim()
      if (explicitKey) {
        usedKeys.add(explicitKey)
      }
    }

    const normalizedFields: KbEntryTypeFieldDef[] = []
    const seenKeys = new Set<string>()
    for (let i = 0; i < typeFields.length; i++) {
      const f = typeFields[i]
      const fLabel = f.label.trim()
      if (!fLabel) {
        setTypeError(`第 ${i + 1} 个小节的标题不能为空`)
        return
      }
      if (fLabel.length > 24) {
        setTypeError(`第 ${i + 1} 个小节标题「${fLabel}」不能超过 24 个字符`)
        return
      }
      let fKey = f.key.trim()
      if (!fKey) {
        fKey = makeDefaultFieldKey(i, usedKeys)
        usedKeys.add(fKey)
      }
      if (!FIELD_KEY_RE.test(fKey)) {
        setTypeError(`第 ${i + 1} 个小节的字段键名「${fKey}」格式无效（须以英文字母开头，仅含字母/数字/_，最多 32 位）`)
        return
      }
      if (seenKeys.has(fKey)) {
        setTypeError(`字段键名「${fKey}」重复，请修改为唯一键名`)
        return
      }
      seenKeys.add(fKey)
      normalizedFields.push({ key: fKey, label: fLabel, kind: f.kind })
    }

    const nextItem: KbEntryTypeConfig = {
      id: trimmedId,
      label: trimmedLabel,
      ...(trimmedDesc ? { description: trimmedDesc } : {}),
      builtin: BUILTIN_TYPE_IDS.has(trimmedId),
      fields: normalizedFields
    }

    const nextTypes = editingTypeId
      ? entryTypes.map((t) => (t.id === editingTypeId ? nextItem : t))
      : [...entryTypes, nextItem]

    setTypeError(null)
    const ok = await onUpdateConfig({ entryTypes: nextTypes })
    if (ok !== false) {
      closeTypeEditor()
    }
  }

  const handleDeleteEntryType = async (targetId: string) => {
    if (BUILTIN_TYPE_IDS.has(targetId)) return
    const nextTypes = entryTypes.filter((t) => t.id !== targetId)
    setConfirmDeleteTypeId(null)
    if (editingTypeId === targetId) {
      closeTypeEditor()
    }
    await onUpdateConfig({ entryTypes: nextTypes })
  }

  const indexMeta = INDEX_STATE_LABELS[index.state] ?? { label: index.state, cls: 'kb-badge-muted' }
  const modelPct = Math.max(0, Math.min(100, Math.round(model.progress * 100)))
  const modelDownloading = downloadingPending || model.state === 'downloading'

  return (
    <div>
      {/* 1. 知识库存储目录 */}
      <div className="kb-card">
        <h2>知识库目录</h2>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="kb-code-box flex-1 min-w-[260px]">{config.rootDir}</div>
          <div className="flex flex-wrap items-center gap-2">
            <button className="kb-btn" disabled={busy} onClick={() => void onSelectDirectory()}>
              切换目录
            </button>
            <button className="kb-btn" disabled={busy} onClick={() => void onOpenExistingDirectory()}>
              打开已有知识库
            </button>
          </div>
        </div>
        <p className="mt-2 mb-0 text-xs" style={{ color: 'var(--kb-text-muted)' }}>
          知识库以纯本地 Markdown + 附件目录形式存储；切换或打开目录会自动同步索引工作进程。
        </p>
      </div>

      {status.cloudSyncWarning && (
        <div className="kb-banner kb-banner-warn" role="alert">
          <div className="min-w-0 flex-1">
            <div className="text-xs font-semibold" style={{ color: 'var(--kb-amber)' }}>
              ⚠️ 云盘同步目录风险提醒
            </div>
            <div className="mt-1 text-xs leading-relaxed" style={{ color: 'var(--kb-text)' }}>
              {status.cloudSyncWarning}
            </div>
            <div className="mt-1 text-[11px]" style={{ color: 'var(--kb-text-muted)' }}>
              建议避免多台设备同时打开并写入同一云盘知识库；若索引损坏，重启或触发重建时会自动依据本地 Markdown 重建，不会丢失正文。
            </div>
          </div>
        </div>
      )}

      {/* 知识库迁移指南 */}
      <div className="kb-card">
        <h2>知识库迁移指南</h2>
        <ol className="kb-guide-steps">
          <li className="kb-guide-step">
            <span className="kb-guide-step-num">1</span>
            <div className="min-w-0 flex-1 text-xs leading-relaxed" style={{ color: 'var(--kb-text-secondary)' }}>
              <strong style={{ color: 'var(--kb-text-heading)' }}>导出设置与 AI Key：</strong>
              在豆角主界面左侧进入「应用设置 → 全局配置备份与迁移」，勾选「📚 知识库设置」与「🤖 AI 服务配置」导出加密备份文件。
            </div>
          </li>
          <li className="kb-guide-step">
            <span className="kb-guide-step-num">2</span>
            <div className="min-w-0 flex-1 text-xs leading-relaxed" style={{ color: 'var(--kb-text-secondary)' }}>
              <strong style={{ color: 'var(--kb-text-heading)' }}>复制知识库目录：</strong>
              将上方整个知识库文件夹（含 Markdown 笔记、<code className="kb-md-inline-code">assets/</code> 附件和{' '}
              <code className="kb-md-inline-code">.kb/</code> 索引）拷贝到新路径或新电脑。
            </div>
          </li>
          <li className="kb-guide-step">
            <span className="kb-guide-step-num">3</span>
            <div className="min-w-0 flex-1 text-xs leading-relaxed" style={{ color: 'var(--kb-text-secondary)' }}>
              <strong style={{ color: 'var(--kb-text-heading)' }}>新机恢复并复用索引：</strong>
              在新机导入配置备份，再点击上方「打开已有知识库」选择拷贝的目录即可直接复用索引（无需重新向量化）；若引用源文件也更换了目录，到「收录记录 → 选择新根目录批量修复失效引用」按大小与 SHA-256 一键恢复。
            </div>
          </li>
        </ol>
      </div>

      {/* 2. 空间管理 */}
      <div className="kb-card">
        <h2>空间管理</h2>
        <div className="flex flex-col gap-2">
          {config.spaces.map((sp) => (
            <div key={sp.name} className="kb-row flex flex-wrap items-center justify-between gap-2 !py-2.5">
              <div className="flex items-center gap-2.5">
                <span className="text-sm font-semibold" style={{ color: 'var(--kb-text-heading)' }}>
                  {sp.name}
                </span>
                <span className={`kb-badge ${sp.defaultPrivacy === 'private' ? 'kb-badge-purple' : 'kb-badge-muted'}`}>
                  默认：{sp.defaultPrivacy === 'private' ? '私密' : '普通'}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  className="kb-btn kb-btn-sm"
                  disabled={busy}
                  onClick={() => void handleToggleSpacePrivacy(sp.name)}
                >
                  设为{sp.defaultPrivacy === 'private' ? '普通' : '私密'}
                </button>
                <button
                  className="kb-btn kb-btn-sm kb-btn-danger"
                  disabled={busy || config.spaces.length <= 1}
                  onClick={() => void handleDeleteSpace(sp.name)}
                >
                  删除
                </button>
              </div>
            </div>
          ))}
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2">
          <input
            type="text"
            className="kb-input w-48"
            placeholder="新空间名称（如 学习）"
            value={newSpaceName}
            onChange={(e) => {
              setNewSpaceName(e.target.value)
              setSpaceError(null)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void handleAddSpace()
            }}
          />
          <select
            className="kb-select"
            value={newSpacePrivacy}
            onChange={(e) => setNewSpacePrivacy(e.target.value as KbPrivacy)}
          >
            <option value="normal">默认普通</option>
            <option value="private">默认私密</option>
          </select>
          <button className="kb-btn kb-btn-primary" disabled={busy} onClick={() => void handleAddSpace()}>
            添加空间
          </button>
        </div>
        {spaceError && (
          <div className="mt-2 text-xs" style={{ color: 'var(--kb-red)' }}>
            {spaceError}
          </div>
        )}
      </div>

      {/* 2.5 条目类型与模板 */}
      <div className="kb-card">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h2 className="!mb-0">条目类型与模板</h2>
            <span className="kb-badge kb-badge-muted">{entryTypes.length} 种类型</span>
          </div>
          {!typeEditorOpen && (
            <button
              type="button"
              className="kb-btn kb-btn-sm kb-btn-primary"
              disabled={busy || entryTypes.length >= MAX_ENTRY_TYPES}
              onClick={openCreateTypeEditor}
            >
              + 新建自定义类型
            </button>
          )}
        </div>

        <p className="mt-0 mb-3 text-xs leading-relaxed" style={{ color: 'var(--kb-text-muted)' }}>
          AI 收录时会自动匹配以下类型并按模板结构化输出；若内容明显属于未覆盖的高频结构，AI 会在确认卡片中建议新建类型，经你勾选采纳后自动加入此处。
        </p>

        {/* 已有类型列表 */}
        <div className="flex flex-col gap-2">
          {entryTypes.map((item) => {
            const isBuiltin = Boolean(item.builtin) || BUILTIN_TYPE_IDS.has(item.id)
            const isConfirmingDel = confirmDeleteTypeId === item.id
            return (
              <div key={item.id} className="kb-row kb-type-card !py-2.5">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold" style={{ color: 'var(--kb-text-heading)' }}>
                        {item.label}
                      </span>
                      <code className="kb-md-inline-code !text-[11px]">{item.id}</code>
                      <span className={`kb-badge ${isBuiltin ? 'kb-badge-info' : 'kb-badge-purple'}`}>
                        {isBuiltin ? '内置' : '自定义'}
                      </span>
                    </div>

                    {item.description && (
                      <div className="mt-1 text-xs" style={{ color: 'var(--kb-text-muted)' }}>
                        {item.description}
                      </div>
                    )}

                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      {item.fields.map((f) => (
                        <span key={f.key} className="kb-type-field-chip" title={`字段键名：${f.key}`}>
                          <span>{f.label}</span>
                          <span className="kb-type-field-kind">· {f.kind === 'list' ? '列表' : '文本'}</span>
                        </span>
                      ))}
                    </div>
                  </div>

                  {!isBuiltin && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        className="kb-btn kb-btn-sm"
                        disabled={busy}
                        onClick={() => openEditTypeEditor(item)}
                      >
                        编辑
                      </button>
                      {isConfirmingDel ? (
                        <>
                          <button
                            type="button"
                            className="kb-btn kb-btn-sm kb-btn-danger"
                            disabled={busy}
                            onClick={() => void handleDeleteEntryType(item.id)}
                          >
                            确认删除
                          </button>
                          <button
                            type="button"
                            className="kb-btn kb-btn-sm"
                            disabled={busy}
                            onClick={() => setConfirmDeleteTypeId(null)}
                          >
                            取消
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="kb-btn kb-btn-sm kb-btn-danger"
                          disabled={busy}
                          onClick={() => setConfirmDeleteTypeId(item.id)}
                        >
                          删除
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )
          })}
        </div>

        {/* 内联新建 / 编辑自定义类型表单 */}
        {typeEditorOpen && (
          <div className="kb-type-editor mt-3">
            <div className="mb-3 flex items-center justify-between gap-2">
              <span className="text-xs font-bold" style={{ color: 'var(--kb-text-heading)' }}>
                {editingTypeId ? `编辑自定义类型：${editingTypeId}` : '新建自定义类型'}
              </span>
              <button type="button" className="kb-btn kb-btn-sm" disabled={busy} onClick={closeTypeEditor}>
                取消
              </button>
            </div>

            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-semibold" style={{ color: 'var(--kb-text-secondary)' }}>
                  类型中文名称 <span style={{ color: 'var(--kb-red)' }}>*</span>
                </label>
                <input
                  type="text"
                  maxLength={24}
                  className="kb-input w-full"
                  placeholder="例如：会议纪要、架构决策、代码片段"
                  value={typeLabel}
                  disabled={busy}
                  onChange={(e) => {
                    setTypeLabel(e.target.value)
                    setTypeError(null)
                  }}
                />
              </div>

              <div>
                <label className="mb-1 block text-xs font-semibold" style={{ color: 'var(--kb-text-secondary)' }}>
                  类型标识（英文 slug） <span style={{ color: 'var(--kb-red)' }}>*</span>
                </label>
                <input
                  type="text"
                  maxLength={32}
                  className="kb-input w-full font-mono"
                  placeholder="如 meeting、decision、snippet"
                  value={typeIdInput}
                  disabled={busy || Boolean(editingTypeId)}
                  onChange={(e) => {
                    setTypeIdInput(e.target.value.toLowerCase())
                    setTypeError(null)
                  }}
                />
                {editingTypeId && (
                  <div className="mt-1 text-[11px]" style={{ color: 'var(--kb-text-subtle)' }}>
                    编辑已有类型时标识不可修改，避免影响已收录条目
                  </div>
                )}
              </div>
            </div>

            <div className="mt-3">
              <label className="mb-1 block text-xs font-semibold" style={{ color: 'var(--kb-text-secondary)' }}>
                简要说明（选填，供 AI 匹配类型时参考）
              </label>
              <input
                type="text"
                maxLength={120}
                className="kb-input w-full"
                placeholder="例如：记录会议参会人、核心议题、最终决议与待办行动项"
                value={typeDesc}
                disabled={busy}
                onChange={(e) => {
                  setTypeDesc(e.target.value)
                  setTypeError(null)
                }}
              />
            </div>

            <div className="mt-3">
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="text-xs font-semibold" style={{ color: 'var(--kb-text-secondary)' }}>
                  模板小节列表（{typeFields.length} / {MAX_ENTRY_TYPE_FIELDS}）
                </span>
                <button
                  type="button"
                  className="kb-btn kb-btn-sm"
                  disabled={busy || typeFields.length >= MAX_ENTRY_TYPE_FIELDS}
                  onClick={handleAddFieldRow}
                >
                  + 添加小节
                </button>
              </div>

              <div className="flex flex-col gap-2">
                {typeFields.map((field, idx) => (
                  <div key={field.uid} className="flex flex-wrap items-center gap-2">
                    <span className="w-5 text-center font-mono text-[11px]" style={{ color: 'var(--kb-text-subtle)' }}>
                      {idx + 1}
                    </span>
                    <input
                      type="text"
                      maxLength={24}
                      className="kb-input min-w-[140px] flex-1"
                      placeholder="小节标题（如 参会人员 / 决议）"
                      value={field.label}
                      disabled={busy}
                      onChange={(e) => handleFieldLabelChange(field.uid, e.target.value)}
                    />
                    <input
                      type="text"
                      maxLength={32}
                      className="kb-input w-36 font-mono"
                      placeholder={`键名（如 field_${idx + 1}）`}
                      value={field.key}
                      disabled={busy}
                      onChange={(e) => handleFieldKeyChange(field.uid, e.target.value)}
                    />
                    <select
                      className="kb-select w-24"
                      value={field.kind}
                      disabled={busy}
                      onChange={(e) => handleFieldKindChange(field.uid, e.target.value as 'text' | 'list')}
                    >
                      <option value="text">文本</option>
                      <option value="list">列表</option>
                    </select>
                    <button
                      type="button"
                      className="kb-btn kb-btn-sm kb-btn-danger"
                      disabled={busy || typeFields.length <= 1}
                      onClick={() => handleRemoveFieldRow(field.uid)}
                    >
                      删除
                    </button>
                  </div>
                ))}
              </div>
              <div className="mt-1.5 text-[11px]" style={{ color: 'var(--kb-text-subtle)' }}>
                提示：输入小节标题后如未手动填写键名，将自动生成默认安全键名（如 field_1）。
              </div>
            </div>

            {typeError && (
              <div className="mt-3 text-xs" style={{ color: 'var(--kb-red)' }}>
                {typeError}
              </div>
            )}

            <div className="mt-3 flex items-center justify-end gap-2">
              <button type="button" className="kb-btn kb-btn-sm" disabled={busy} onClick={closeTypeEditor}>
                取消
              </button>
              <button
                type="button"
                className="kb-btn kb-btn-sm kb-btn-primary"
                disabled={busy}
                onClick={() => void handleSaveEntryType()}
              >
                保存类型
              </button>
            </div>
          </div>
        )}
      </div>

      {/* 3. 收录快捷键、阈值与开关 */}
      <div className="kb-card">
        <h2>收录配置与全局快捷键</h2>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <div className="kb-row">
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="text-xs font-semibold" style={{ color: 'var(--kb-text-secondary)' }}>
                剪贴板收录快捷键
              </span>
              <span className={`kb-badge ${status.shortcuts.clipboardOk ? 'kb-badge-ok' : 'kb-badge-warn'}`}>
                {status.shortcuts.clipboardOk ? '已注册' : '未注册或冲突'}
              </span>
            </div>
            <input
              type="text"
              className="kb-input w-full font-mono"
              value={clipboardShortcut}
              onChange={(e) => setClipboardShortcut(e.target.value)}
              placeholder="CommandOrControl+Alt+K"
            />
          </div>

          <div className="kb-row">
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="text-xs font-semibold" style={{ color: 'var(--kb-text-secondary)' }}>
                截图收录快捷键
              </span>
              <span className={`kb-badge ${status.shortcuts.screenshotOk ? 'kb-badge-ok' : 'kb-badge-warn'}`}>
                {status.shortcuts.screenshotOk ? '已注册' : '未注册或冲突'}
              </span>
            </div>
            <input
              type="text"
              className="kb-input w-full font-mono"
              value={screenshotShortcut}
              onChange={(e) => setScreenshotShortcut(e.target.value)}
              placeholder="CommandOrControl+Alt+Shift+K"
            />
          </div>
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 text-xs">
              <span style={{ color: 'var(--kb-text-secondary)' }}>大文件附件复制阈值 (MB)：</span>
              <input
                type="number"
                min={1}
                className="kb-input w-24"
                value={maxAttachmentMb}
                onChange={(e) => {
                  setMaxAttachmentMb(e.target.value)
                  setThresholdError(null)
                }}
              />
              <button className="kb-btn kb-btn-sm" disabled={busy} onClick={() => void handleSaveAttachmentThreshold()}>
                保存阈值
              </button>
            </div>
            {thresholdError && (
              <div className="mt-1 text-xs" style={{ color: 'var(--kb-red)' }}>
                {thresholdError}
              </div>
            )}
          </div>

          <button className="kb-btn kb-btn-sm kb-btn-primary" disabled={busy} onClick={() => void handleSaveShortcuts()}>
            保存快捷键
          </button>
        </div>

        <div className="mt-4 flex flex-col gap-3 border-t pt-3.5" style={{ borderColor: 'var(--kb-border)' }}>
          {/* 文件默认收录方式 */}
          <div>
            <div className="mb-1.5 text-xs font-semibold" style={{ color: 'var(--kb-text-heading)' }}>
              文件默认收录方式
            </div>
            <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
              {(
                [
                  {
                    value: 'link' as KbFileIngestMode,
                    title: '引用源文件（默认）',
                    desc: '不复制文档进知识库，记录原路径与校验值，源文件修改后可检测并一键同步'
                  },
                  {
                    value: 'copy' as KbFileIngestMode,
                    title: '归档副本到知识库 assets/',
                    desc: '≤ 附件阈值时复制副本进知识库目录，适合临时下载目录中的文件留档'
                  }
                ] as const
              ).map((opt) => {
                const selected = (config.fileIngestMode ?? 'link') === opt.value
                return (
                  <label
                    key={opt.value}
                    className={`kb-radio-card ${selected ? 'active' : ''}`}
                  >
                    <input
                      type="radio"
                      name="kb-file-ingest-mode"
                      value={opt.value}
                      checked={selected}
                      disabled={busy}
                      onChange={() => void onUpdateConfig({ fileIngestMode: opt.value })}
                      className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-sky-500"
                    />
                    <div className="min-w-0">
                      <div className="text-xs font-semibold" style={{ color: 'var(--kb-text-heading)' }}>
                        {opt.title}
                      </div>
                      <div className="mt-0.5 text-[11px] leading-relaxed" style={{ color: 'var(--kb-text-muted)' }}>
                        {opt.desc}
                      </div>
                    </div>
                  </label>
                )
              })}
            </div>
            <div className="mt-1.5 text-[11px]" style={{ color: 'var(--kb-text-subtle)' }}>
              说明：截图与剪贴板图片无持久源路径，始终自动归档原图到知识库 assets/ 目录；本地文件收录时也可在确认卡片中临时切换。
            </div>
          </div>

          <label className="flex cursor-pointer items-center justify-between gap-3 border-t pt-3" style={{ borderColor: 'var(--kb-border)' }}>
            <div>
              <div className="text-xs font-semibold" style={{ color: 'var(--kb-text-heading)' }}>
                启用 AI 自动归类与摘要
              </div>
              <div className="text-[11px]" style={{ color: 'var(--kb-text-muted)' }}>
                当前全局对话模型：{status.aiConfigured ? '已配置' : '未配置'} · 视觉模型：
                {status.visionConfigured ? '已配置' : '未配置'}（私密条目及敏感密钥不发送云端）
              </div>
            </div>
            <input
              type="checkbox"
              checked={config.aiEnabled}
              disabled={busy}
              onChange={(e) => void onUpdateConfig({ aiEnabled: e.target.checked })}
              className="h-4 w-4 accent-sky-500"
            />
          </label>

          <label className="flex cursor-pointer items-center justify-between gap-3">
            <div>
              <div className="text-xs font-semibold" style={{ color: 'var(--kb-text-heading)' }}>
                Windows 资源管理器右键菜单「收录到豆角知识库」
              </div>
              <div className="text-[11px]" style={{ color: 'var(--kb-text-muted)' }}>
                写入当前用户注册表 HKCU，无需管理员权限即可快速右键收录单个/批量文件或整个文件夹。
              </div>
            </div>
            <input
              type="checkbox"
              checked={config.contextMenuEnabled}
              disabled={busy}
              onChange={(e) => void onUpdateConfig({ contextMenuEnabled: e.target.checked })}
              className="h-4 w-4 accent-sky-500"
            />
          </label>
        </div>
      </div>

      {/* 4. 向量模型 */}
      {(() => {
        const backend = status.embeddingBackend ?? (status.embeddingMode === 'remote' ? 'cloud' : 'onnx')
        const activeModelId = status.embeddingModelId || model.modelId || 'bge-base-zh-v1.5'
        const activeDims = status.embeddingDims ?? (index.dims || (backend === 'onnx' ? (activeModelId === 'bge-base-zh-v1.5' ? 768 : 1024) : 0))
        const dimsLabel = activeDims > 0 ? `${activeDims}d` : '待检测'
        const isLargeLocalModel = backend === 'onnx' && activeModelId !== 'bge-base-zh-v1.5'
        const lowRam =
          isLargeLocalModel &&
          typeof status.systemTotalMemoryBytes === 'number' &&
          status.systemTotalMemoryBytes > 0 &&
          status.systemTotalMemoryBytes < 8 * 1024 * 1024 * 1024
        const ollamaInfo = status.ollamaEmbedding
        const ollamaReady = Boolean(ollamaInfo?.configured && ollamaInfo.online && !ollamaInfo.error)
        const gpuLabel =
          ollamaInfo?.gpu?.accelerator === 'gpu'
            ? `GPU 加速中（显存 ${Math.round(ollamaInfo.gpu.sizeVramBytes / 1024 / 1024)} MB）`
            : ollamaInfo?.gpu?.accelerator === 'hybrid'
              ? `GPU + CPU 混合（显存 ${Math.round(ollamaInfo.gpu.sizeVramBytes / 1024 / 1024)} MB）`
              : ollamaInfo?.gpu?.accelerator === 'cpu'
                ? 'CPU 运行（未命中 GPU）'
                : null

        return (
          <div className="kb-card">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h2 className="!mb-0">
                  {backend === 'ollama'
                    ? `本机 Ollama 向量 · ${activeModelId || '未选择'}`
                    : backend === 'cloud'
                      ? `云端 Embedding · ${activeModelId || '未配置'}`
                      : `本地向量模型 · ${activeModelId}`}
                </h2>
                {backend === 'onnx' && (
                  <span
                    className={`kb-badge ${
                      model.state === 'ready'
                        ? 'kb-badge-ok'
                        : model.state === 'downloading'
                          ? 'kb-badge-info'
                          : model.state === 'error'
                            ? 'kb-badge-danger'
                            : 'kb-badge-warn'
                    }`}
                  >
                    {model.state === 'ready'
                      ? '已就绪'
                      : model.state === 'downloading'
                        ? '下载中'
                        : model.state === 'error'
                          ? '下载失败'
                          : '未下载'}
                  </span>
                )}
                {backend === 'ollama' && (
                  <span className={`kb-badge ${ollamaReady ? 'kb-badge-ok' : 'kb-badge-warn'}`}>
                    {ollamaReady ? '已就绪' : '未就绪'}
                  </span>
                )}
                {backend === 'cloud' && (
                  <span className={`kb-badge ${status.remoteEmbeddingConfigured ? 'kb-badge-ok' : 'kb-badge-warn'}`}>
                    {status.remoteEmbeddingConfigured ? '已配置' : '未配置'}
                  </span>
                )}
              </div>
              <span className="kb-badge kb-badge-muted">
                当前模式：
                {backend === 'ollama'
                  ? `本机 Ollama (${dimsLabel})`
                  : backend === 'cloud'
                    ? `云端 Embedding (${dimsLabel})`
                    : `本地 ONNX (${dimsLabel})`}
              </span>
            </div>

            {backend === 'onnx' && (
              <>
                {lowRam && (
                  <div className="kb-banner kb-banner-warn">
                    <span>
                      当前系统内存不足 8 GB，运行 1024 维大模型（{activeModelId}）可能导致后台索引内存紧张，建议切换回 bge-base-zh-v1.5 或本机 Ollama。
                    </span>
                  </div>
                )}

                {model.state === 'downloading' && (
                  <div className="kb-banner kb-banner-info">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between text-xs font-semibold">
                        <span>正在下载 {model.currentFile || '模型文件'}…</span>
                        <span>
                          {modelPct}%（{formatBytes(model.downloadedBytes)} / {formatBytes(model.totalBytes)}）
                        </span>
                      </div>
                      <div className="kb-bar-track mt-2">
                        <div className="kb-bar-fill" style={{ width: `${modelPct}%`, background: 'var(--kb-sky)' }} />
                      </div>
                    </div>
                    <button className="kb-btn kb-btn-sm kb-btn-danger" onClick={() => void onCancelModelDownload()}>
                      取消下载
                    </button>
                  </div>
                )}

                {model.state === 'error' && model.error && (
                  <div className="kb-banner kb-banner-error">
                    <span>模型错误：{model.error}</span>
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    className="kb-btn kb-btn-primary"
                    disabled={busy || modelDownloading}
                    onClick={() => void onDownloadModel()}
                  >
                    {modelDownloading
                      ? '模型下载中…'
                      : model.state === 'ready'
                        ? '校验 / 重新下载模型'
                        : `下载 ${activeModelId} 模型`}
                  </button>
                  <button
                    className="kb-btn"
                    disabled={busy || modelDownloading}
                    onClick={() => void onImportModel('zip')}
                  >
                    导入离线模型 ZIP
                  </button>
                  <button
                    className="kb-btn"
                    disabled={busy || modelDownloading}
                    onClick={() => void onImportModel('directory')}
                  >
                    导入本地模型目录
                  </button>
                </div>
                <p className="mt-2 mb-0 text-xs" style={{ color: 'var(--kb-text-muted)' }}>
                  可在豆角主界面「应用设置 → AI 服务」切换内置向量模型（bge-base-zh-v1.5 / bge-m3 / Qwen3-Embedding-0.6B）或本机 Ollama GPU 加速。
                </p>
              </>
            )}

            {backend === 'ollama' && (
              <div className="space-y-2 text-xs">
                <div className="kb-row">
                  <div style={{ color: 'var(--kb-text-muted)' }}>
                    服务地址：<span className="font-mono">{ollamaInfo?.baseUrl || 'http://127.0.0.1:11434'}</span>
                    {gpuLabel && <span className="ml-2">· {gpuLabel}</span>}
                  </div>
                </div>
                {ollamaInfo?.error && (
                  <div className="kb-banner kb-banner-warn">
                    <span>{ollamaInfo.error}</span>
                  </div>
                )}
                <p className="m-0" style={{ color: 'var(--kb-text-muted)' }}>
                  本机 Ollama 模式仅在本地回环地址运行，支持私密条目向量化；请在豆角主界面「应用设置 → AI 服务」中检测服务、切换模型或测试 GPU 加速。
                </p>
              </div>
            )}

            {backend === 'cloud' && (
              <p className="m-0 text-xs" style={{ color: 'var(--kb-text-muted)' }}>
                当前使用云端 OpenAI 兼容 /embeddings 接口（私密条目自动跳过云端向量化）。可在豆角主界面「应用设置 → AI 服务」切换模型或改回本地模式。
              </p>
            )}
          </div>
        )
      })()}

      {/* 5. 索引统计与维护 */}
      {(() => {
        const isRebuilding = index.state === 'indexing' || index.state === 'scanning'
        return (
          <div className="kb-card">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h2 className="!mb-0">索引统计与维护</h2>
                <span className={`kb-badge ${indexMeta.cls}`}>{indexMeta.label}</span>
                {index.needsRebuild && !isRebuilding && (
                  <span className="kb-badge kb-badge-warn">建议重建索引</span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {index.state === 'paused' ? (
                  <button className="kb-btn kb-btn-sm kb-btn-primary" disabled={busy} onClick={() => void onResumeIndex()}>
                    恢复索引
                  </button>
                ) : (
                  <button className="kb-btn kb-btn-sm" disabled={busy} onClick={() => void onPauseIndex()}>
                    暂停索引
                  </button>
                )}
                <button
                  className="kb-btn kb-btn-sm kb-btn-warn"
                  disabled={busy || isRebuilding}
                  onClick={() => void onRebuildIndex()}
                >
                  {isRebuilding ? '正在重建…' : '全量重建索引'}
                </button>
              </div>
            </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="kb-row">
            <div className="text-xs" style={{ color: 'var(--kb-text-muted)' }}>
              已索引文档
            </div>
            <div className="mt-1 text-2xl font-extrabold" style={{ color: 'var(--kb-text-heading)' }}>
              {index.docCount}
            </div>
          </div>
          <div className="kb-row">
            <div className="text-xs" style={{ color: 'var(--kb-text-muted)' }}>
              全文检索分块
            </div>
            <div className="mt-1 text-2xl font-extrabold" style={{ color: 'var(--kb-text-heading)' }}>
              {index.chunkCount}
            </div>
          </div>
          <div className="kb-row">
            <div className="text-xs" style={{ color: 'var(--kb-text-muted)' }}>
              int8 向量条目{typeof index.dims === 'number' && index.dims > 0 ? `（${index.dims} 维）` : ''}
            </div>
            <div className="mt-1 text-2xl font-extrabold" style={{ color: 'var(--kb-text-heading)' }}>
              {index.vectorCount}
            </div>
            <div className="mt-1 text-xs" style={{ color: 'var(--kb-text-muted)' }}>
              内存占用约 {formatBytes(index.vectorBytes ?? 0)}
            </div>
          </div>
        </div>

        {isVectorScaleHot(index) && (
          <div className="mt-2 text-xs" style={{ color: 'var(--kb-amber)' }}>
            块数/向量内存接近暴力检索上限（5 万块 / 约 200MB），搜索可能变慢；届时建议启用向量索引（HNSW/IVF）或拆分知识库。
          </div>
        )}

        {(index.state === 'scanning' || index.state === 'indexing' || index.queued > 0) && (
          <div className="mt-3 text-xs" style={{ color: 'var(--kb-text-muted)' }}>
            当前进度：{index.processed} / {index.total}（队列剩余 {index.queued}）
          </div>
        )}
        {index.error && (
          <div className="mt-2 text-xs" style={{ color: 'var(--kb-red)' }}>
            索引异常：{index.error}
          </div>
        )}
          </div>
        )
      })()}
    </div>
  )
}
