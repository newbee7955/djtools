import React, { useMemo, useState } from 'react'
import type {
  KbCategoryOrganizeResult,
  KbCategoryTreeNode,
  KbRenameCategoryRequest,
  KbRenameTagRequest,
  KbSpaceTreeNode,
  KbTagOrganizeResult,
  KbTaxonomyResponse
} from '@doujiao/plugin-sdk'
import { CategoryOrganizeModal, TagOrganizeModal } from './OrganizeModals'

export interface TaxonomySidebarProps {
  taxonomy: KbTaxonomyResponse | null
  selectedSpace: string
  selectedCategoryPrefix: string
  selectedEntryType: string
  selectedTags: string[]
  browsingAll: boolean
  onBrowseAll: () => void
  onSelectSpace: (space: string) => void
  onSelectCategory: (space: string, categoryPath: string) => void
  onToggleEntryType: (typeId: string) => void
  onToggleTag: (tag: string) => void
  onRenameCategory: (req: KbRenameCategoryRequest) => Promise<KbCategoryOrganizeResult>
  onRenameTag: (req: KbRenameTagRequest) => Promise<KbTagOrganizeResult>
}

function collectCategoryPaths(nodes: KbCategoryTreeNode[], out: string[] = []): string[] {
  for (const node of nodes) {
    out.push(node.path)
    if (node.children.length > 0) {
      collectCategoryPaths(node.children, out)
    }
  }
  return out
}

export function TaxonomySidebar({
  taxonomy,
  selectedSpace,
  selectedCategoryPrefix,
  selectedEntryType,
  selectedTags,
  browsingAll,
  onBrowseAll,
  onSelectSpace,
  onSelectCategory,
  onToggleEntryType,
  onToggleTag,
  onRenameCategory,
  onRenameTag
}: TaxonomySidebarProps) {
  const [expandedSpaces, setExpandedSpaces] = useState<Record<string, boolean>>({})
  const [expandedCategories, setExpandedCategories] = useState<Record<string, boolean>>({})
  const [tagFilter, setTagFilter] = useState('')

  const [catModalTarget, setCatModalTarget] = useState<{
    space: string
    fromCategory: string
  } | null>(null)
  const [tagModalOpen, setTagModalOpen] = useState(false)

  const selectedTagSet = useMemo(
    () => new Set(selectedTags.map((t) => t.toLowerCase())),
    [selectedTags]
  )

  const spaces = taxonomy?.spaces ?? []
  const types = taxonomy?.types ?? []
  const tags = taxonomy?.tags ?? []
  const totalDocs = taxonomy?.totalDocs ?? 0

  const visibleTags = useMemo(() => {
    const q = tagFilter.trim().toLowerCase()
    if (!q) return tags
    return tags.filter((item) => item.tag.toLowerCase().includes(q))
  }, [tags, tagFilter])

  const modalSpaceCategories = useMemo(() => {
    if (!catModalTarget) return []
    const sp = spaces.find((s) => s.name === catModalTarget.space)
    if (!sp) return []
    return collectCategoryPaths(sp.categories)
  }, [catModalTarget, spaces])

  const isAllActive =
    browsingAll &&
    !selectedSpace &&
    !selectedCategoryPrefix &&
    !selectedEntryType &&
    selectedTags.length === 0

  const isSpaceExpanded = (sp: KbSpaceTreeNode) =>
    expandedSpaces[sp.name] ?? sp.categories.length > 0

  const toggleSpaceExpand = (spaceName: string, current: boolean) => {
    setExpandedSpaces((prev) => ({ ...prev, [spaceName]: !current }))
  }

  const isCategoryExpanded = (spaceName: string, catPath: string) =>
    expandedCategories[`${spaceName}::${catPath}`] ?? true

  const toggleCategoryExpand = (spaceName: string, catPath: string, current: boolean) => {
    setExpandedCategories((prev) => ({ ...prev, [`${spaceName}::${catPath}`]: !current }))
  }

  const renderCategoryNodes = (
    sp: KbSpaceTreeNode,
    nodes: KbCategoryTreeNode[],
    depth: number
  ): React.ReactNode => {
    return nodes.map((node) => {
      const hasChildren = node.children.length > 0
      const expanded = isCategoryExpanded(sp.name, node.path)
      const isActive =
        selectedSpace === sp.name && selectedCategoryPrefix.trim() === node.path

      return (
        <React.Fragment key={`${sp.name}::${node.path}`}>
          <div
            className={`kb-tree-row ${isActive ? 'active' : ''}`}
            style={{ paddingLeft: `${8 + depth * 14}px` }}
          >
            {hasChildren ? (
              <button
                type="button"
                className="kb-tree-chevron"
                aria-label={expanded ? `折叠 ${node.name}` : `展开 ${node.name}`}
                onClick={(e) => {
                  e.stopPropagation()
                  toggleCategoryExpand(sp.name, node.path, expanded)
                }}
              >
                {expanded ? '▾' : '▸'}
              </button>
            ) : (
              <span className="kb-tree-chevron-spacer" aria-hidden="true" />
            )}

            <button
              type="button"
              className="kb-tree-main-btn"
              title={`${sp.name} / ${node.path}（${node.totalCount} 篇）`}
              onClick={() => onSelectCategory(sp.name, node.path)}
            >
              <span className="kb-tree-label">{node.name}</span>
            </button>

            {!sp.isInbox && (
              <button
                type="button"
                className="kb-tree-edit-btn"
                title={`重命名 / 合并分类「${node.path}」`}
                aria-label={`重命名或合并分类 ${node.path}`}
                onClick={(e) => {
                  e.stopPropagation()
                  setCatModalTarget({ space: sp.name, fromCategory: node.path })
                }}
              >
                ✎
              </button>
            )}

            <span className="kb-tree-count">{node.totalCount}</span>
          </div>

          {hasChildren && expanded && renderCategoryNodes(sp, node.children, depth + 1)}
        </React.Fragment>
      )
    })
  }

  return (
    <aside className="kb-taxonomy-sidebar" aria-label="知识库目录树与标签云">
      {/* 顶部「全部条目」按钮 */}
      <button
        type="button"
        className={`kb-taxonomy-all-btn ${isAllActive ? 'active' : ''}`}
        onClick={onBrowseAll}
      >
        <span className="flex items-center gap-1.5 font-semibold">
          <span>📚</span>
          <span>全部条目</span>
        </span>
        <span className="kb-tree-count">{totalDocs}</span>
      </button>

      {/* 空间与多级分类树 */}
      <div className="kb-taxonomy-section">
        <div className="kb-taxonomy-section-header">
          <span>空间与分类</span>
        </div>

        {!taxonomy ? (
          <div className="px-2 py-2 text-[11px]" style={{ color: 'var(--kb-text-subtle)' }}>
            正在加载目录树…
          </div>
        ) : spaces.length === 0 ? (
          <div className="px-2 py-2 text-[11px]" style={{ color: 'var(--kb-text-subtle)' }}>
            暂无空间数据
          </div>
        ) : (
          <div className="flex flex-col gap-0.5">
            {spaces.map((sp) => {
              const hasCats = sp.categories.length > 0
              const expanded = isSpaceExpanded(sp)
              const isActive =
                selectedSpace === sp.name && !selectedCategoryPrefix.trim()

              return (
                <div key={sp.name} className="flex flex-col gap-0.5">
                  <div className={`kb-tree-row ${isActive ? 'active' : ''}`}>
                    {hasCats ? (
                      <button
                        type="button"
                        className="kb-tree-chevron"
                        aria-label={expanded ? `折叠空间 ${sp.name}` : `展开空间 ${sp.name}`}
                        onClick={(e) => {
                          e.stopPropagation()
                          toggleSpaceExpand(sp.name, expanded)
                        }}
                      >
                        {expanded ? '▾' : '▸'}
                      </button>
                    ) : (
                      <span className="kb-tree-chevron-spacer" aria-hidden="true" />
                    )}

                    <button
                      type="button"
                      className="kb-tree-main-btn"
                      title={`浏览「${sp.name}」（共 ${sp.totalCount} 篇）`}
                      onClick={() => onSelectSpace(sp.name)}
                    >
                      <span className="kb-tree-label font-semibold">{sp.name}</span>
                      {sp.isInbox && (
                        <span className="kb-tree-subtle-tag">收件箱</span>
                      )}
                      {!sp.isInbox && sp.defaultPrivacy === 'private' && (
                        <span className="kb-tree-subtle-tag is-private">私密</span>
                      )}
                    </button>

                    <span className="kb-tree-count">{sp.totalCount}</span>
                  </div>

                  {hasCats && expanded && renderCategoryNodes(sp, sp.categories, 1)}
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* 条目类型统计 */}
      <div className="kb-taxonomy-section">
        <div className="kb-taxonomy-section-header">
          <span>条目类型</span>
        </div>

        {types.length === 0 ? (
          <div className="px-2 py-1 text-[11px]" style={{ color: 'var(--kb-text-subtle)' }}>
            暂无类型统计
          </div>
        ) : (
          <div className="flex flex-col gap-0.5">
            {types.map((item) => {
              const active = selectedEntryType === item.id
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`kb-tree-row w-full ${active ? 'active' : ''}`}
                  title={active ? `点击取消按「${item.label}」筛选` : `按「${item.label}」筛选`}
                  onClick={() => onToggleEntryType(item.id)}
                >
                  <span className="kb-tree-label">{item.label}</span>
                  {!item.builtin && (
                    <span className="kb-tree-subtle-tag">自定义</span>
                  )}
                  <span className="kb-tree-count">{item.count}</span>
                </button>
              )
            })}
          </div>
        )}
      </div>

      {/* 标签云 */}
      <div className="kb-taxonomy-section">
        <div className="kb-taxonomy-section-header">
          <span>标签 ({tags.length})</span>
          <button
            type="button"
            className="kb-btn kb-btn-sm !py-0.5 !px-2 !text-[10px]"
            disabled={tags.length === 0}
            title="重命名、合并或批量删除标签"
            onClick={() => setTagModalOpen(true)}
          >
            整理
          </button>
        </div>

        {tags.length > 12 && (
          <input
            type="text"
            className="kb-input !h-7 mb-2 w-full !text-[11px]"
            placeholder="快速筛选标签…"
            value={tagFilter}
            onChange={(e) => setTagFilter(e.target.value)}
          />
        )}

        {tags.length === 0 ? (
          <div className="px-2 py-1 text-[11px]" style={{ color: 'var(--kb-text-subtle)' }}>
            暂无标签
          </div>
        ) : visibleTags.length === 0 ? (
          <div className="px-2 py-1 text-[11px]" style={{ color: 'var(--kb-text-subtle)' }}>
            无匹配标签
          </div>
        ) : (
          <div className="kb-tag-cloud">
            {visibleTags.map((item) => {
              const active = selectedTagSet.has(item.tag.toLowerCase())
              return (
                <button
                  key={item.tag}
                  type="button"
                  className={`kb-tag-pill ${active ? 'active' : ''}`}
                  title={active ? `点击取消标签 #${item.tag}` : `按标签 #${item.tag} 筛选`}
                  onClick={() => onToggleTag(item.tag)}
                >
                  <span className="truncate">#{item.tag}</span>
                  <span className="kb-tag-pill-count">{item.count}</span>
                </button>
              )
            })}
          </div>
        )}
      </div>

      {/* 轻量级分类 / 标签整理弹窗 */}
      <CategoryOrganizeModal
        open={Boolean(catModalTarget)}
        space={catModalTarget?.space ?? ''}
        fromCategory={catModalTarget?.fromCategory ?? ''}
        existingCategories={modalSpaceCategories}
        onRenameCategory={onRenameCategory}
        onClose={() => setCatModalTarget(null)}
      />

      <TagOrganizeModal
        open={tagModalOpen}
        tags={tags}
        onRenameTag={onRenameTag}
        onClose={() => setTagModalOpen(false)}
      />
    </aside>
  )
}
