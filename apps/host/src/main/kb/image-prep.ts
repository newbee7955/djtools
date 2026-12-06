import { createHash } from 'node:crypto'

export type SupportedImageMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'

export type ImageResizer = (
  bytes: Buffer,
  maxEdge: number,
  mimeType: SupportedImageMime
) => Promise<{ bytes: Buffer; mimeType: SupportedImageMime }>

/** Detect supported raster image MIME types from magic bytes. */
export function detectImageMime(bytes: Buffer): SupportedImageMime | null {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12) return null
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif'
  if (bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp'
  }
  return null
}

/** Validate, hash, optionally resize, and encode an image as a base64 data URL for direct vision model input. */
export async function prepareImageForVision(
  rawBytes: Buffer,
  resizer?: ImageResizer,
  maxEdge = 2048
): Promise<{ mimeType: SupportedImageMime; bytes: Buffer; dataUrl: string; sha256: string }> {
  const detected = detectImageMime(rawBytes)
  if (!detected) {
    throw new Error('不支持的图片格式（仅支持 PNG / JPEG / GIF / WebP）')
  }
  const sha256 = createHash('sha256').update(rawBytes).digest('hex')
  const resized = resizer ? await resizer(rawBytes, maxEdge, detected) : { bytes: rawBytes, mimeType: detected }
  const dataUrl = `data:${resized.mimeType};base64,${resized.bytes.toString('base64')}`
  return {
    mimeType: resized.mimeType,
    bytes: resized.bytes,
    dataUrl,
    sha256
  }
}
