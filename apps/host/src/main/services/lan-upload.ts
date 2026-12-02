import Busboy from 'busboy'
import type { IncomingMessage } from 'node:http'
import { constants, createWriteStream } from 'node:fs'
import { copyFile, link, mkdtemp, rm } from 'node:fs/promises'
import { join, win32 } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { randomUUID } from 'node:crypto'

export const uploadLimits = { fileBytes: 256 * 1024 * 1024, totalBytes: 512 * 1024 * 1024, files: 16 }
export const textLimit = 64 * 1024
export class LanHttpError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export function readJson(request: IncomingMessage, maximum: number): Promise<Record<string, unknown>> {
  if (Number(request.headers['content-length']) > maximum) {
    request.resume()
    return Promise.reject(new LanHttpError(413, '内容超过大小限制'))
  }
  return new Promise((resolve, reject) => {
    let size = 0
    const parts: Buffer[] = []
    const cleanup = () => {
      request.off('data', data)
      request.off('end', end)
      request.off('aborted', aborted)
      request.off('error', aborted)
    }
    const aborted = () => {
      cleanup()
      reject(new LanHttpError(400, '请求已中断'))
    }
    const data = (chunk: Buffer) => {
      size += chunk.length
      if (size > maximum) {
        cleanup()
        request.resume()
        reject(new LanHttpError(413, '内容超过大小限制'))
        return
      }
      parts.push(chunk)
    }
    const end = () => {
      cleanup()
      try {
        const value = JSON.parse(Buffer.concat(parts).toString('utf8'))
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error()
        resolve(value)
      } catch {
        reject(new LanHttpError(400, '需要 JSON 对象'))
      }
    }
    request.on('data', data).once('end', end).once('error', aborted).once('aborted', aborted)
  })
}

export async function receiveUpload(
  request: IncomingMessage,
  directory: string,
  limits: typeof uploadLimits,
  signal: AbortSignal,
  onProgress: (name: string, bytes: number) => void
) {
  const metadataAllowance = 64 * 1024
  const wireLimit = limits.totalBytes + metadataAllowance
  if (Number(request.headers['content-length']) > wireLimit) {
    request.resume()
    throw new LanHttpError(413, '上传超过大小限制')
  }
  let parser: ReturnType<typeof Busboy>
  try {
    parser = Busboy({
      headers: request.headers,
      defParamCharset: 'utf8',
      limits: {
        fileSize: limits.fileBytes + 1,
        files: limits.files,
        fields: 0,
        parts: limits.files + 1,
        headerPairs: 50
      }
    })
  } catch {
    request.resume()
    throw new LanHttpError(400, '需要文件表单')
  }
  const staging = await mkdtemp(join(directory, '.doujiao-upload-'))
  const streams = new AbortController()
  const files: { name: string; temp: string; size: number; mimeType: string }[] = []
  const writes: Promise<void>[] = []
  const installed: { name: string; localPath: string; size: number; mimeType: string }[] = []
  let failure: Error | undefined,
    bytes = 0,
    wire = 0
  const fail = (error: Error) => {
    if (failure) return
    failure = error
    request.unpipe(parser)
    request.resume()
    streams.abort()
    // Busboy may still be delivering this multipart callback on its parser stack.
    queueMicrotask(() => {
      if (!parser.destroyed) parser.destroy(error)
    })
  }
  const exceeded = () => fail(new LanHttpError(413, '上传超过大小或数量限制'))
  const count = (chunk: Buffer) => {
    wire += chunk.length
    if (wire > wireLimit) exceeded()
  }
  const abort = () => fail(new LanHttpError(400, '上传已取消'))
  try {
    await new Promise<void>((resolve, reject) => {
      parser.once('close', () => (failure ? reject(failure) : resolve()))
      parser.once('error', (err) => {
        fail(err instanceof Error ? err : new Error('上传未完成'))
        reject(failure)
      })
      parser.on('filesLimit', exceeded).on('partsLimit', exceeded).on('fieldsLimit', exceeded)
      parser.on('file', (_field, stream, info) => {
        const name = win32
          .basename(info.filename || '文件')
          .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
          .replace(/[. ]+$/g, '')
          .slice(0, 150)
        const safeName =
          !name || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name) ? '文件_' + randomUUID() : name
        const part = { name: safeName, temp: join(staging, randomUUID()), size: 0, mimeType: info.mimeType }
        files.push(part)
        stream.on('limit', exceeded)
        stream.on('data', (chunk) => {
          bytes += chunk.length
          part.size += chunk.length
          if (part.size > limits.fileBytes || bytes > limits.totalBytes) {
            exceeded()
            return
          }
          onProgress(safeName, part.size)
        })
        writes.push(
          pipeline(stream, createWriteStream(part.temp, { flags: 'wx' }), { signal: streams.signal }).catch(
            (err) => {
              fail(err)
            }
          )
        )
      })
      request.on('data', count).once('aborted', abort).once('error', abort)
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted || request.aborted) abort()
      else request.pipe(parser)
    })
    await Promise.all(writes)
    if (failure) throw failure
    if (!files.length) throw new LanHttpError(400, '请选择文件')
    for (const part of files) {
      signal.throwIfAborted()
      let name = part.name
      for (let i = 0; ; i++) {
        const localPath = join(directory, name)
        try {
          try {
            await link(part.temp, localPath)
          } catch (e) {
            if (
              !['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS'].includes(
                (e as NodeJS.ErrnoException).code || ''
              )
            )
              throw e
            await copyFile(part.temp, localPath, constants.COPYFILE_EXCL)
          }
          installed.push({ name, localPath, size: part.size, mimeType: part.mimeType })
          break
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || i >= 8) throw e
          const ext = win32.extname(part.name)
          name = win32.basename(part.name, ext) + '_' + randomUUID().slice(0, 8) + ext
        }
      }
    }
    signal.throwIfAborted()
    return installed
  } catch (e) {
    await Promise.all(writes)
    for (const file of installed) await rm(file.localPath, { force: true }).catch(() => {})
    throw failure || e
  } finally {
    signal.removeEventListener('abort', abort)
    request.off('data', count).off('aborted', abort).off('error', abort)
    await rm(staging, { recursive: true, force: true })
  }
}
