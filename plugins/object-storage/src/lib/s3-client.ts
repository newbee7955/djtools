import type { StorageProfile, BucketItem, StorageObjectItem } from './types'
import { objectStorageClient, parseStorageBuckets } from '@doujiao/plugin-sdk'

export class S3Client {
  constructor(private profile: StorageProfile) {}
  get cacheId() {
    return this.profile.id + ':' + (this.profile.revision ?? 0)
  }
  private call(operation: Record<string, unknown>) {
    return objectStorageClient().operate(this.profile.id, operation)
  }
  async listBuckets(): Promise<BucketItem[]> {
    return parseStorageBuckets(
      new DOMParser().parseFromString((await this.call({ op: 'listBuckets' })).text, 'application/xml'),
    )
  }
  private getBaseUrl(bucket?: string): string {
    let ep = this.profile.endpoint.trim()
    let protocol = this.profile.useSSL === false ? 'http://' : 'https://'
    if (ep.startsWith('http://') || ep.startsWith('https://')) {
      const parsed = new URL(ep)
      protocol = parsed.protocol + '//'
      ep = parsed.host
    }

    // 移除末尾斜杠
    ep = ep.replace(/\/+$/, '')

    if (!bucket) {
      return `${protocol}${ep}`
    }

    if (this.profile.pathStyle) {
      // Path-style: https://endpoint/bucket
      return `${protocol}${ep}/${encodeURIComponent(bucket)}`
    } else {
      // Virtual-hosted style: https://bucket.endpoint
      // 容错保护：若用户已在 Endpoint 中填入了含 Bucket 的完整域名，避免拼出 bucket.bucket.endpoint
      if (ep.toLowerCase().startsWith(bucket.toLowerCase() + '.')) {
        return `${protocol}${ep}`
      }
      return `${protocol}${bucket}.${ep}`
    }
  }

  async listObjects(
    bucket: string,
    prefix = '',
    delimiter = '/',
  ): Promise<{
    objects: StorageObjectItem[]
    isTruncated: boolean
    nextContinuationToken?: string
  }> {
    const res = await this.call({ op: 'listObjects', bucket, prefix, delimiter })
    const parser = new DOMParser()
    const xml = parser.parseFromString(res.text, 'application/xml')
    const objects: StorageObjectItem[] = []

    // 1. 解析子文件夹 (CommonPrefixes)
    const commonPrefixes = xml.querySelectorAll('CommonPrefixes > Prefix')
    commonPrefixes.forEach((node) => {
      const fullPrefix = node.textContent || ''
      if (fullPrefix) {
        // 剥离当前 prefix 获得相对文件夹名
        const relativeName = fullPrefix.slice(prefix.length).replace(/\/$/, '')
        if (relativeName) {
          objects.push({
            name: relativeName,
            key: fullPrefix,
            isDirectory: true,
            size: 0,
            extension: '',
          })
        }
      }
    })

    // 2. 解析文件列表 (Contents)
    const contents = xml.querySelectorAll('Contents')
    contents.forEach((node) => {
      const key = node.querySelector('Key')?.textContent || ''
      // 跳过目录自身或空 key
      if (!key || key === prefix || key.endsWith('/')) {
        return
      }

      const size = parseInt(node.querySelector('Size')?.textContent || '0', 10)
      const lastModified = node.querySelector('LastModified')?.textContent || ''
      const etag = (node.querySelector('ETag')?.textContent || '').replace(/"/g, '')
      const storageClass = node.querySelector('StorageClass')?.textContent || 'STANDARD'

      // 获取当前文件名
      const fileName = key.slice(prefix.length)
      const ext = fileName.includes('.') ? fileName.split('.').pop()?.toLowerCase() || '' : ''

      objects.push({
        name: fileName,
        key,
        isDirectory: false,
        size,
        lastModified,
        etag,
        storageClass,
        extension: ext,
      })
    })

    const isTruncated = xml.querySelector('IsTruncated')?.textContent === 'true'
    const nextContinuationToken = xml.querySelector('NextContinuationToken')?.textContent || undefined

    return { objects, isTruncated, nextContinuationToken }
  }
  getPublicUrl(bucket: string, key: string): string {
    const cleanKey = key.startsWith('/') ? key.slice(1) : key
    if (this.profile.customDomain) {
      const domain = this.profile.customDomain.replace(/\/+$/, '')
      return `${domain}/${cleanKey}`
    }
    return `${this.getBaseUrl(bucket)}/${cleanKey}`
  }

  async putObject(
    bucket: string,
    key: string,
    data: File | Blob | ArrayBuffer | Uint8Array | string,
    contentType = 'application/octet-stream',
    onProgress?: (n: number) => void,
  ) {
    onProgress?.(0)
    if (data instanceof File) {
      const path = window.doujiaoSDK?.getPathForFile?.(data)
      if (path) {
        await this.call({ op: 'uploadSelectedFile', bucket, key, contentType, path })
        onProgress?.(100)
        return
      }
    }
    const bytes =
      data instanceof Blob
        ? new Uint8Array(await data.arrayBuffer())
        : data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : data
    await this.call({ op: 'putObject', bucket, key, bytes, contentType })
    onProgress?.(100)
  }
  async createFolder(bucket: string, prefix: string, name: string) {
    await this.putObject(
      bucket,
      prefix + name.trim().replace(/\/+$/, '') + '/',
      '',
      'application/x-directory',
    )
  }
  async deleteObject(bucket: string, key: string) {
    await this.call({ op: 'deleteObject', bucket, key })
  }
  async deleteObjects(bucket: string, keys: string[]) {
    for (let i = 0; i < keys.length; i += 1000)
      await this.call({ op: 'deleteObjects', bucket, keys: keys.slice(i, i + 1000) })
  }
  async renameObject(bucket: string, fromKey: string, key: string) {
    if (fromKey === key) return
    await this.call({ op: 'copyObject', bucket, fromKey, key })
    await this.deleteObject(bucket, fromKey)
  }
  async getPresignedUrl(bucket: string, key: string, expires = 3600) {
    const { url } = await this.call({ op: 'presign', bucket, key, expires })
    if (!url) throw Error('分享链接不可用')
    return url
  }
  async getTextContent(bucket: string, key: string) {
    return (await this.call({ op: 'readText', bucket, key })).text
  }
  async download(bucket: string, key: string) {
    await this.call({ op: 'download', bucket, key })
  }
  async testConnection() {
    try {
      await objectStorageClient().testProfile(this.profile, this.profile.defaultBucket)
      return { success: true, message: '连接成功' }
    } catch (e) {
      return { success: false, message: (e as Error).message }
    }
  }
}
