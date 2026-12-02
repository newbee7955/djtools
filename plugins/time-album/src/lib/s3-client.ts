import type { StorageProfile, BucketItem, S3ObjectItem } from './s3-types'
import { objectStorageClient, parseStorageBuckets } from '@doujiao/plugin-sdk'
const SUPPORTED_IMAGE_EXTENSIONS = new Set([
  'jpg',
  'jpeg',
  'png',
  'webp',
  'heic',
  'gif',
  'bmp',
  'avif',
  'svg',
])

export class S3Client {
  private base?: string
  constructor(private profile: StorageProfile) {}
  private call(op: Record<string, unknown>) {
    return objectStorageClient().operate(this.profile.id, op)
  }
  async listBuckets(): Promise<BucketItem[]> {
    const result = await objectStorageClient().testProfile(this.profile)
    return parseStorageBuckets(new DOMParser().parseFromString(result.text, 'application/xml'))
  }
  async testConnection(bucket?: string) {
    try {
      await objectStorageClient().testProfile(this.profile, bucket || this.profile.defaultBucket)
      return { success: true, message: '连接成功' }
    } catch (e) {
      return { success: false, message: (e as Error).message }
    }
  }
  getPresignedUrl(_bucket: string, key: string) {
    if (!this.base) throw Error('相册来源已经更改')
    return this.base + '?key=' + encodeURIComponent(key)
  }
  async listAllImageObjects(
    bucket: string,
    prefix = '',
    onProgress?: (count: number) => void,
  ): Promise<S3ObjectItem[]> {
    const cleanPrefix = prefix.replace(/^\/+/, '')
    this.base = (await this.call({ op: 'openAlbum', bucket, prefix: cleanPrefix })).url
    const imageObjects: S3ObjectItem[] = []

    let continuationToken: string | undefined = undefined
    let hasMore = true
    let page = 0

    while (hasMore) {
      page++
      const res = await this.call({
        op: 'listObjects',
        bucket,
        prefix: cleanPrefix,
        continuation: continuationToken,
      })
      const parser = new DOMParser()
      const xml = parser.parseFromString(res.text, 'application/xml')
      const contents = xml.querySelectorAll('Contents')

      contents.forEach((node) => {
        const key = node.querySelector('Key')?.textContent || ''
        // 跳过以 / 结尾的虚拟目录或空 key
        if (!key || key.endsWith('/')) {
          return
        }

        const fileName = key.split('/').pop() || key
        const ext = fileName.includes('.') ? fileName.split('.').pop()?.toLowerCase() || '' : ''

        // 仅收录相片格式
        if (!SUPPORTED_IMAGE_EXTENSIONS.has(ext)) {
          return
        }

        const size = parseInt(node.querySelector('Size')?.textContent || '0', 10)
        const lastModified = node.querySelector('LastModified')?.textContent || ''
        const etag = (node.querySelector('ETag')?.textContent || '').replace(/"/g, '')

        imageObjects.push({
          name: fileName,
          key,
          isDirectory: false,
          size,
          lastModified,
          etag,
          extension: ext,
        })
      })

      if (onProgress) {
        onProgress(imageObjects.length)
      }

      const isTruncated = xml.querySelector('IsTruncated')?.textContent === 'true'
      if (isTruncated) {
        continuationToken = xml.querySelector('NextContinuationToken')?.textContent || undefined
        hasMore = Boolean(continuationToken)
      } else {
        hasMore = false
      }

      // 保护安全上限：最多连续拉取 50 页 (50,000 个文件)
      if (page >= 50) {
        break
      }
    }

    return imageObjects
  }
}
