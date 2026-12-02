import { app, safeStorage } from 'electron'
import { join } from 'node:path'
import {
  ObjectProfileVault,
  type ObjectStorageProfile,
  type ProfileInput,
  type StorageOwner,
} from './object-profile-vault.ts'
import { PluginViewContainerManager } from '../container/plugin-view'
import { performObjectOperation, uploadSelectedFile, type ObjectOperation } from './object-operations.ts'
export type { ObjectStorageProfile, ObjectStorageProviderType } from './object-profile-vault.ts'
export class ObjectStorageService {
  private static instance: ObjectStorageService
  private profilesPath = join(app.getPath('userData'), 'object-storage-profiles.json')
  private vault = new ObjectProfileVault(this.profilesPath, {
    encrypt: (text) => {
      this.checkProtection()
      return safeStorage.encryptString(text).toString('base64')
    },
    decrypt: (text) => {
      this.checkProtection()
      return safeStorage.decryptString(Buffer.from(text, 'base64'))
    },
  })
  private checkProtection() {
    if (
      !safeStorage.isEncryptionAvailable() ||
      (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')
    )
      throw Error('系统安全凭据存储未解锁')
  }
  static getInstance() {
    return (this.instance ??= new ObjectStorageService())
  }
  getProfilesPath() {
    return this.profilesPath
  }
  getProfiles() {
    return this.vault.exportProfiles()
  }
  async saveProfiles(profiles: ObjectStorageProfile[], overwrite = true) {
    await this.vault.importProfiles(profiles, overwrite)
    this.changed('object-storage')
    this.changed('time-album')
    return true
  }
  list(owner: StorageOwner) {
    return this.vault.list(owner)
  }
  async save(owner: StorageOwner, input: ProfileInput) {
    const result = await this.vault.save(owner, input)
    this.changed(owner)
    return result
  }
  async remove(owner: StorageOwner, id: string) {
    const result = await this.vault.remove(owner, id)
    this.changed(owner)
    return result
  }
  migrate(owner: StorageOwner, profiles: ProfileInput[]) {
    return this.vault.migrate(owner, profiles)
  }
  migrateBrowser(owner: StorageOwner, raw: string) {
    return this.vault.migrateBrowser(owner, raw)
  }
  listRecovery(owner: StorageOwner) {
    return this.vault.listRecovery(owner)
  }
  async recover(
    owner: StorageOwner,
    ref: string,
    correction: Partial<ObjectStorageProfile>,
    replacementId?: string,
  ) {
    const result = await this.vault.recover(owner, ref, correction, replacementId)
    this.changed(owner)
    return result
  }
  async operate(owner: StorageOwner, id: string, op: ObjectOperation) {
    return performObjectOperation(owner, await this.vault.credentials(owner, id), op)
  }
  async upload(id: string, op: ObjectOperation, path: string) {
    return uploadSelectedFile(await this.vault.credentials('object-storage', id), op, path)
  }
  async readAlbumImage(id: string, revision: number, bucket: string, key: string) {
    const profile = await this.vault.credentials('time-album', id)
    if (profile.revision !== revision) throw Error('相册凭据已更新')
    return performObjectOperation('time-album', profile, { op: 'readImage', bucket, key })
  }
  async test(owner: StorageOwner, input: ProfileInput, bucket?: string) {
    const profile = await this.vault.draft(owner, input)
    return performObjectOperation(
      owner,
      profile,
      bucket ? { op: 'listObjects', bucket, maxKeys: 1 } : { op: 'listBuckets' },
    )
  }
  private changed(owner: StorageOwner) {
    PluginViewContainerManager.getInstance().sendToPlugin(owner, 'plugin:object-storage:profiles-updated')
  }
}
