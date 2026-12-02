import type { Net } from 'electron'
import { Readable } from 'node:stream'
import { isUpdateUrl } from './app-update-manifest.ts'

/** Chromium's proxy-aware client only permits manual redirects inside the redirect event. */
export function requestUpdate(
  network: Pick<Net, 'request'>,
  url: string,
  version: string,
  timeoutMs: number
): Promise<Response> {
  if (!isUpdateUrl(url)) return Promise.reject(new Error('更新源必须使用 HTTPS'))
  return new Promise((resolve, reject) => {
    const request = network.request({
      url,
      method: 'GET',
      credentials: 'omit',
      redirect: 'manual',
      referrerPolicy: 'no-referrer',
      headers: { 'User-Agent': 'Doujiao-Host/' + version }
    })
    let redirects = 0
    let stream: Readable | undefined
    function abort(error: Error) {
      clearTimeout(timer)
      reject(error)
      stream?.destroy(error)
      request.abort()
    }
    const timer = setTimeout(() => abort(new Error('更新源请求超时')), timeoutMs)
    timer.unref()
    // The writable request can emit close immediately after end(), before Chromium receives headers.
    request.once('abort', () => {
      clearTimeout(timer)
      const error = new Error('更新源请求已取消')
      reject(error)
      stream?.destroy(error)
    })
    request.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
      stream?.destroy(error)
    })
    request.on('redirect', (_status, _method, target) => {
      if (++redirects > 5 || !isUpdateUrl(target)) {
        abort(new Error('更新源重定向无效或次数超限'))
        return
      }
      request.followRedirect()
    })
    request.once('response', (incoming) => {
      const status = incoming.statusCode
      if (status < 200 || status >= 300 || status === 204 || status === 205) {
        abort(new Error('更新镜像响应无效（HTTP ' + status + '）'))
        return
      }
      // Electron's IncomingMessage implements Node's Readable; the Electron declaration omits its base class.
      stream = incoming as unknown as Readable
      const readable = stream
      incoming.once('aborted', () => readable.destroy(new Error('更新源中断连接')))
      readable.once('end', () => clearTimeout(timer))
      readable.once('close', () => {
        clearTimeout(timer)
        if (!readable.readableEnded) request.abort()
      })
      const headers = new Headers()
      const length = incoming.headers['content-length']
      const encoding = incoming.headers['content-encoding']
      if (length && (!encoding || encoding === 'identity')) headers.set('content-length', String(length))
      const body = Readable.toWeb(readable, {
        strategy: { highWaterMark: 64 * 1024, size: (chunk) => chunk.byteLength }
      })
      resolve(new Response(body as ReadableStream<Uint8Array>, { status, headers }))
    })
    request.end()
  })
}
