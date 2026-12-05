import React, { useState } from 'react'
import { PersonProfile, PhotoItem } from '../types/album'
import {
  createPerson,
  renamePerson,
  deletePerson,
  removePhotoFromPerson,
  setPersonAvatar,
  addPhotosToPerson, getStoredPeople, mergePeople, splitPerson, getArchivedPeople,
  getPeopleArchiveSourceKey, findRestoredPerson, restoreArchivedPerson
} from '../lib/people-store'
import { PhotoThumbnail } from './PhotoThumbnail'
import { IdleClusterService, IdleClusterState } from '../lib/idle-cluster-service'
import { isFaceModelReady } from '../lib/face-model-storage'

const FaceModelModal = React.lazy(() =>
  import('./FaceModelModal').then((m) => ({ default: m.FaceModelModal }))
)

interface PeopleViewProps {
  scanIncomplete?: boolean
  people: PersonProfile[]
  photos: PhotoItem[]
  idleState?: IdleClusterState
  onUpdatePeople: (people: PersonProfile[]) => void
  onSelectPhoto: (photo: PhotoItem) => void
  onPhotoContextMenu?: (e: React.MouseEvent, photo: PhotoItem) => void
  onPlaySlideshow: (photos: PhotoItem[]) => void
  onToast: (msg: string) => void
}

export const PeopleView: React.FC<PeopleViewProps> = ({
  scanIncomplete,
  people,
  photos,
  idleState,
  onUpdatePeople,
  onSelectPhoto,
  onPhotoContextMenu,
  onPlaySlideshow,
  onToast
}) => {
  const [selectedPersonId, setSelectedPersonId] = useState<string | null>(null)
  const [isCreating, setIsCreating] = useState(false)
  const [showFaceModelModal, setShowFaceModelModal] = useState(false)
  const [editingGroups, setEditingGroups] = useState<'merge' | 'split' | null>(null)
  const [mergeSourceId, setMergeSourceId] = useState('')
  const [splitPhotos, setSplitPhotos] = useState<string[]>([])
  const [splitName, setSplitName] = useState('')
  const [viewArchive, setViewArchive] = useState<string | null>(null)
  const [archived, setArchived] = useState<PersonProfile[]>([])
  const [newPersonName, setNewPersonName] = useState('')
  const [editingPersonId, setEditingPersonId] = useState<string | null>(null)
  const [editName, setEditName] = useState('')
  const [showAddPhotosModal, setShowAddPhotosModal] = useState(false)
  const [selectedAddPhotoIds, setSelectedAddPhotoIds] = useState<string[]>([])
  const [showIdleHelpModal, setShowIdleHelpModal] = useState(false)

  // Subscribe to IdleClusterService if not passed from parent
  const [internalIdleState, setInternalIdleState] = useState<IdleClusterState>(
    () => idleState || IdleClusterService.getInstance().getState()
  )

  React.useEffect(() => {
    if (!idleState) return IdleClusterService.getInstance().subscribe(setInternalIdleState)
  }, [idleState])

  const currentIdleState = idleState || internalIdleState
  const isForceRunning = currentIdleState.isForceRunning
  const modelMissing = currentIdleState.status === 'no_model'
  const [canRescan, setCanRescan] = useState(false)
  React.useEffect(() => {
    let active = true
    if (showFaceModelModal) setCanRescan(false)
    else void isFaceModelReady().then(ready => { if (active) setCanRescan(ready) })
    return () => { active = false }
  }, [modelMissing, showFaceModelModal])

  const groupActionsBusy = Boolean(scanIncomplete || isForceRunning || currentIdleState.status === 'analyzing' || currentIdleState.status === 'paused')
  const archiveSource = getPeopleArchiveSourceKey()

  const handleForceRun = async () => {
    if (groupActionsBusy) return
    if (!photos.length) { onToast('当前相册暂无照片'); return }
    try {
      await IdleClusterService.getInstance().forceRunAll()
      const state = IdleClusterService.getInstance().getState()
      if (state.status === 'completed') onToast(state.unreadableCount
        ? `本轮扫描结束，${state.unreadableCount} 张照片读取失败，可再次增量扫描。`
        : state.facesFoundCount ? '增量人脸聚类完成' : '扫描已完成，没有检测到面孔。你仍可以手动建立人物。')
    } catch (err: any) {
      if (err?.message?.includes('尚未下载')) setShowFaceModelModal(true)
      else onToast(err?.message || '增量聚类失败')
    }
  }

  const handleRetryLegacy = async () => {
    if (groupActionsBusy || !canRescan || !photos.length) return
    if (!window.confirm('补扫旧版漏检？只重新读取旧版没有检出人脸的照片和待扫描照片。已有面孔记录和人工分组会保留，耗时取决于文件大小和相册来源。')) return
    try {
      await IdleClusterService.getInstance().retryLegacyEmptyPhotos()
      const state = IdleClusterService.getInstance().getState()
      onToast(state.unreadableCount ? `补扫结束，${state.unreadableCount} 张照片未能读取，可再次增量扫描。`
        : state.facesFoundCount ? '补扫已结束，人物分组已更新。' : '补扫已结束，没有检测到面孔。')
    } catch (err: any) {
      onToast(err?.message || '补扫失败，请检查相册和模型。')
    }
  }

  const handleResetAndRecluster = async () => {
    if (groupActionsBusy) return
    if (!photos.length) { onToast('当前相册暂无照片'); return }
    if (!window.confirm('使用本机已缓存的面孔重新分组？\n\n会清除旧的自动分组并按新版 512 维图聚类重新聚合，保留手动整理、自定义姓名人物和空组，不会删除照片。旧版默认姓名的人物将先备份，可在「查看旧分组备份」中恢复。')) return
    try {
      await IdleClusterService.getInstance().resetAndReclusterAll()
      onToast('已清空旧自动分组并重新聚类，人工整理的人物保持不变。')
      if (viewArchive && viewArchive === getPeopleArchiveSourceKey()) setArchived(getArchivedPeople())
    } catch (err: any) {
      onToast(err?.message || '未能用缓存重新分组')
    }
  }

  const handleClearAutoAndRescan = async () => {
    if (groupActionsBusy) return
    if (!photos.length) { onToast('当前相册暂无照片'); return }
    if (!window.confirm('清空所有自动归类记录和人脸缓存，并用 InsightFace 512 维模型重新全量识别？\n\n不会删除任何照片，已手动整理/命名的人物会保留。')) return
    try {
      await IdleClusterService.getInstance().clearAutoAndRescanAll()
      const state = IdleClusterService.getInstance().getState()
      if (state.status === 'completed') {
        onToast(`全量重新识别完成，共聚合 ${getStoredPeople().length} 位人物`)
      }
    } catch (err: any) {
      if (err?.message?.includes('尚未下载')) setShowFaceModelModal(true)
      else onToast(err?.message || '全量重新识别失败')
    }
  }

  // Fast map to find photo by ID
  const photoMap = React.useMemo(() => {
    const map = new Map<string, PhotoItem>()
    for (const p of photos) {
      map.set(p.id, p)
    }
    return map
  }, [photos])

  // Only display people that belong to the current album, sorted by photo count descending
  const displayPeople = React.useMemo(() => {
    const list = photos.length === 0
      ? people
      : people.filter((p) => p.photoIds.length === 0 || p.photoIds.some((id) => photoMap.has(id)))
    return [...list].sort((a, b) => {
      const countDiff = b.photoIds.length - a.photoIds.length
      if (countDiff !== 0) return countDiff
      return a.name.localeCompare(b.name, 'zh-CN')
    })
  }, [people, photos, photoMap])

  // Currently selected person
  const currentPerson = people.find((p) => p.id === selectedPersonId)

  // Photos for current person
  const currentPersonPhotos = React.useMemo(() => {
    if (!currentPerson) return []
    return currentPerson.photoIds
      .map((id) => photoMap.get(id))
      .filter((p): p is PhotoItem => Boolean(p))
  }, [currentPerson, photoMap])

  // The parent also persists this callback, so use the entire committed
  // snapshot, including corrections or background updates made since render.
  const commit = (edit: () => void): boolean => {
    try { edit(); onUpdatePeople(getStoredPeople()); return true }
    catch (err: any) { onToast(err?.message || '人物分组保存失败'); return false }
  }

  const handleCreatePerson = () => {
    let id = ''
    if (!commit(() => { id = createPerson(newPersonName).id })) return
    setNewPersonName('')
    setIsCreating(false)
    setSelectedPersonId(id)
  }

  const handleSaveRename = (personId: string) => {
    if (editName.trim() && !commit(() => renamePerson(personId, editName))) return
    setEditingPersonId(null)
  }

  const handleDeletePerson = (personId: string, name: string) => {
    if (!window.confirm(`删除人物「${name}」？照片仍会保留在相册中。`)) return
    if (commit(() => deletePerson(personId)) && selectedPersonId === personId) setSelectedPersonId(null)
  }

  const handleRemovePhoto = (photoId: string) => {
    if (currentPerson && commit(() => removePhotoFromPerson(currentPerson.id, photoId))) {
      onToast('已移除，自动分组会跳过此人物的这张照片。')
    }
  }

  const handleSetAvatar = (photoId: string) => {
    if (currentPerson) commit(() => setPersonAvatar(currentPerson.id, photoId))
  }

  const handleBatchAddPhotos = () => {
    if (!currentPerson || !selectedAddPhotoIds.length || !commit(() => addPhotosToPerson(currentPerson.id, selectedAddPhotoIds))) return
    setSelectedAddPhotoIds([])
    setShowAddPhotosModal(false)
  }

  const openArchive = () => {
    try {
      if (!archiveSource) { onToast('当前相册来源尚未就绪'); return }
      setArchived(getArchivedPeople())
      setViewArchive(archiveSource)
    } catch (err: any) { onToast(err?.message || '旧分组备份读取失败') }
  }

  // --- Sub-view: Single Person Album ---
  if (currentPerson) {
    return (
      <div className="space-y-6">
        {/* Person Header */}
        <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-border/60">
          <div className="flex items-center gap-4">
            <button
              onClick={() => { setSelectedPersonId(null); setEditingGroups(null); setEditingPersonId(null) }}
              className="p-2 rounded-xl bg-muted/50 hover:bg-muted text-muted-foreground hover:text-foreground transition-colors"
              title="返回所有人物"
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M15 19l-7-7 7-7" />
              </svg>
            </button>

            {/* Avatar */}
            <div className="w-14 h-14 rounded-full overflow-hidden bg-primary/10 border-2 border-primary/30 flex items-center justify-center flex-shrink-0 shadow-sm">
              {currentPerson.avatarPhotoId && photoMap.get(currentPerson.avatarPhotoId) ? (
                <PhotoThumbnail photo={photoMap.get(currentPerson.avatarPhotoId)!} alt={currentPerson.name} />
              ) : (
                <span className="text-2xl">👤</span>
              )}
            </div>

            <div>
              {editingPersonId === currentPerson.id ? (
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={editName}
                    onChange={(e) => setEditName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') handleSaveRename(currentPerson.id)
                      if (e.key === 'Escape') setEditingPersonId(null)
                    }}
                    autoFocus
                    className="px-2.5 py-1 text-base font-bold rounded-lg border border-primary bg-background focus:outline-none"
                  />
                  <button
                    onClick={() => handleSaveRename(currentPerson.id)}
                    className="px-2.5 py-1 rounded-lg bg-primary text-primary-foreground text-xs font-medium"
                  >
                    保存
                  </button>
                  <button
                    onClick={() => setEditingPersonId(null)}
                    className="px-2.5 py-1 rounded-lg bg-muted text-muted-foreground text-xs"
                  >
                    取消
                  </button>
                </div>
              ) : (
                <div className="flex items-center gap-2">
                  <h2 className="text-xl font-bold tracking-tight text-foreground">
                    {currentPerson.name}
                  </h2>
                  <button
                    onClick={() => {
                      setEditingPersonId(currentPerson.id)
                      setEditName(currentPerson.name)
                    }}
                    className="p-1 text-muted-foreground hover:text-foreground rounded transition-colors"
                    title="修改姓名"
                  >
                    ✏️
                  </button>
                </div>
              )}
              <p className="text-xs text-muted-foreground mt-0.5">
                {currentPersonPhotos.length} 张照片{currentPerson.grouping === 'manual' ? ' · 已手动整理' : ''}
              </p>
            </div>
          </div>

          {/* Action Buttons */}
          <div className="flex flex-wrap items-center gap-2">
            {displayPeople.length > 1 && <button disabled={groupActionsBusy}
              onClick={() => { setMergeSourceId(''); setEditingGroups('merge') }}
              className="rounded-xl px-3 py-1.5 text-xs bg-muted text-foreground disabled:opacity-50">合并其他人物</button>}
            {currentPersonPhotos.length > 0 && <button disabled={groupActionsBusy}
              onClick={() => { setSplitName(''); setSplitPhotos([]); setEditingGroups('split') }}
              className="rounded-xl px-3 py-1.5 text-xs bg-muted text-foreground disabled:opacity-50">拆出新人物</button>}
            <button
              onClick={() => setShowAddPhotosModal(true)}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-muted/60 hover:bg-muted text-foreground text-xs font-medium border border-border/40 transition-colors shadow-2xs"
            >
              <span>➕</span>
              <span>添加照片</span>
            </button>
            <button
              onClick={() => onPlaySlideshow(currentPersonPhotos)}
              disabled={currentPersonPhotos.length === 0}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-primary text-primary-foreground text-xs font-medium shadow-xs disabled:opacity-50 transition-all"
            >
              <svg className="w-3.5 h-3.5 fill-current" viewBox="0 0 24 24">
                <path d="M8 5v14l11-7z" />
              </svg>
              <span>人物画卷</span>
            </button>
            <button
              onClick={() => handleDeletePerson(currentPerson.id, currentPerson.name)}
              className="p-2 rounded-xl text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-colors"
              title="删除此人物"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
              </svg>
            </button>
          </div>
        </div>

        {editingGroups && (
          <section className="space-y-3 rounded-xl border border-border bg-card p-4 text-sm">
            <h3 className="font-semibold">{editingGroups === 'merge' ? '合并到「' + currentPerson.name + '」' : '从「' + currentPerson.name + '」拆出新人物'}</h3>
            {editingGroups === 'merge' ? <>
              <p className="text-xs text-muted-foreground">保留「{currentPerson.name}」的姓名和头像。选中的另一组将并入此人物。</p>
              <label className="flex items-center gap-2">要并入的人物
                <select value={mergeSourceId} onChange={e => setMergeSourceId(e.target.value)} className="rounded border border-border bg-background p-1">
                  <option value="">请选择</option>
                  {displayPeople.filter(p => p.id !== currentPerson.id).map(p => <option key={p.id} value={p.id}>{p.name}（{p.photoIds.length} 张）</option>)}
                </select>
              </label>
            </> : <>
              <p className="text-xs text-muted-foreground">勾选属于另一个人的照片。拆分后，这些照片不会再自动归回「{currentPerson.name}」。</p>
              <label className="flex items-center gap-2">新人物姓名
                <input value={splitName} onChange={e => setSplitName(e.target.value)} className="rounded border border-border bg-background px-2 py-1" />
              </label>
              <div className="grid grid-cols-3 sm:grid-cols-5 lg:grid-cols-8 gap-2 max-h-64 overflow-auto">
                {currentPersonPhotos.map(photo => <label key={photo.id} className="min-w-0 cursor-pointer text-xs">
                  <div className="aspect-square overflow-hidden rounded"><PhotoThumbnail photo={photo} /></div>
                  <span className="flex gap-1 items-center"><input type="checkbox" aria-label={photo.name}
                    checked={splitPhotos.includes(photo.id)} onChange={e => setSplitPhotos(e.target.checked ? [...splitPhotos, photo.id] : splitPhotos.filter(id => id !== photo.id))} />
                    <span className="truncate" title={photo.relativePath}>{photo.name}</span></span>
                </label>)}
              </div>
            </>}
            <div className="flex gap-2">
              <button className="rounded-lg px-3 py-1.5 bg-primary text-primary-foreground disabled:opacity-50"
                disabled={groupActionsBusy || (editingGroups === 'merge' ? !mergeSourceId : !splitPhotos.length || !splitName.trim())}
                onClick={() => {
                  if (editingGroups === 'merge') {
                    if (!commit(() => mergePeople(currentPerson.id, mergeSourceId))) return
                    onToast('两组照片已合并。')
                  } else {
                    if (!commit(() => splitPerson(currentPerson.id, splitPhotos, splitName))) return
                    onToast('已将所选照片拆出为新人物。')
                  }
                  setEditingGroups(null)
                }}>{editingGroups === 'merge' ? '确认合并' : '确认拆分'}</button>
              <button className="rounded-lg px-3 py-1.5 bg-muted text-foreground" onClick={() => setEditingGroups(null)}>取消</button>
            </div>
          </section>
        )}

        {/* Photos Grid */}
        {currentPersonPhotos.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-20 text-muted-foreground">
            <div className="text-4xl mb-3 opacity-50">🖼️</div>
            <p className="text-sm font-medium">该人物在当前相册中暂无照片</p>
            <p className="text-xs text-muted-foreground/70 mt-1 max-w-sm text-center">
              {currentPerson.photoIds.length > 0
                ? '该分类关联的照片均属于其他相册源。您可以删除此分类，或点击「添加照片」关联当前相册照片。'
                : '点击上方「添加照片」或在大图查看器右侧详情中将照片归入此人物'}
            </p>
            <div className="flex items-center gap-3 mt-4">
              <button
                onClick={() => setShowAddPhotosModal(true)}
                className="px-4 py-2 rounded-xl bg-primary text-primary-foreground text-xs font-medium shadow-xs"
              >
                立即挑选照片
              </button>
              {currentPerson.photoIds.length > 0 && (
                <button
                  onClick={() => handleDeletePerson(currentPerson.id, currentPerson.name)}
                  className="px-4 py-2 rounded-xl bg-destructive/10 text-destructive hover:bg-destructive/20 text-xs font-medium transition-colors"
                >
                  删除此残留分类
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-3">
            {currentPersonPhotos.map((photo) => {
              const isAvatar = currentPerson.avatarPhotoId === photo.id
              return (
                <div
                  key={photo.id}
                  onContextMenu={onPhotoContextMenu ? (e) => onPhotoContextMenu(e, photo) : undefined}
                  className="group relative rounded-xl overflow-hidden aspect-square bg-muted/40 border border-border/40 shadow-xs hover:shadow-md transition-all duration-200"
                >
                  <div className="h-full cursor-pointer" onClick={() => onSelectPhoto(photo)}>
                    <PhotoThumbnail photo={photo} />
                  </div>

                  {/* Avatar badge */}
                  {isAvatar && (
                    <div className="absolute top-2 left-2 z-10 px-1.5 py-0.5 rounded-full bg-primary/90 text-primary-foreground text-[10px] font-medium shadow-xs backdrop-blur-xs flex items-center gap-1">
                      <span>👑</span>
                      <span>头像</span>
                    </div>
                  )}

                  {/* Hover Actions overlay */}
                  <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-transparent to-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex flex-col justify-between p-2 pointer-events-none">
                    <div className="flex items-center justify-end gap-1 pointer-events-auto">
                      {!isAvatar && (
                        <button
                          onClick={(e) => {
                            e.stopPropagation()
                            handleSetAvatar(photo.id)
                          }}
                          className="px-2 py-1 rounded bg-black/75 hover:bg-black/90 text-white text-[10px] backdrop-blur-xs transition-colors"
                          title="设为人物封面头像"
                        >
                          设为头像
                        </button>
                      )}
                      <button
                        onClick={(e) => {
                          e.stopPropagation()
                          handleRemovePhoto(photo.id)
                        }}
                        className="p-1 rounded bg-destructive hover:bg-red-800 text-white text-[10px] transition-colors"
                        title="从该人物中移除"
                      >
                        ✕
                      </button>
                    </div>

                    <div className="pointer-events-auto">
                      <p className="text-[11px] text-white/95 font-medium truncate drop-shadow-xs">
                        {photo.name}
                      </p>
                      <p className="text-[10px] text-white/70">{photo.dateStr}</p>
                    </div>
                  </div>
                </div>
              )
            })}
          </div>
        )}

        {/* Modal: Add Photos to Person */}
        {showAddPhotosModal && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-xs p-4 select-none animate-in fade-in duration-150">
            <div className="bg-card border border-border text-card-foreground rounded-2xl max-w-2xl w-full max-h-[85vh] flex flex-col shadow-2xl overflow-hidden animate-in zoom-in-95 duration-150">
              <div className="p-4 border-b border-border/60 flex items-center justify-between">
                <div>
                  <h3 className="text-base font-bold text-foreground">
                    为「{currentPerson.name}」添加照片
                  </h3>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    已勾选 {selectedAddPhotoIds.length} 张照片
                  </p>
                </div>
                <button
                  onClick={() => {
                    setShowAddPhotosModal(false)
                    setSelectedAddPhotoIds([])
                  }}
                  className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted transition-colors text-xs"
                >
                  ✕
                </button>
              </div>

              {/* Grid of photos to select */}
              <div className="flex-1 overflow-y-auto p-4 grid grid-cols-4 sm:grid-cols-6 gap-2.5 custom-scrollbar">
                {photos.map((photo) => {
                  const isAlreadyIn = currentPerson.photoIds.includes(photo.id)
                  const isSelected = selectedAddPhotoIds.includes(photo.id)

                  return (
                    <div
                      key={photo.id}
                      onClick={() => {
                        if (isAlreadyIn) return
                        if (isSelected) {
                          setSelectedAddPhotoIds((prev) => prev.filter((id) => id !== photo.id))
                        } else {
                          setSelectedAddPhotoIds((prev) => [...prev, photo.id])
                        }
                      }}
                      className={`relative aspect-square rounded-xl overflow-hidden cursor-pointer border transition-all ${
                        isAlreadyIn
                          ? 'opacity-40 border-border pointer-events-none'
                          : isSelected
                          ? 'ring-2 ring-primary border-transparent shadow-xs'
                          : 'border-border/60 hover:border-primary/50'
                      }`}
                    >
                      <PhotoThumbnail photo={photo} />
                      {isAlreadyIn && (
                        <div className="absolute inset-0 bg-black/60 flex items-center justify-center text-[10px] font-medium text-white">
                          已添加
                        </div>
                      )}
                      {isSelected && (
                        <div className="absolute top-1.5 right-1.5 w-5 h-5 rounded-full bg-primary text-primary-foreground flex items-center justify-center text-xs shadow-xs font-bold">
                          ✓
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>

              {/* Footer */}
              <div className="p-4 border-t border-border/60 flex items-center justify-end gap-2 bg-muted/30">
                <button
                  onClick={() => {
                    setShowAddPhotosModal(false)
                    setSelectedAddPhotoIds([])
                  }}
                  className="px-3.5 py-1.5 rounded-xl border border-border hover:bg-muted text-xs font-medium text-muted-foreground hover:text-foreground transition-colors"
                >
                  取消
                </button>
                <button
                  onClick={handleBatchAddPhotos}
                  disabled={selectedAddPhotoIds.length === 0}
                  className="px-4 py-1.5 rounded-xl bg-primary text-primary-foreground text-xs font-medium shadow-xs disabled:opacity-50 transition-colors"
                >
                  确定添加 ({selectedAddPhotoIds.length})
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    )
  }

  // --- Main View: All People Grid ---
  return (
    <div className="space-y-4">
      {/* Top Toolbar: Compact & Clean */}
      <div className="flex flex-wrap items-center justify-between gap-4 pb-2.5 border-b border-border/50">
        <div className="flex items-center gap-3">
          <h2 className="text-base font-bold tracking-tight text-foreground flex items-center gap-2">
            <span>👥 人物相册</span>
            <span className="text-xs px-2.5 py-0.5 rounded-full bg-primary/10 text-primary font-medium">
              {people.length} 位人物
            </span>
          </h2>
          <span className="text-xs text-muted-foreground hidden sm:inline">
            已智能聚合识别照片面孔，点击人物卡片进入专属回忆相册
          </span>
        </div>

        {/* Action Buttons */}
        <div className="flex items-center gap-2">
          <button
            onClick={() => setShowFaceModelModal(true)}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl album-soft-action border border-indigo-500/30 text-xs font-medium transition-all shadow-2xs active:scale-95"
            title="启动端侧离线深度神经网络自动聚类人脸"
          >
            <span>⚡</span>
            <span>深度人脸聚类</span>
          </button>
          <button
            onClick={() => setIsCreating(true)}
            className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-primary text-primary-foreground text-xs font-medium shadow-xs transition-all active:scale-95"
          >
            <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M8 2v12M2 8h12" /></svg>
            <span>新建人物</span>
          </button>
        </div>
      </div>

      {/* Background Idle Clustering Status Card */}
      {(() => {
        const isAllCompleted = currentIdleState.status === 'completed' && !isForceRunning
        const percent = Math.min(
          100,
          Math.round((currentIdleState.processedCount / Math.max(1, currentIdleState.totalCount)) * 100)
        )

        return (
          <div className="p-3.5 sm:p-4 rounded-2xl bg-card border border-border shadow-xs flex flex-col md:flex-row md:items-center justify-between gap-3.5 text-xs animate-in fade-in duration-150">
            {/* Left: Status Icon & Details */}
            <div className="flex items-start sm:items-center gap-3 min-w-0 flex-1">
              <div
                className={`w-9 h-9 rounded-xl flex items-center justify-center flex-shrink-0 text-base shadow-xs ${
                  isAllCompleted
                    ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border border-emerald-500/30'
                    : currentIdleState.status === 'analyzing'
                    ? 'bg-primary/15 text-primary border border-primary/30 animate-pulse'
                    : currentIdleState.status === 'no_model'
                    ? 'bg-amber-500/15 text-amber-600 dark:text-amber-400 border border-amber-500/30'
                    : 'bg-muted text-foreground border border-border/60'
                }`}
              >
                {isAllCompleted && <span>✓</span>}
                {!isAllCompleted && currentIdleState.status === 'no_model' && <span>⚠️</span>}
                {!isAllCompleted && currentIdleState.status === 'analyzing' && <span>🍃</span>}
                {!isAllCompleted && currentIdleState.status === 'idle' && <span>🍃</span>}
                {!isAllCompleted && currentIdleState.status === 'paused' && <span>⏸️</span>}
                {!isAllCompleted &&
                  (currentIdleState.status === 'uninitialized' || currentIdleState.status === 'error') && (
                    <span>🤖</span>
                  )}
              </div>

              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-bold text-foreground text-sm flex items-center gap-1.5">
                    {isAllCompleted ? (
                      <>
                        <span className="text-emerald-500">✓</span>
                        <span>
                          {currentIdleState.unreadableCount ? '本轮扫描结束' : '人脸扫描与聚类已全部完成'} ({currentIdleState.processedCount}/{currentIdleState.totalCount})
                        </span>
                      </>
                    ) : currentIdleState.status === 'no_model' ? (
                      canRescan ? '离线人脸识别模型已就绪' : '离线人脸识别模型未就绪'
                    ) : currentIdleState.status === 'analyzing' ? (
                      `${isForceRunning ? '全速' : '后台空闲'}扫描归类中 (${currentIdleState.processedCount} / ${currentIdleState.totalCount})`
                    ) : currentIdleState.status === 'paused' ? (
                      `后台空闲聚类暂停中 (${currentIdleState.processedCount} / ${currentIdleState.totalCount})`
                    ) : currentIdleState.status === 'error' ? (
                      '人脸模型装载异常，请重新加载'
                    ) : (
                      `后台空闲聚类就绪 (${currentIdleState.processedCount} / ${currentIdleState.totalCount} 张已扫描)`
                    )}
                  </span>

                  {/* Badges */}
                  <span className="text-[10px] px-2 py-0.5 rounded-full bg-blue-500/10 text-blue-600 dark:text-blue-400 font-medium border border-blue-500/20">
                    ⚡ 增量模式
                  </span>

                  {isAllCompleted ? (
                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 font-bold border border-emerald-500/30">
                      {currentIdleState.unreadableCount ? '可重试' : '扫描完成'}
                    </span>
                  ) : currentIdleState.totalCount > 0 ? (
                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-primary/10 text-primary font-bold border border-primary/20">
                      进度 {percent}%
                    </span>
                  ) : null}

                  {currentIdleState.facesFoundCount > 0 && (
                    <span className="text-[10px] px-2 py-0.5 rounded-full bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 font-medium border border-indigo-500/20">
                      已识别 {currentIdleState.facesFoundCount} 处面孔
                    </span>
                  )}
                </div>

                <p className="text-[11px] text-muted-foreground mt-0.5 truncate">
                  {isAllCompleted && (currentIdleState.facesFoundCount
                    ? `已发现 ${currentIdleState.facesFoundCount} 处面孔。可以合并同一人物或拆出误归的照片。`
                    : currentIdleState.unreadableCount ? '已读取的照片中没有检测到面孔。' : '本次扫描没有检测到面孔，可以手动创建人物相册。')}
                  {!isAllCompleted &&
                    currentIdleState.status === 'no_model' &&
                    (canRescan ? '可使用增量扫描处理待识别的照片。' : '下载约 15.4 MB 的 InsightFace 模型后即可离线识别人脸。')}
                  {!isAllCompleted &&
                    currentIdleState.status === 'analyzing' &&
                    `正在分析: ${currentIdleState.currentPhotoName || '提取面孔特征...'} • 零卡顿避让用户操作`}
                  {!isAllCompleted &&
                    currentIdleState.status === 'idle' &&
                    '静止 4 秒即平滑切片推进 • 内置 15 秒保底心跳保障绝不卡死'}
                  {!isAllCompleted &&
                    currentIdleState.status === 'paused' &&
                    '正在检查或切换相册来源，确认后将继续扫描'}
                </p>

                {!!currentIdleState.unreadableCount && <p className="mt-1 text-xs text-muted-foreground">
                  有 {currentIdleState.unreadableCount} 张照片读取失败。请检查文件或连接，再点「立即增量聚类」重试。
                </p>}

                {/* Persistent Progress Bar */}
                {currentIdleState.totalCount > 0 && (
                  <div className="flex items-center gap-2.5 mt-2 w-full max-w-md">
                    <div className="flex-1 h-2 rounded-full bg-muted overflow-hidden border border-border/40">
                      <div
                        className={`h-full rounded-full transition-all duration-300 ${
                          isAllCompleted
                            ? 'bg-emerald-500'
                            : currentIdleState.status === 'analyzing'
                            ? 'bg-primary animate-pulse'
                            : 'bg-primary/70'
                        }`}
                        style={{ width: `${percent}%` }}
                      />
                    </div>
                    <span className="text-[10px] font-mono text-muted-foreground shrink-0 font-medium">
                      {percent}%
                    </span>
                  </div>
                )}
              </div>
            </div>

        {/* Right: Toggle, Help & Actions */}
        <div className="flex flex-wrap items-center gap-2.5 sm:self-center">
          <button
            type="button"
            role="switch"
            aria-checked={currentIdleState.enabled}
            onClick={() => IdleClusterService.getInstance().setEnabled(!currentIdleState.enabled)}
            className="flex items-center gap-1.5 select-none text-xs text-muted-foreground hover:text-foreground mr-1"
          >
            后台自动
            <span className={`inline-flex h-5 w-9 items-center rounded-full transition-colors ${currentIdleState.enabled ? 'bg-primary' : 'bg-slate-500'}`}>
              <span className={`h-3.5 w-3.5 rounded-full bg-white shadow transition-transform ${currentIdleState.enabled ? 'translate-x-[19px]' : 'translate-x-[3px]'}`} />
            </span>
          </button>

          {/* Explanation Button */}
          <button
            onClick={() => setShowIdleHelpModal(true)}
            className="flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-muted/60 hover:bg-muted text-muted-foreground hover:text-foreground text-xs font-medium transition-colors"
            title="查看什么是空闲状态及保底心跳机制"
          >
            <span>💡</span>
            <span>什么是空闲？</span>
          </button>

          <button onClick={handleResetAndRecluster} disabled={groupActionsBusy}
            title="使用本机已缓存的面孔更新自动分组，保留照片和人工整理"
            className="px-3 py-1.5 rounded-xl bg-muted text-foreground text-xs font-medium disabled:opacity-50">用缓存重新分组</button>
          <button onClick={handleClearAutoAndRescan} disabled={groupActionsBusy || !photos.length}
            title="清空旧的自动归类与人脸缓存，使用 InsightFace 512 维模型重新全量扫描"
            className="px-3 py-1.5 rounded-xl bg-muted text-foreground text-xs font-medium disabled:opacity-50">清空旧归类并重扫</button>
          {modelMissing && !canRescan ? (
            <button onClick={() => setShowFaceModelModal(true)}
              className="px-3 py-1.5 rounded-xl bg-primary text-primary-foreground text-xs font-medium">下载模型</button>
          ) : (
            <button onClick={handleForceRun} disabled={groupActionsBusy}
              className="px-3 py-1.5 rounded-xl bg-primary text-primary-foreground text-xs font-medium shadow-xs disabled:opacity-50"
              title="跳过空闲等待，全速增量分析剩余照片并实时归入人物库">
              {isForceRunning ? '聚类中...' : '立即增量聚类'}
            </button>
          )}
            </div>
          </div>
        )
      })()}

      <div className="rounded-xl border border-border/60 bg-card p-3 text-xs text-muted-foreground space-y-2">
        <p>缓存重分只更新自动分组，可以离线使用。首次重分前会在本机备份此相册的旧版人物，照片和已标记的人工整理都会保留。</p>
        <button className="rounded-lg bg-muted text-foreground px-3 py-1.5" onClick={openArchive}>查看旧分组备份</button>
        <div className="flex flex-wrap items-center gap-2">
          <button className="rounded-lg bg-muted text-foreground px-3 py-1.5 disabled:opacity-50"
            disabled={groupActionsBusy || !photos.length || !canRescan}
            onClick={handleRetryLegacy}>补扫旧版漏检</button>
          <p>只重读旧版未检出面孔的照片和待扫描照片。需要离线模型，耗时取决于文件大小和相册来源。</p>
        </div>
        {archiveSource && viewArchive === archiveSource && <section className="pt-2 space-y-2">
          <div className="flex justify-between"><h3 className="font-semibold text-foreground">此相册的旧分组备份</h3>
            <button className="px-2 text-foreground" onClick={() => setViewArchive(null)}>收起</button></div>
          {!archived.length && <p>此相册暂无旧版人物备份。</p>}
          {archived.map(old => {
            const kept = findRestoredPerson(people, old)
            const avatar = old.avatarPhotoId && photoMap.get(old.avatarPhotoId)
            return <details key={old.id} className="rounded-lg border border-border p-2">
              <summary className="cursor-pointer text-foreground">{old.name} · {old.photoIds.length} 张照片</summary>
              <div className="flex items-start gap-3 mt-2">
                {avatar && <div className="h-12 w-12 shrink-0 rounded-full overflow-hidden"><PhotoThumbnail photo={avatar} alt={old.name + '的旧头像'} /></div>}
                <div className="min-w-0"><p>原头像 · {old.avatarPhotoId || '未设置'}</p>
                  <ul className="my-2 max-h-32 overflow-auto break-all">{old.photoIds.map(id => <li key={id}>{id}</li>)}</ul>
                  <button disabled={!!kept || groupActionsBusy} className="rounded-lg px-3 py-1.5 bg-primary text-primary-foreground disabled:opacity-50"
                    onClick={() => { if (commit(() => restoreArchivedPerson(old.id))) onToast('已恢复为手动人物，原有照片和头像已保留。') }}>
                    {kept ? '已保留在当前相册' : '恢复为手动人物'}
                  </button>
                </div>
              </div>
            </details>
          })}
        </section>}
      </div>

      {/* Create Person Inline Modal/Card */}
      {isCreating && (
        <div className="p-3.5 rounded-2xl bg-muted/40 border border-primary/40 flex items-center gap-3 shadow-sm animate-in fade-in duration-200">
          <span className="text-2xl">👤</span>
          <input
            type="text"
            placeholder="输入人物姓名（如 妈妈、张三、老友）..."
            value={newPersonName}
            onChange={(e) => setNewPersonName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') handleCreatePerson()
              if (e.key === 'Escape') setIsCreating(false)
            }}
            autoFocus
            className="flex-1 px-3 py-1.5 text-xs rounded-xl bg-background border border-border focus:border-primary focus:outline-none"
          />
          <button
            onClick={() => handleCreatePerson()}
            className="px-3 py-1.5 rounded-xl bg-primary text-primary-foreground text-xs font-medium shadow-xs"
          >
            确定创建
          </button>
          <button
            onClick={() => setIsCreating(false)}
            className="px-3 py-1.5 rounded-xl bg-muted text-muted-foreground hover:text-foreground text-xs"
          >
            取消
          </button>
        </div>
      )}

      {/* People Grid */}
      {displayPeople.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-20 text-muted-foreground">
          <div className="text-5xl mb-4 opacity-40">👥</div>
          <p className="text-base font-semibold text-foreground">暂无人物分类</p>
          <p className="text-xs text-muted-foreground/80 mt-1 max-w-sm text-center">
            可下载模型并扫描照片，或使用已经识别的面孔重新分组。没有面孔记录时也可以手动新建人物。
          </p>
          <div className="flex flex-wrap justify-center items-center gap-3 mt-5">
            <button
              onClick={handleResetAndRecluster}
              disabled={groupActionsBusy}
              className="px-4 py-2 rounded-xl bg-primary text-primary-foreground text-xs font-medium shadow-xs flex items-center gap-1.5"
            >
              <span>🔄</span>
              <span>立即全量聚类（使用缓存）</span>
            </button>
            <button
              onClick={() => setIsCreating(true)}
              className="px-4 py-2 rounded-xl bg-muted text-foreground text-xs font-medium border border-border/60 hover:bg-muted/80"
            >
              ➕ 手动新建人物
            </button>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-4">
          {displayPeople.map((person) => {
            const validCount = person.photoIds.filter((id) => photoMap.has(id)).length
            const avatarPhoto = person.avatarPhotoId && photoMap.has(person.avatarPhotoId)
              ? photoMap.get(person.avatarPhotoId)
              : person.photoIds.find((id) => photoMap.has(id))
              ? photoMap.get(person.photoIds.find((id) => photoMap.has(id))!)
              : null

            return (
              <div
                key={person.id}
                onClick={() => setSelectedPersonId(person.id)}
                className="group relative flex flex-col items-center p-4 rounded-2xl bg-card hover:bg-muted/40 border border-border/50 hover:border-primary/40 shadow-xs hover:shadow-md cursor-pointer transition-all duration-200"
              >
                {/* Avatar Circle */}
                <div className="relative w-24 h-24 sm:w-28 sm:h-28 rounded-full overflow-hidden bg-primary/10 border-2 border-border group-hover:border-primary/60 transition-all flex items-center justify-center shadow-inner mb-3">
                  {avatarPhoto ? <PhotoThumbnail photo={avatarPhoto} alt={person.name} /> : (
                    <span className="text-3xl opacity-50 select-none">👤</span>
                  )}
                </div>

                {/* Name */}
                <h3 className="text-sm font-bold text-foreground text-center truncate max-w-full group-hover:text-primary transition-colors">
                  {person.name}
                </h3>

                {/* Photo Count */}
                <span className="text-[11px] text-muted-foreground mt-0.5 font-medium">
                  {validCount > 0
                    ? `${validCount} 张照片`
                    : person.photoIds.length > 0
                    ? '当前无匹配照片'
                    : '0 张照片'}
                </span>

                {/* Delete button on hover */}
                <button
                  onClick={(e) => {
                    e.stopPropagation()
                    handleDeletePerson(person.id, person.name)
                  }}
                  className="absolute top-2.5 right-2.5 p-1 rounded-lg album-remove opacity-0 group-hover:opacity-100 transition-all"
                  title="删除人物"
                >
                  <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                  </svg>
                </button>
              </div>
            )
          })}
        </div>
      )}


      {/* Help Modal: What is Idle & Guarantee of Never Getting Stuck */}
      {showIdleHelpModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-xs p-4 select-none animate-in fade-in duration-150">
          <div className="bg-card text-foreground border border-border rounded-2xl max-w-xl w-full p-6 shadow-2xl flex flex-col gap-4 animate-in zoom-in-95 duration-150">
            {/* Modal Header */}
            <div className="flex items-center justify-between pb-3 border-b border-border/60">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-xl bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 flex items-center justify-center text-lg">
                  🍃
                </div>
                <div>
                  <h3 className="text-base font-bold text-foreground">
                    后台空闲自动聚类与防卡死机制
                  </h3>
                  <p className="text-[11px] text-muted-foreground">
                    零感知端侧运算，毫秒级避让与进度保证
                  </p>
                </div>
              </div>
              <button
                onClick={() => setShowIdleHelpModal(false)}
                className="p-1 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted transition-colors text-sm"
              >
                ✕
              </button>
            </div>

            {/* Modal Body */}
            <div className="space-y-4 text-xs text-foreground/90 overflow-y-auto max-h-[60vh] pr-1">
              {/* Question 1: How idle is defined */}
              <div className="p-3.5 rounded-xl bg-muted/40 border border-border/50 space-y-2">
                <div className="flex items-center gap-2 font-bold text-foreground text-sm">
                  <span>🌿</span>
                  <h4>一、怎么才算“空闲”？</h4>
                </div>
                <ul className="space-y-1.5 text-muted-foreground pl-5 list-disc leading-relaxed">
                  <li>
                    <strong className="text-foreground">全量交互毫秒级避让</strong>：系统实时监听鼠标位移、按键、滚轮、触控与页面滚动。只要您在操作相册，后台聚类会在 1 毫秒内让出计算资源，保证界面操作 0 卡顿。
                  </li>
                  <li>
                    <strong className="text-foreground">4 秒交互防抖（Debounce）</strong>：当您停止操作超过 4 秒无动作时，系统判定您已进入阅读或静止状态，自动唤醒空闲切片流水线。
                  </li>
                  <li>
                    <strong className="text-foreground">单张微切片（Time-Slicing）</strong>：每次空闲仅提取 1 张照片的面孔特征（耗时仅数十毫秒），随后立即通过定时器让出主线程事件循环重绘，绝不抢占 UI 渲染。
                  </li>
                  <li>
                    <strong className="text-foreground">切换页面时继续扫描。</strong> 浏览大图或幻灯片时，后台仍可识别人脸。检查或更换相册来源时会暂停扫描。
                  </li>
                </ul>
              </div>

              {/* Question 2: Why it will never get stuck */}
              <div className="p-3.5 rounded-xl bg-muted/40 border border-border/50 space-y-2">
                <div className="flex items-center gap-2 font-bold text-foreground text-sm">
                  <span>🛡️</span>
                  <h4>二、会不会永远不会自动聚类？（为什么绝不卡死）</h4>
                </div>
                <ul className="space-y-1.5 text-muted-foreground pl-5 list-disc leading-relaxed">
                  <li>
                    <strong className="text-foreground">15 秒保底心跳推进机制</strong>：即便您一直在相册中持续微小移动鼠标、永远达不到连续 4 秒完全静止，内置的 15 秒心跳保底机制也会在两次动作微隙强行推进单张切片。因此<span className="text-emerald-600 dark:text-emerald-400 font-semibold">聚类进度绝不会无限等待，必然稳定向前！</span>
                  </li>
                  <li>
                    <strong className="text-foreground">IndexedDB 向量持久化</strong>：每张分析完的照片其 128 维人脸数学特征向量即刻写入本地持久数据库。即使中途关闭相册或刷新，已分析成果永远保留，下次打开直接从断点继续，绝不从 0 重来。
                  </li>
                  <li>
                    <strong className="text-foreground">坏图与免死标记</strong>：如遇损坏文件、无脸照片或加载超时的图片，自动写入跳过缓存，绝不反复死磕某一张图片导致死循环。
                  </li>
                  <li>
                    <strong className="text-foreground">支持随时一键全速聚类</strong>：若您不想等待空闲切片，随时点击「立即全速聚类」按钮，相册将在数秒内全速连续识别并完成归整。
                  </li>
                </ul>
              </div>
            </div>

            {/* Modal Footer */}
            <div className="pt-2 border-t border-border/50 flex items-center justify-end">
              <button
                onClick={() => setShowIdleHelpModal(false)}
                className="px-4 py-2 rounded-xl bg-primary text-primary-foreground text-xs font-medium shadow-xs transition-colors"
              >
                我知道了
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Offline Face Model & Clustering Modal */}
      {showFaceModelModal && (
        <React.Suspense fallback={null}>
          <FaceModelModal
            photos={photos}
            idleState={currentIdleState}
            scanIncomplete={scanIncomplete}
            onClose={() => setShowFaceModelModal(false)}
            onToast={onToast}
          />
        </React.Suspense>
      )}
    </div>
  )
}
