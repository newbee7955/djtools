import { open, rename, unlink, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import {
  storageOwner,
  type ObjectStorageProfile,
  type RecoveryInfo,
  type StorageOwner,
} from './object-profile-vault.ts'
import type { ObjectStorageService } from './object-storage-service'

type RecoveryService = Pick<ObjectStorageService, 'list' | 'listRecovery' | 'recover'>
type Request = {
  owner: StorageOwner
  ref: string
  correction?: Partial<ObjectStorageProfile>
  replacementId?: string
}
const owners: StorageOwner[] = ['object-storage', 'time-album']
const names: Record<StorageOwner, string> = { 'object-storage': '对象存储', 'time-album': '时光相册' }
const reasons: Record<RecoveryInfo['reason'], string> = {
  'invalid-profile': '档案字段需要修正',
  'conflicting-profile': '相同 ID 有不同的连接或凭据',
  'invalid-document': '原缓存格式损坏或超出可逐项处理范围',
  'previously-migrated': '需要确认是否恢复曾迁移过的配置',
}
const allowed = new Set([
  'id',
  'name',
  'provider',
  'endpoint',
  'region',
  'pathStyle',
  'useSSL',
  'customDomain',
  'defaultBucket',
])
const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

export function parseRecoveryRequest(value: unknown): Request {
  const bad = () => {
    throw Error('恢复文件格式无效')
  }
  if (
    !isRecord(value) ||
    Object.keys(value).some((k) => !['owner', 'ref', 'correction', 'replacementId'].includes(k))
  )
    return bad()
  const owner = storageOwner(String(value.owner))
  const ref = value.ref
  if (typeof ref !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(ref)) return bad()
  if ('replacementId' in value) {
    if (
      'correction' in value ||
      typeof value.replacementId !== 'string' ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(value.replacementId)
    )
      return bad()
    return { owner, ref, replacementId: value.replacementId }
  }
  if (!isRecord(value.correction)) return bad()
  for (const [key, field] of Object.entries(value.correction)) {
    if (!allowed.has(key)) return bad()
    if (
      key === 'useSSL' || key === 'pathStyle'
        ? typeof field !== 'boolean'
        : typeof field !== 'string' || field.length > 2048
    )
      return bad()
  }
  return { owner, ref, correction: value.correction as Partial<ObjectStorageProfile> }
}

export async function buildInventory(service: Pick<RecoveryService, 'list' | 'listRecovery'>) {
  const items: RecoveryInfo[] = []
  const profiles: { owner: StorageOwner; id: string }[] = []
  for (const owner of owners) {
    for (const { ref, source, position, reason, linked, fields } of await service.listRecovery(owner)) {
      items.push({ ref, owner, source, position, reason, linked, fields })
    }
    for (const { id } of await service.list(owner)) profiles.push({ owner, id })
  }
  return { items, profiles }
}

async function readCorrection(path: string) {
  const file = await open(path, 'r')
  try {
    const limit = 64 * 1024
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > limit) throw Error('恢复文件过大')
    const bytes = Buffer.alloc(limit + 1)
    let length = 0
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, length)
      if (!bytesRead) break
      length += bytesRead
    }
    if (length > limit) throw Error('恢复文件过大')
    return parseRecoveryRequest(JSON.parse(bytes.toString('utf8', 0, length).replace(/^\uFEFF/, '')))
  } finally {
    await file.close()
  }
}

export async function showStorageRecovery(service: RecoveryService) {
  const { dialog } = await import('electron')
  const title = '旧对象存储档案恢复'
  try {
    const inventory = await buildInventory(service)
    if (!inventory.items.length) {
      await dialog.showMessageBox({ type: 'info', title, message: '没有隔离的旧档案。' })
      return
    }
    const details = inventory.items
      .slice(0, 8)
      .map(
        (i) =>
          names[i.owner] +
          ' · ' +
          (i.source === 'host' ? '宿主缓存' : '插件缓存') +
          (i.position === null ? '' : '第 ' + i.position + ' 项') +
          ' · ' +
          reasons[i.reason] +
          (i.linked ? '（已关联重建配置）' : ''),
      )
    const choice = await dialog.showMessageBox({
      type: 'info',
      title,
      message: '加密保留了 ' + inventory.items.length + ' 条隔离记录。',
      detail:
        details.join('\n') +
        '\n\n保存清单可查看全部编号、来源和可关联的配置 ID。修正文件的用法见《旧对象存储档案恢复》。',
      buttons: ['保存恢复清单', '应用修正文件', '关闭'],
      cancelId: 2,
      defaultId: 2,
    })
    if (choice.response === 0) {
      const result = await dialog.showSaveDialog({
        title: '保存恢复清单',
        defaultPath: '对象存储恢复清单.json',
        filters: [{ name: 'JSON', extensions: ['json'] }],
      })
      if (result.canceled || !result.filePath) return
      const temp = result.filePath + '.' + randomUUID() + '.tmp'
      try {
        await writeFile(temp, JSON.stringify(inventory, null, 2), { mode: 0o600, flag: 'wx' })
        await rename(temp, result.filePath)
      } finally {
        await unlink(temp).catch(() => {})
      }
    } else if (choice.response === 1) {
      const result = await dialog.showOpenDialog({
        title: '选择修正文件',
        properties: ['openFile'],
        filters: [{ name: 'JSON', extensions: ['json'] }],
      })
      if (result.canceled || !result.filePaths[0]) return
      const req = await readCorrection(result.filePaths[0])
      if (!inventory.items.some((i) => i.owner === req.owner && i.ref === req.ref)) throw Error('未找到记录')
      const choice = await dialog.showMessageBox({
        type: 'question',
        title,
        message: '将修正应用到' + names[req.owner] + '的隔离记录？',
        detail: req.ref,
        buttons: ['应用', '取消'],
        defaultId: 1,
        cancelId: 1,
      })
      if (choice.response !== 0) return
      await service.recover(req.owner, req.ref, req.correction ?? {}, req.replacementId)
      await dialog.showMessageBox({ type: 'info', title, message: '已保存，可在对应插件中查看配置。' })
    }
  } catch {
    await dialog
      .showMessageBox({
        type: 'error',
        title,
        message: '操作未完成，请检查系统凭据存储、文件格式和所属插件。改变连接地址需先在该插件重建配置。',
      })
      .catch(() => {})
  }
}
