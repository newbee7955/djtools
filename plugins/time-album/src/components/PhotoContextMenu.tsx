import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { PhotoItem } from '../types/album'
import {
  formatPhotoFileSize,
  validatePhotoFileName,
  type PhotoContextMenuAction
} from '../lib/photo-actions'

interface PhotoContextMenuProps {
  photo: PhotoItem
  x: number
  y: number
  isLocal: boolean
  onAction: (action: PhotoContextMenuAction, photo: PhotoItem) => void
  onClose: () => void
}

export const PhotoContextMenu: React.FC<PhotoContextMenuProps> = ({
  photo,
  x,
  y,
  isLocal,
  onAction,
  onClose
}) => {
  const menuRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ left: x, top: y })

  useLayoutEffect(() => {
    const el = menuRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const pad = 8
    const left = Math.max(pad, Math.min(x, window.innerWidth - rect.width - pad))
    const top = Math.max(pad, Math.min(y, window.innerHeight - rect.height - pad))
    setPos({ left, top })
  }, [x, y, photo.id])

  useEffect(() => {
    const handlePointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose()
      }
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    const handleDismiss = () => onClose()

    window.addEventListener('mousedown', handlePointerDown, true)
    window.addEventListener('keydown', handleKeyDown, true)
    window.addEventListener('resize', handleDismiss)
    window.addEventListener('blur', handleDismiss)
    return () => {
      window.removeEventListener('mousedown', handlePointerDown, true)
      window.removeEventListener('keydown', handleKeyDown, true)
      window.removeEventListener('resize', handleDismiss)
      window.removeEventListener('blur', handleDismiss)
    }
  }, [onClose])

  const trigger = (action: PhotoContextMenuAction) => {
    onClose()
    onAction(action, photo)
  }

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label={`照片操作菜单：${photo.name}`}
      style={{ left: pos.left, top: pos.top }}
      onContextMenu={(e) => e.preventDefault()}
      className="fixed z-[70] w-52 rounded-xl border border-border bg-card/98 text-card-foreground shadow-2xl backdrop-blur-md py-1.5 text-xs select-none animate-in fade-in zoom-in-95 duration-100"
    >
      {/* Header summary */}
      <div className="px-3 py-1.5 border-b border-border/60 mb-1">
        <p className="font-semibold text-foreground truncate" title={photo.name}>
          {photo.name}
        </p>
        <p className="text-[10px] text-muted-foreground mt-0.5 flex items-center justify-between gap-2">
          <span>{photo.dateStr}</span>
          <span>{formatPhotoFileSize(photo.size)}</span>
        </p>
      </div>

      {/* View / Discovery group */}
      <MenuItem icon="👁️" label="查看原图" onClick={() => trigger('view')} />
      <MenuItem icon="▶️" label="从此张开始放映" onClick={() => trigger('slideshow')} />
      <MenuItem icon="🔍" label="查找相似照片" onClick={() => trigger('similar')} />

      <div className="my-1 border-t border-border/60" />

      {/* Copy / Locate group */}
      <MenuItem icon="📋" label="复制图片" onClick={() => trigger('copy-image')} />
      <MenuItem icon="📝" label="复制文件名" onClick={() => trigger('copy-name')} />
      {isLocal && (
        <>
          <MenuItem icon="📂" label="复制完整路径" onClick={() => trigger('copy-path')} />
          <MenuItem icon="📁" label="在文件夹中显示" onClick={() => trigger('show-in-folder')} />
        </>
      )}

      {/* Local file edit group */}
      {isLocal && (
        <>
          <div className="my-1 border-t border-border/60" />
          <MenuItem icon="✏️" label="重命名..." onClick={() => trigger('rename')} />
          <MenuItem icon="🗑️" label="删除照片" danger onClick={() => trigger('delete')} />
        </>
      )}
    </div>
  )
}

const MenuItem: React.FC<{
  icon: string
  label: string
  danger?: boolean
  onClick: () => void
}> = ({ icon, label, danger, onClick }) => (
  <button
    type="button"
    role="menuitem"
    onClick={onClick}
    className={`w-full px-3 py-1.5 flex items-center gap-2.5 text-left transition-colors ${
      danger
        ? 'text-destructive hover:bg-destructive/10 font-medium'
        : 'text-foreground hover:bg-muted/80'
    }`}
  >
    <span className="w-4 text-center shrink-0">{icon}</span>
    <span className="truncate">{label}</span>
  </button>
)

interface RenamePhotoModalProps {
  photo: PhotoItem
  existingNames: Set<string>
  onConfirm: (newName: string) => Promise<void>
  onClose: () => void
}

export const RenamePhotoModal: React.FC<RenamePhotoModalProps> = ({
  photo,
  existingNames,
  onConfirm,
  onClose
}) => {
  const [value, setValue] = useState(photo.name)
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.focus()
    const dotIdx = photo.name.lastIndexOf('.')
    el.setSelectionRange(0, dotIdx > 0 ? dotIdx : photo.name.length)
  }, [photo.name])

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (submitting) return
    const check = validatePhotoFileName(value, photo.name)
    if (check.ok === false) {
      setError(check.error)
      return
    }
    const lowerTarget = check.name.toLowerCase()
    const sameCaseChange = lowerTarget === photo.name.toLowerCase()
    if (!sameCaseChange && existingNames.has(lowerTarget)) {
      setError('当前目录下已存在同名文件，请换一个名称')
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      await onConfirm(check.name)
      onClose()
    } catch (err: any) {
      setError(err?.message || '重命名失败，请重试')
      setSubmitting(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center bg-black/65 backdrop-blur-xs p-4 select-none"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose()
      }}
    >
      <form
        onSubmit={submit}
        className="w-full max-w-md rounded-2xl border border-border bg-card text-card-foreground shadow-2xl p-5 space-y-4 animate-in fade-in zoom-in-95 duration-150"
      >
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-bold text-foreground flex items-center gap-2">
            <span>✏️</span>
            <span>重命名照片</span>
          </h3>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="p-1 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted text-xs"
          >
            ✕
          </button>
        </div>

        <div className="space-y-2">
          <label className="block text-xs text-muted-foreground" htmlFor="rename-photo-input">
            请输入新的文件名（保留扩展名以确保图片正常打开）：
          </label>
          <input
            id="rename-photo-input"
            ref={inputRef}
            type="text"
            value={value}
            disabled={submitting}
            onChange={(e) => {
              setValue(e.target.value)
              if (error) setError(null)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && !submitting) onClose()
            }}
            className="w-full px-3 py-2 rounded-xl border border-border bg-background text-sm text-foreground focus:outline-none focus:border-primary"
          />
          {error && <p className="text-xs text-destructive">{error}</p>}
        </div>

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="px-3.5 py-1.5 rounded-xl border border-border text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
          >
            取消
          </button>
          <button
            type="submit"
            disabled={submitting}
            className="px-4 py-1.5 rounded-xl bg-primary text-primary-foreground text-xs font-semibold shadow-xs disabled:opacity-50 transition-colors"
          >
            {submitting ? '正在重命名...' : '确认重命名'}
          </button>
        </div>
      </form>
    </div>
  )
}
