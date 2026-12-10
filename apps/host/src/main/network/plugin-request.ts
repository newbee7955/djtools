import path from 'node:path'
import type { Permission } from '../ipc/plugin-policy.ts'

const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'DELETE'])
function hostMatches(host: string, pattern: string): boolean {
  if (pattern === '*') return true
  pattern = pattern.toLowerCase()
  return pattern.startsWith('*.') ? host.endsWith(pattern.slice(1)) : host === pattern
}
export function requiresEndpointApproval(url: URL, permissions: Permission[]): boolean {
  const allowed = permissions.filter((p) => p.capability === 'network.request').flatMap((p) => p.hosts ?? [])
  return allowed.includes('*') && !allowed.some((host) => host !== '*' && hostMatches(url.hostname, host))
}
export function authorizeUrl(
  raw: string,
  method: string,
  permissions: Permission[],
  approvedEndpoint?: string,
): URL {
  const url = new URL(raw)
  const approved = approvedEndpoint !== undefined && url.origin === approvedEndpoint
  if (
    url.username ||
    url.password ||
    url.hash ||
    !methods.has(method) ||
    ((url.port || requiresEndpointApproval(url, permissions)) &&
      !approved &&
      // 非标准端口放行条件：域名命中插件在 manifest 中声明的网络权限模式（如 *.bilivideo.cn），
      // 不再要求逐个精确主机名（CDN 节点为动态子域名，精确匹配实际不可行）
      !permissions.some(
        (p) =>
          p.capability === 'network.request' &&
          p.hosts?.some((h) => typeof h === 'string' && hostMatches(url.hostname, h))
      )) ||
    (url.protocol !== 'https:' && !(approved && url.protocol === 'http:')) ||
    !permissions.some(
      (p) =>
        p.capability === 'network.request' &&
        Array.isArray(p.hosts) &&
        p.hosts.some((h) => typeof h === 'string' && hostMatches(url.hostname, h)) &&
        (p.methods ?? ['GET', 'HEAD']).includes(method),
    )
  )
    throw Error('网络目标或请求方式未获授权')
  return url
}
export function downloadPolicy(
  request: { url: string; audioUrl?: string; filename: string },
  permissions: Permission[],
) {
  if (!request || typeof request.filename !== 'string') throw Error('无效的下载任务')
  const filename = request.filename.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim()
  if (
    !filename ||
    /[. ]$/.test(filename) ||
    filename.length > 240 ||
    /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(filename)
  )
    throw Error('无效的下载文件名')
  const ext = path.extname(filename).slice(1).toLowerCase()
  if (
    !permissions.some(
      (p) => p.capability === 'download.enqueue' && (p.formats?.includes('*') || p.formats?.includes(ext)),
    )
  )
    throw Error('下载文件类型未获授权')
  authorizeUrl(request.url, 'GET', permissions)
  if (request.audioUrl) {
    if (!permissions.some((p) => p.capability === 'media.merge')) throw Error('混流未获授权')
    authorizeUrl(request.audioUrl, 'GET', permissions)
  }
  return { ...request, filename }
}
const prohibitedHeaders = new Set([
  'host',
  'cookie',
  'cookie2',
  'set-cookie',
  'proxy-authorization',
  'proxy-connection',
  'connection',
  'keep-alive',
  'upgrade',
  'transfer-encoding',
  'content-length',
  'origin',
])
export function requestHeaders(input: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = {}
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length > 64)
    throw Error('无效的请求头')
  for (const [key, value] of Object.entries(input)) {
    const name = key.toLowerCase()
    if (prohibitedHeaders.has(name) || name.startsWith('sec-') || name.startsWith('proxy-')) continue
    if (
      !/^[a-z0-9-]+$/.test(name) ||
      typeof value !== 'string' ||
      /[\r\n]/.test(value) ||
      value.length > 16384
    )
      throw Error('无效的请求头')
    headers[name] = value
  }
  return headers
}
export async function boundedBody(response: Response, maxBytes: number): Promise<Uint8Array> {
  const reader = response.body?.getReader()
  if (!reader) return new Uint8Array()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maxBytes) {
        await reader.cancel()
        throw Error('响应超出大小限制')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks, size)
}
type Options = {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: unknown
  timeout?: number
  responseType?: string
}
export function usesDouyinLogin(url: URL, permissions: Permission[]): boolean {
  const routes = new Set([
    '/aweme/v1/web/aweme/detail/',
    '/aweme/v1/web/mix/aweme/',
    '/aweme/v1/web/aweme/post/',
    '/aweme/v1/web/discover/search/',
  ])
  return (
    url.origin === 'https://www.douyin.com' &&
    (routes.has(url.pathname) || /^\/collection\/\d+$/.test(url.pathname)) &&
    permissions.some((p) => p.capability === 'browser.login' && p.domain === 'douyin.com')
  )
}
export async function requestWithPolicy(
  options: Options,
  permissions: Permission[],
  deps: {
    fetch: (url: string, init: RequestInit) => Promise<Response>
    approvedEndpoint?: string
    getLoginHeaders?: (url: URL) => Promise<Record<string, string>>
  },
) {
  if (!options || typeof options.url !== 'string') throw Error('无效的网络请求')
  let method = (options.method ?? 'GET').toUpperCase()
  let url = authorizeUrl(options.url, method, permissions, deps.approvedEndpoint)
  const initialOrigin = url.origin
  const headers = requestHeaders(options.headers)
  const raw = options.body
  let body =
    raw == null
      ? undefined
      : typeof raw === 'string' || ArrayBuffer.isView(raw) || raw instanceof ArrayBuffer
        ? raw
        : JSON.stringify(raw)
  if (
    body !== undefined &&
    (typeof body === 'string' ? Buffer.byteLength(body) : body.byteLength) > 64 * 1024 * 1024
  )
    throw Error('请求内容过大')
  const timeout = options.timeout ?? 60000
  if (!Number.isFinite(timeout) || timeout <= 0) throw Error('无效的超时')
  const signal = AbortSignal.timeout(Math.min(120000, Math.ceil(timeout)))
  for (let hop = 0; hop <= 8; hop++) {
    const outgoing = { ...headers }
    if (url.origin !== initialOrigin) {
      delete outgoing.authorization
      delete outgoing.referer
    }
    if (usesDouyinLogin(url, permissions)) Object.assign(outgoing, await deps.getLoginHeaders?.(url))
    const response = await deps.fetch(url.href, {
      method,
      headers: outgoing,
      body: method === 'GET' || method === 'HEAD' ? undefined : (body as RequestInit['body']),
      redirect: 'manual',
      credentials: 'omit',
      signal,
    })
    if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.has('location')) {
      await response.body?.cancel()
      if (
        response.status === 303 ||
        ((response.status === 301 || response.status === 302) && method === 'POST')
      ) {
        method = 'GET'
        body = undefined
      }
      const next = authorizeUrl(
        new URL(response.headers.get('location')!, url).href,
        method,
        permissions,
        deps.approvedEndpoint,
      )
      if (next.origin !== url.origin) {
        delete headers.authorization
        delete headers.referer
        if (body !== undefined && method !== 'GET' && method !== 'HEAD')
          throw Error('跨域重定向不能转发请求内容')
      }
      url = next
      continue
    }
    const bytes = await boundedBody(response, 32 * 1024 * 1024)
    const publicHeaders: Record<string, string> = {}
    response.headers.forEach((v, k) => {
      if (!['set-cookie', 'set-cookie2', 'proxy-authenticate', 'authentication-info'].includes(k))
        publicHeaders[k] = v
    })
    const content = Buffer.from(bytes).toString('utf8')
    let data: unknown = options.responseType === 'arraybuffer' ? bytes : content
    if (
      options.responseType !== 'arraybuffer' &&
      (options.responseType === 'json' || response.headers.get('content-type')?.includes('application/json'))
    ) {
      try {
        data = JSON.parse(content)
      } catch {}
    }
    return { status: response.status, statusText: response.statusText, headers: publicHeaders, data }
  }
  throw Error('重定向次数过多')
}
