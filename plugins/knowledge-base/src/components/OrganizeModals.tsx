import React, { useEffect, useMemo, useState } from 'react'
import type {
  KbCategoryOrganizeResult,
  KbRenameCategoryRequest,
  KbRenameTagRequest,
  KbTagOrganizeResult,
  KbTagStat
} from '@doujiao/plugin-sdk'

export interface CategoryOrganizeModalProps {
  open: boolean
  space: string
  fromCategory: string
  existingCategories: string[]
  onRenameCategory: (req: KbRenameCategoryRequest) => Promise<KbCategoryOrganizeResult>
  onClose: () => void
}

export function CategoryOrganizeModal({
  open,
  space,
  fromCategory,
  existingCategories,
  onRenameCategory,
  onClose
}: CategoryOrganizeModalProps) {
  const [toCategory, setToCategory] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<KbCategoryOrganizeResult | null>(null)
  const [appliedTarget, setAppliedTarget] = useState<string>('')

  useEffect(() => {
    if (!open) return
    setToCategory(fromCategory)
    setError(null)
    setResult(null)
    setAppliedTarget('')
  }, [open, space, fromCategory])

  useEffect(() => {
    if (!open) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        onClose()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [open, submitting, onClose])

  const fromLower = fromCategory.toLowerCase()
  const mergeOptions = useMemo(
    () =>
      existingCategories.filter(
        (cat) => cat && cat !== fromCategory && !cat.toLowerCase().startsWith(`${fromLower}/`)
      ),
    [existingCategories, fromCategory, fromLower]
  )

  if (!open) return null

  const normalizedTarget = toCategory.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  const isMergeTarget = Boolean(normalizedTarget && mergeOptions.includes(normalizedTarget))
  const isMoveToRoot = normalizedTarget === ''

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (submitting) return
    if (normalizedTarget === fromCategory) {
      setError('目标分类路径与原分类相同，请输入新的分类路径或留空移回空间根目录')
      return
    }
    if (normalizedTarget && normalizedTarget.toLowerCase().startsWith(`${fromLower}/`)) {
      setError('不能将分类移动到自身的子分类下')
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      const res = await onRenameCategory({
        space,
        fromCategory,
        toCategory: normalizedTarget
      })
      setAppliedTarget(normalizedTarget)
      setResult(res)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      className="kb-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="重命名或合并分类"
      onClick={() => {
        if (!submitting) onClose()
      }}
    >
      <div className="kb-modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="mb-3 flex items-center justify-between gap-2">
          <h3 className="m-0 text-sm font-bold" style={{ color: 'var(--kb-text-heading)' }}>
            重命名 / 合并分类
          </h3>
          <button
            type="button"
            className="kb-btn kb-btn-sm"
            disabled={submitting}
            onClick={onClose}
          >
            关闭
          </button>
        </div>

        <div className="mb-3 flex flex-col gap-1.5 rounded-lg border p-2.5 text-xs" style={{ borderColor: 'var(--kb-border)', background: 'var(--kb-surface-sub)' }}>
          <div className="flex items-center gap-2">
            <span style={{ color: 'var(--kb-text-subtle)' }}>空间：</span>
            <span className="font-semibold" style={{ color: 'var(--kb-text-heading)' }}>
              {space}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <span style={{ color: 'var(--kb-text-subtle)' }}>原分类路径：</span>
            <code className="kb-md-inline-code">{fromCategory}</code>
          </div>
        </div>

        {result ? (
          <div className="flex flex-col gap-3">
            <div className="kb-banner kb-banner-success !mb-0">
              <div>
                <div className="font-semibold">分类整理完成</div>
                <div className="mt-1 text-xs">
                  已移动 <strong>{result.movedCount}</strong> 篇条目至{' '}
                  <strong>{appliedTarget ? `${space}/${appliedTarget}` : `${space}（根目录）`}</strong>
                  {result.updatedRefCount > 0 && (
                    <>，并同步更新 <strong>{result.updatedRefCount}</strong> 处关联引用</>
                  )}
                  。
                </div>
              </div>
            </div>
            <div className="flex justify-end">
              <button type="button" className="kb-btn kb-btn-primary" onClick={onClose}>
                完成
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-3">
            <div>
              <label
                htmlFor="kb-rename-cat-input"
                className="mb-1.5 block text-xs font-semibold"
                style={{ color: 'var(--kb-text-secondary)' }}
              >
                新分类路径
              </label>
              <input
                id="kb-rename-cat-input"
                type="text"
                list="kb-cat-merge-options"
                className="kb-input w-full"
                placeholder="例如：前端/React（留空移回空间根目录）"
                value={toCategory}
                disabled={submitting}
                autoFocus
                onChange={(e) => {
                  setToCategory(e.target.value)
                  setError(null)
                }}
              />
              <datalist id="kb-cat-merge-options">
                {mergeOptions.map((cat) => (
                  <option key={cat} value={cat} />
                ))}
              </datalist>

              <p className="mt-1.5 mb-0 text-[11px] leading-relaxed" style={{ color: 'var(--kb-text-muted)' }}>
                留空则将条目移回空间根目录；填入已有分类则自动合并，并同步更新附件与关联链接。
              </p>

              {isMergeTarget && (
                <div className="mt-1.5 text-[11px] font-semibold" style={{ color: 'var(--kb-sky)' }}>
                  提示：将合并至已有分类「{space}/{normalizedTarget}」
                </div>
              )}
              {isMoveToRoot && (
                <div className="mt-1.5 text-[11px] font-semibold" style={{ color: 'var(--kb-amber)' }}>
                  提示：当前留空，确认后会将该分类下所有条目移回「{space}」根目录
                </div>
              )}
            </div>

            {error && (
              <div className="kb-banner kb-banner-error !mb-0">
                <span>{error}</span>
              </div>
            )}

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                className="kb-btn"
                disabled={submitting}
                onClick={onClose}
              >
                取消
              </button>
              <button
                type="submit"
                className="kb-btn kb-btn-primary"
                disabled={submitting}
              >
                {submitting
                  ? '处理中…'
                  : isMergeTarget
                    ? '确认合并'
                    : isMoveToRoot
                      ? '移回根目录'
                      : '确认重命名'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  )
}

export interface TagOrganizeModalProps {
  open: boolean
  tags: KbTagStat[]
  onRenameTag: (req: KbRenameTagRequest) => Promise<KbTagOrganizeResult>
  onClose: () => void
}

export function TagOrganizeModal({
  open,
  tags,
  onRenameTag,
  onClose
}: TagOrganizeModalProps) {
  const [filterText, setFilterText] = useState('')
  const [selectedTag, setSelectedTag] = useState('')
  const [newTagName, setNewTagName] = useState('')
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [lastSummary, setLastSummary] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    setFilterText('')
    setError(null)
    setLastSummary(null)
    setConfirmingDelete(false)
    setSelectedTag(tags[0]?.tag ?? '')
    // Only reset modal state when opening; tag list updates are reconciled below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  useEffect(() => {
    if (!open) return
    setSelectedTag((prev) => {
      if (prev && tags.some((t) => t.tag === prev)) return prev
      return tags[0]?.tag ?? ''
    })
  }, [open, tags])

  useEffect(() => {
    if (!selectedTag) {
      setNewTagName('')
      setConfirmingDelete(false)
      return
    }
    setNewTagName(selectedTag)
    setConfirmingDelete(false)
    setError(null)
  }, [selectedTag])

  useEffect(() => {
    if (!open) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        onClose()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [open, submitting, onClose])

  const filteredTags = useMemo(() => {
    const q = filterText.trim().toLowerCase()
    if (!q) return tags
    return tags.filter((item) => item.tag.toLowerCase().includes(q))
  }, [tags, filterText])

  const mergeTagOptions = useMemo(
    () => tags.filter((item) => item.tag !== selectedTag).map((item) => item.tag),
    [tags, selectedTag]
  )

  if (!open) return null

  const selectedStat = tags.find((t) => t.tag === selectedTag) ?? null
  const normalizedTarget = newTagName.trim().replace(/^#+/, '').trim()
  const isMerge = Boolean(normalizedTarget && mergeTagOptions.includes(normalizedTarget))

  const handleRenameOrMerge = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!selectedTag || submitting) return
    if (!normalizedTarget) {
      setError('请输入新标签名；如需删除标签请点击下方「从所有条目删除该标签」')
      return
    }
    if (normalizedTarget === selectedTag) {
      setError('新标签名与原标签相同')
      return
    }
    setSubmitting(true)
    setError(null)
    setLastSummary(null)
    try {
      const res = await onRenameTag({ fromTag: selectedTag, toTag: normalizedTarget })
      setLastSummary(
        `已将 #${selectedTag} ${isMerge ? '合并' : '重命名'}为 #${normalizedTarget}，共更新 ${res.updatedCount} 篇条目。`
      )
      setSelectedTag(normalizedTarget)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  const handleDeleteTag = async () => {
    if (!selectedTag || submitting) return
    if (!confirmingDelete) {
      setConfirmingDelete(true)
      return
    }
    setSubmitting(true)
    setError(null)
    setLastSummary(null)
    try {
      const removedTag = selectedTag
      const res = await onRenameTag({ fromTag: removedTag, toTag: '' })
      setLastSummary(`已从 ${res.updatedCount} 篇条目中删除标签 #${removedTag}。`)
      setConfirmingDelete(false)
      const nextRemaining = tags.find((t) => t.tag !== removedTag)?.tag ?? ''
      setSelectedTag(nextRemaining)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      className="kb-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="标签整理"
      onClick={() => {
        if (!submitting) onClose()
      }}
    >
      <div className="kb-modal-card kb-modal-card-md" onClick={(e) => e.stopPropagation()}>
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h3 className="m-0 text-sm font-bold" style={{ color: 'var(--kb-text-heading)' }}>
              标签整理（重命名 / 合并 / 删除）
            </h3>
            <span className="kb-badge kb-badge-muted">{tags.length} 个标签</span>
          </div>
          <button
            type="button"
            className="kb-btn kb-btn-sm"
            disabled={submitting}
            onClick={onClose}
          >
            关闭
          </button>
        </div>

        {lastSummary && (
          <div className="kb-banner kb-banner-success !mb-3">
            <span>{lastSummary}</span>
            <button type="button" className="kb-btn kb-btn-sm" onClick={() => setLastSummary(null)}>
              关闭
            </button>
          </div>
        )}

        {error && (
          <div className="kb-banner kb-banner-error !mb-3">
            <span>{error}</span>
          </div>
        )}

        {tags.length === 0 ? (
          <div className="kb-empty !py-8">当前知识库暂无可整理的标签。</div>
        ) : (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {/* 左侧：标签列表与筛选 */}
            <div className="flex flex-col gap-2">
              <input
                type="text"
                className="kb-input w-full"
                placeholder="筛选标签…"
                value={filterText}
                onChange={(e) => setFilterText(e.target.value)}
              />
              <div className="kb-tag-list-scroll">
                {filteredTags.length === 0 ? (
                  <div className="py-6 text-center text-xs" style={{ color: 'var(--kb-text-muted)' }}>
                    无匹配标签
                  </div>
                ) : (
                  filteredTags.map((item) => {
                    const active = item.tag === selectedTag
                    return (
                      <button
                        key={item.tag}
                        type="button"
                        className={`kb-tree-row w-full ${active ? 'active' : ''}`}
                        onClick={() => setSelectedTag(item.tag)}
                      >
                        <span className="kb-tree-label">#{item.tag}</span>
                        <span className="kb-tree-count">{item.count}</span>
                      </button>
                    )
                  })
                )}
              </div>
            </div>

            {/* 右侧：选中标签操作区 */}
            <div
              className="flex flex-col justify-between gap-3 rounded-xl border p-3"
              style={{ borderColor: 'var(--kb-border)', background: 'var(--kb-surface-sub)' }}
            >
              {selectedStat ? (
                <>
                  <form onSubmit={(e) => void handleRenameOrMerge(e)} className="flex flex-col gap-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-bold" style={{ color: 'var(--kb-text-heading)' }}>
                        #{selectedStat.tag}
                      </span>
                      <span className="kb-badge kb-badge-info">{selectedStat.count} 篇条目</span>
                    </div>

                    <div>
                      <label
                        htmlFor="kb-rename-tag-input"
                        className="mb-1 block text-xs font-semibold"
                        style={{ color: 'var(--kb-text-secondary)' }}
                      >
                        新标签名（填入已有标签可合并）
                      </label>
                      <input
                        id="kb-rename-tag-input"
                        type="text"
                        list="kb-tag-merge-options"
                        className="kb-input w-full"
                        placeholder="输入新标签名…"
                        value={newTagName}
                        disabled={submitting}
                        onChange={(e) => {
                          setNewTagName(e.target.value)
                          setError(null)
                        }}
                      />
                      <datalist id="kb-tag-merge-options">
                        {mergeTagOptions.map((tag) => (
                          <option key={tag} value={tag} />
                        ))}
                      </datalist>
                      {isMerge && (
                        <div className="mt-1 text-[11px] font-semibold" style={{ color: 'var(--kb-sky)' }}>
                          将合并至已有标签 #{normalizedTarget}（自动去重）
                        </div>
                      )}
                    </div>

                    <button
                      type="submit"
                      className="kb-btn kb-btn-primary w-full"
                      disabled={submitting || !normalizedTarget || normalizedTarget === selectedTag}
                    >
                      {submitting ? '处理中…' : isMerge ? '合并标签' : '重命名 / 合并'}
                    </button>
                  </form>

                  <div className="border-t pt-3" style={{ borderColor: 'var(--kb-border)' }}>
                    {confirmingDelete ? (
                      <div className="flex flex-col gap-2">
                        <div className="text-[11px] leading-relaxed" style={{ color: 'var(--kb-red)' }}>
                          确认从全部 {selectedStat.count} 篇条目中移除标签 <strong>#{selectedStat.tag}</strong>？（不会删除笔记文件）
                        </div>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            className="kb-btn kb-btn-sm kb-btn-danger flex-1"
                            disabled={submitting}
                            onClick={() => void handleDeleteTag()}
                          >
                            {submitting ? '删除中…' : '确认删除'}
                          </button>
                          <button
                            type="button"
                            className="kb-btn kb-btn-sm"
                            disabled={submitting}
                            onClick={() => setConfirmingDelete(false)}
                          >
                            取消
                          </button>
                        </div>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="kb-btn kb-btn-sm kb-btn-danger w-full"
                        disabled={submitting}
                        onClick={() => setConfirmingDelete(true)}
                      >
                        从所有条目删除该标签
                      </button>
                    )}
                  </div>
                </>
              ) : (
                <div className="kb-empty !py-8">请在左侧选择要整理的标签</div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
