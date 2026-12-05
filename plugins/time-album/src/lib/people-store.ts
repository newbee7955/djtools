import type { PersonProfile } from '../types/album'
import type { AlbumSource } from './s3-types'

const PEOPLE_STORAGE_KEY = 'doujiao_album_people_v1'
const PHOTO_USER_TAGS_KEY = 'doujiao_album_user_tags_v1'
const ARCHIVE_PREFIX = 'doujiao_album_legacy_people_v1:'
let archiveKey: string | undefined
let peopleReadable = true

/** Local sources use the directory actually returned by the workspace. */
export function setPeopleArchiveSource(source: AlbumSource): void {
  const parts = source.type === 'local'
    ? source.path && ['local', source.path]
    : source.profileId && source.bucket && ['s3', source.profileId, source.bucket, source.prefix || '']
  archiveKey = parts ? ARCHIVE_PREFIX + JSON.stringify(parts) : undefined
}

export function getPeopleArchiveSourceKey(): string | undefined {
  return archiveKey
}

function parseArchive(raw: string): PersonProfile[] {
  const people = JSON.parse(raw)
  if (!Array.isArray(people) || !people.every(p => p && typeof p.id === 'string' &&
    typeof p.name === 'string' && Array.isArray(p.photoIds) && p.photoIds.every((id: unknown) => typeof id === 'string'))) {
    throw new Error('旧分组备份格式有误')
  }
  return people
}

function readArchive(key: string): { people: PersonProfile[]; nextKey: string } {
  const people: PersonProfile[] = []
  for (let i = 0; ; i++) {
    const nextKey = i ? key + ':' + i : key
    const raw = localStorage.getItem(nextKey)
    if (raw === null) return { people, nextKey }
    for (const person of parseArchive(raw)) people.push(person)
  }
}

/** Fail closed if a write fails or an existing snapshot is damaged. */
export function archiveLegacyPeople(people: PersonProfile[]): void {
  const legacy = people.filter(person => !person.grouping)
  if (!legacy.length) return
  if (!archiveKey) throw new Error('无法确定相册来源，已取消重分。')
  try {
    const { people: archived, nextKey } = readArchive(archiveKey)
    const known = new Set(archived.map(p => p.id))
    const missing = legacy.filter(p => !known.has(p.id))
    if (!missing.length) return
    const raw = JSON.stringify(missing)
    localStorage.setItem(nextKey, raw)
    if (localStorage.getItem(nextKey) !== raw) throw new Error('备份未保存')
  } catch {
    throw new Error('无法保存或确认旧分组备份，已取消重分。现有分组保持不变。')
  }
}

export function getArchivedPeople(): PersonProfile[] {
  if (!archiveKey) return []
  try { return readArchive(archiveKey).people } catch { throw new Error('此相册的旧分组备份无法读取。') }
}

export function getStoredPeople(): PersonProfile[] {
  try {
    const raw = localStorage.getItem(PEOPLE_STORAGE_KEY)
    const parsed = raw === null ? [] : JSON.parse(raw)
    if (!Array.isArray(parsed)) throw new Error('人物分组格式有误')
    peopleReadable = true
    return parsed
  } catch {
    peopleReadable = false
    return []
  }
}

export function saveAllPeople(people: PersonProfile[]): void {
  if (!peopleReadable) throw new Error('现有人物分组无法读取，已停止保存以保护原数据。')
  try {
    localStorage.setItem(PEOPLE_STORAGE_KEY, JSON.stringify(people))
  } catch {
    throw new Error('人物分组保存失败，请检查本地存储空间。')
  }
}

function markManual(person: PersonProfile): void {
  person.grouping = 'manual'
  person.updatedAt = Date.now()
}

function newManualPerson(name: string, photoIds: string[], count: number): PersonProfile {
  const now = Date.now()
  return {
    id: `person_${now}_${Math.random().toString(36).slice(2, 9)}`,
    name: name.trim() || `人物 ${count + 1}`, grouping: 'manual',
    photoIds: [...new Set(photoIds)], avatarPhotoId: photoIds[0], createdAt: now, updatedAt: now
  }
}

export function createPerson(name: string, initialPhotoIds: string[] = []): PersonProfile {
  const people = getStoredPeople()
  const newPerson = newManualPerson(name, initialPhotoIds, people.length)
  saveAllPeople([...people, newPerson])
  return newPerson
}

function editPerson(id: string, edit: (p: PersonProfile) => void): boolean {
  const people = getStoredPeople()
  const p = people.find(person => person.id === id)
  if (!p) throw new Error('找不到此人物，请重新选择。')
  edit(p)
  markManual(p)
  saveAllPeople(people)
  return true
}

export function renamePerson(personId: string, newName: string): boolean {
  return editPerson(personId, p => { p.name = newName.trim() || p.name })
}

export function setPersonAvatar(personId: string, photoId: string): boolean {
  return editPerson(personId, p => {
    if (!p.photoIds.includes(photoId)) throw new Error('请从此人物现有的照片中选择头像。')
    p.avatarPhotoId = photoId
  })
}

export function deletePerson(personId: string): boolean {
  const people = getStoredPeople()
  const filtered = people.filter(p => p.id !== personId)
  if (filtered.length === people.length) return false
  saveAllPeople(filtered)
  return true
}

export function addPhotosToPerson(personId: string, photoIds: string[]): boolean {
  return editPerson(personId, p => {
    const added = new Set(photoIds)
    p.photoIds = [...new Set([...p.photoIds, ...added])]
    p.avatarPhotoId ||= p.photoIds[0]
    p.excludedPhotoIds = (p.excludedPhotoIds || []).filter(id => !added.has(id))
  })
}

export function addPhotoToPerson(personId: string, photoId: string): boolean {
  return addPhotosToPerson(personId, [photoId])
}

function removeFromGroup(p: PersonProfile, removed: Set<string>): void {
  p.photoIds = p.photoIds.filter(id => !removed.has(id))
  if (p.avatarPhotoId && removed.has(p.avatarPhotoId)) p.avatarPhotoId = p.photoIds[0]
  p.faceRefs = (p.faceRefs || []).filter(ref => !removed.has(ref.photoId))
  p.excludedPhotoIds = [...new Set([...(p.excludedPhotoIds || []), ...removed])]
}

export function removePhotoFromPerson(personId: string, photoId: string): boolean {
  return editPerson(personId, p => removeFromGroup(p, new Set([photoId])))
}

export function splitPerson(personId: string, photoIds: string[], name: string): PersonProfile {
  const people = getStoredPeople()
  const source = people.find(p => p.id === personId)
  if (!source || !photoIds.length || photoIds.some(id => !source.photoIds.includes(id))) {
    throw new Error('所选照片已变更，请重新选择。')
  }
  const moved = new Set(photoIds)
  const person = newManualPerson(name, photoIds, people.length)
  person.faceRefs = (source.faceRefs || []).filter(ref => moved.has(ref.photoId))
  removeFromGroup(source, moved)
  markManual(source)
  saveAllPeople([...people, person])
  return person
}

export function mergePeople(targetId: string, sourceId: string): void {
  const people = getStoredPeople()
  const target = people.find(p => p.id === targetId)
  const source = people.find(p => p.id === sourceId)
  if (!target || !source || target === source) throw new Error('请选择两个不同的人物。')

  const faces = new Map<string, number>()
  for (const ref of [...(target.faceRefs || []), ...(source.faceRefs || [])]) {
    if (faces.has(ref.photoId) && faces.get(ref.photoId) !== ref.faceIndex) {
      throw new Error(`未合并。「${ref.photoId}」在这两个分组中标记了不同面孔。请先移除认错的照片。`)
    }
    faces.set(ref.photoId, ref.faceIndex)
  }
  const included = new Set([...target.photoIds, ...source.photoIds])
  const excluded = new Set([...(target.excludedPhotoIds || []), ...(source.excludedPhotoIds || [])])
  for (const id of excluded) {
    if (included.has(id)) throw new Error(`未合并。「${id}」曾从一组手动移除。请先检查这张照片在两组的归属。`)
  }
  target.photoIds = [...included]
  target.avatarPhotoId ||= source.avatarPhotoId || target.photoIds[0]
  target.faceRefs = Array.from(faces, ([photoId, faceIndex]) => ({ photoId, faceIndex }))
  target.excludedPhotoIds = [...excluded]
  markManual(target)
  saveAllPeople(people.filter(p => p.id !== sourceId))
}

export function findRestoredPerson(people: PersonProfile[], archived: PersonProfile): PersonProfile | undefined {
  return people.find(p => p.id === 'restored:' + archived.id || (p.id === archived.id && p.grouping === 'manual' &&
    p.name === archived.name && p.avatarPhotoId === archived.avatarPhotoId &&
    archived.photoIds.length === p.photoIds.length && archived.photoIds.every(id => p.photoIds.includes(id))))
}

export function restoreArchivedPerson(id: string): PersonProfile {
  const original = getArchivedPeople().find(p => p.id === id)
  if (!original) throw new Error('当前相册的备份中找不到此人物。')
  const people = getStoredPeople()
  const existing = findRestoredPerson(people, original)
  if (existing) return existing
  const restored: PersonProfile = { ...original, id: 'restored:' + id, grouping: 'manual', updatedAt: Date.now() }
  saveAllPeople([...people, restored])
  return restored
}


/**
 * Load all user-defined photo tags: mapping photoId -> string[]
 */
export function getStoredUserTags(): Record<string, string[]> {
  try {
    const raw = localStorage.getItem(PHOTO_USER_TAGS_KEY)
    if (!raw) return {}
    return JSON.parse(raw) || {}
  } catch (err) {
    console.error('Failed to load photo tags:', err)
    return {}
  }
}

/**
 * Save user-defined tags
 */
export function saveAllUserTags(tagsMap: Record<string, string[]>): void {
  try {
    localStorage.setItem(PHOTO_USER_TAGS_KEY, JSON.stringify(tagsMap))
  } catch (err) {
    console.error('Failed to save user tags:', err)
  }
}

/**
 * Add custom tag to a photo
 */
export function addTagToPhoto(photoId: string, tag: string): string[] {
  const trimmed = tag.trim()
  if (!trimmed) return []
  const tagsMap = getStoredUserTags()
  const currentTags = tagsMap[photoId] || []
  if (!currentTags.includes(trimmed)) {
    currentTags.push(trimmed)
    tagsMap[photoId] = currentTags
    saveAllUserTags(tagsMap)
  }
  return currentTags
}

/**
 * Remove custom tag from a photo
 */
export function removeTagFromPhoto(photoId: string, tag: string): string[] {
  const tagsMap = getStoredUserTags()
  const currentTags = tagsMap[photoId] || []
  const filtered = currentTags.filter((t) => t !== tag)
  tagsMap[photoId] = filtered
  saveAllUserTags(tagsMap)
  return filtered
}
