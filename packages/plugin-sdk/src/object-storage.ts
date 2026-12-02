import type { DoujiaoSDK } from './types'
export function objectStorageClient() {
  const sdk = (globalThis as unknown as { window?: { doujiaoSDK?: DoujiaoSDK } }).window?.doujiaoSDK
    ?.objectStorage
  if (!sdk || typeof sdk.operate !== 'function') throw Error('请更新豆角宿主以使用安全对象存储连接')
  return sdk
}
export async function loadStorageProfiles<T>(legacyKey: string): Promise<T[]> {
  const service = objectStorageClient()
  const legacy = localStorage.getItem(legacyKey)
  if (legacy !== null) {
    if (legacy.length > 8 * 1024 * 1024) throw Error('旧配置过大')
    const data = JSON.parse(legacy)
    if (!Array.isArray(data) || !(await service.migrateProfiles(data))) throw Error('旧配置迁移未完成')
    localStorage.removeItem(legacyKey)
  }
  const profiles = await service.getProfiles()
  return profiles.map((p) => ({ ...p, accessKeyId: '', secretAccessKey: '' })) as T[]
}
export function parseStorageBuckets(doc: {
  querySelectorAll(
    selector: string,
  ): ArrayLike<{ querySelector(selector: string): { textContent: string | null } | null }>
}): { name: string; creationDate: string }[] {
  return Array.from(doc.querySelectorAll('Buckets > Bucket'), (node) => ({
    name: node.querySelector('Name')?.textContent ?? '',
    creationDate: node.querySelector('CreationDate')?.textContent ?? '',
  })).filter((bucket) => bucket.name)
}
