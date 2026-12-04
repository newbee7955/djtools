import { open } from 'node:fs/promises'

const jpegUrl = (bytes: Buffer) => 'data:image/jpeg;base64,' + bytes.toString('base64')
const jpegStart = Buffer.from([0xff, 0xd8, 0xff])
const jpegEnd = Buffer.from([0xff, 0xd9])

// Look only inside a complete EXIF APP1 segment, before the main image data.
function embeddedJpeg(header: Buffer): Buffer | undefined {
  if (header.length < 4 || header.readUInt16BE(0) !== 0xffd8) return
  for (let p = 2; p + 4 <= header.length && header[p] === 0xff;) {
    const marker = header[p + 1]
    if (marker === 0xda || marker === 0xd9) return
    const length = header.readUInt16BE(p + 2)
    const end = p + 2 + length
    if (length < 2 || end > header.length) return
    if (marker === 0xe1 && header.toString('ascii', p + 4, p + 10) === 'Exif\0\0') {
      const segment = header.subarray(p + 10, end)
      const start = segment.indexOf(jpegStart)
      if (start < 0) return
      const finish = segment.indexOf(jpegEnd, start + 3)
      if (finish >= 0) return segment.subarray(start, finish + 2)
    }
    p = end
  }
}

export async function readJpegPreview(file: string): Promise<{ dataUrl: string; exifHeader?: string }> {
  const handle = await open(file, 'r')
  try {
    const buffer = Buffer.alloc(128 * 1024)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
    const header = buffer.subarray(0, bytesRead)
    const thumb = embeddedJpeg(header)
    if (thumb) return { dataUrl: jpegUrl(thumb), exifHeader: jpegUrl(header) }
    // Keep the handle and bytes already read if the camera did not embed a preview.
    return { dataUrl: jpegUrl(Buffer.concat([header, await handle.readFile()])) }
  } finally {
    await handle.close()
  }
}
