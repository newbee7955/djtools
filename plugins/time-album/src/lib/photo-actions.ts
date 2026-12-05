import type { PersonProfile, PhotoItem } from '../types/album'

const INVALID_FILENAME_RE = /[<>:"/\\|?*\u0000-\u001f]/
const RESERVED_WIN_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i

/** Validate a new file name for a local photo (basename only, no directory segments). */
export function validatePhotoFileName(rawName: string, currentName: string): { ok: true; name: string } | { ok: false; error: string } {
  const name = rawName.trim()
  if (!name) return { ok: false, error: '文件名不能为空' }
  if (name === '.' || name === '..') return { ok: false, error: '文件名无效' }
  if (INVALID_FILENAME_RE.test(name)) {
    return { ok: false, error: '文件名不能包含 \\ / : * ? " < > | 等特殊字符' }
  }
  if (/[. ]$/.test(name)) {
    return { ok: false, error: '文件名不能以空格或句点结尾' }
  }
  if (RESERVED_WIN_NAME_RE.test(name)) {
    return { ok: false, error: '文件名不能使用系统保留名称' }
  }
  if (name.length > 200) {
    return { ok: false, error: '文件名过长（最多 200 个字符）' }
  }
  if (name === currentName) {
    return { ok: false, error: '新文件名与原文件名相同' }
  }
  return { ok: true, name }
}

/** Replace only the basename in a relative path while preserving parent subdirectories. */
export function buildRenamedRelativePath(relativePath: string, newName: string): string {
  const normalized = relativePath.replace(/\\/g, '/')
  const lastSlash = normalized.lastIndexOf('/')
  return lastSlash >= 0 ? `${normalized.slice(0, lastSlash + 1)}${newName}` : newName
}

/** Combine local album directory and relative path into a copyable native-style path. */
export function formatFullLocalPath(directory: string, relativePath: string): string {
  if (!directory) return relativePath
  const sep = directory.includes('\\') ? '\\' : '/'
  const cleanDir = directory.replace(/[/\\]+$/, '')
  const cleanRel = relativePath.replace(/^[/\\]+/, '').replace(/[/\\]+/g, sep)
  return `${cleanDir}${sep}${cleanRel}`
}

/** Remap photo IDs inside PersonProfile list after a photo is renamed. */
export function remapPeopleAfterRename(
  people: PersonProfile[],
  oldId: string,
  newId: string
): { people: PersonProfile[]; changed: boolean } {
  if (oldId === newId) return { people, changed: false }
  let changed = false
  const next = people.map((p) => {
    const hasPhoto = p.photoIds.includes(oldId)
    const hasAvatar = p.avatarPhotoId === oldId
    const hasFaceRef = Boolean(p.faceRefs?.some((r) => r.photoId === oldId))
    const hasExcluded = Boolean(p.excludedPhotoIds?.includes(oldId))
    if (!hasPhoto && !hasAvatar && !hasFaceRef && !hasExcluded) return p
    changed = true
    return {
      ...p,
      photoIds: Array.from(new Set(p.photoIds.map((id) => (id === oldId ? newId : id)))),
      avatarPhotoId: hasAvatar ? newId : p.avatarPhotoId,
      faceRefs: p.faceRefs?.map((r) => (r.photoId === oldId ? { ...r, photoId: newId } : r)),
      excludedPhotoIds: p.excludedPhotoIds
        ? Array.from(new Set(p.excludedPhotoIds.map((id) => (id === oldId ? newId : id))))
        : p.excludedPhotoIds,
      updatedAt: Date.now()
    }
  })
  return { people: changed ? next : people, changed }
}

/** Remove a deleted photo ID from every PersonProfile cleanly. */
export function removePhotoFromPeople(
  people: PersonProfile[],
  photoId: string
): { people: PersonProfile[]; changed: boolean } {
  let changed = false
  const next = people.map((p) => {
    const hasPhoto = p.photoIds.includes(photoId)
    const hasAvatar = p.avatarPhotoId === photoId
    const hasFaceRef = Boolean(p.faceRefs?.some((r) => r.photoId === photoId))
    const hasExcluded = Boolean(p.excludedPhotoIds?.includes(photoId))
    if (!hasPhoto && !hasAvatar && !hasFaceRef && !hasExcluded) return p
    changed = true
    const photoIds = p.photoIds.filter((id) => id !== photoId)
    return {
      ...p,
      photoIds,
      avatarPhotoId: hasAvatar ? photoIds[0] : p.avatarPhotoId,
      faceRefs: p.faceRefs?.filter((r) => r.photoId !== photoId),
      excludedPhotoIds: p.excludedPhotoIds?.filter((id) => id !== photoId),
      updatedAt: Date.now()
    }
  })
  return { people: changed ? next : people, changed }
}

/** Remap user tag dictionary key after a photo is renamed. */
export function remapUserTagsAfterRename(
  tagsMap: Record<string, string[]>,
  oldId: string,
  newId: string
): { tagsMap: Record<string, string[]>; changed: boolean } {
  if (oldId === newId || !Object.prototype.hasOwnProperty.call(tagsMap, oldId)) {
    return { tagsMap, changed: false }
  }
  const next = { ...tagsMap }
  next[newId] = next[oldId]
  delete next[oldId]
  return { tagsMap: next, changed: true }
}

/** Remove a deleted photo key from user tag dictionary. */
export function removePhotoFromUserTags(
  tagsMap: Record<string, string[]>,
  photoId: string
): { tagsMap: Record<string, string[]>; changed: boolean } {
  if (!Object.prototype.hasOwnProperty.call(tagsMap, photoId)) {
    return { tagsMap, changed: false }
  }
  const next = { ...tagsMap }
  delete next[photoId]
  return { tagsMap: next, changed: true }
}

/** Copy an image URL or data URL to the browser clipboard as PNG. */
export async function copyImageViaBrowserClipboard(src: string): Promise<void> {
  if (typeof navigator === 'undefined' || !navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
    throw new Error('当前环境不支持剪贴板写入图片')
  }
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image()
    if (/^https?:/i.test(src)) el.crossOrigin = 'anonymous'
    el.onload = () => resolve(el)
    el.onerror = () => reject(new Error('无法加载图片内容'))
    el.src = src
  })
  const width = img.naturalWidth || img.width
  const height = img.naturalHeight || img.height
  if (!width || !height) throw new Error('图片尺寸无效')
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('无法创建图片画布')
  ctx.drawImage(img, 0, 0, width, height)
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
  canvas.width = canvas.height = 0
  if (!blob) throw new Error('图片编码失败')
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
}

/** Copy plain text to clipboard with fallback. */
export async function copyTextToClipboard(text: string): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text)
    return
  }
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  document.body.appendChild(textarea)
  textarea.select()
  try {
    const ok = document.execCommand('copy')
    if (!ok) throw new Error('复制失败')
  } finally {
    document.body.removeChild(textarea)
  }
}

export function formatPhotoFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export type PhotoContextMenuAction =
  | 'view'
  | 'slideshow'
  | 'similar'
  | 'copy-image'
  | 'copy-name'
  | 'copy-path'
  | 'show-in-folder'
  | 'rename'
  | 'delete'

export interface PhotoContextMenuState {
  photo: PhotoItem
  x: number
  y: number
}
