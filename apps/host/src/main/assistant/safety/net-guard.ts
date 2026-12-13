import { lookup as dnsLookupNative } from 'node:dns/promises'
import net from 'node:net'
import path from 'node:path'

export type DnsLookupFn = (
  hostname: string,
  options: { all: true }
) => Promise<Array<{ address: string; family: number }>>

export const BLOCKED_DOWNLOAD_EXTENSIONS = new Set([
  '.exe', '.msi', '.msp', '.bat', '.cmd', '.com', '.ps1', '.psm1',
  '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.scr', '.pif',
  '.hta', '.jar', '.dll', '.sys', '.drv', '.cpl', '.reg', '.lnk', '.inf'
])

const WINDOWS_RESERVED_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9'
])

const CONTENT_TYPE_EXT_MAP: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
  'image/svg+xml': '.svg',
  'image/x-icon': '.ico',
  'application/pdf': '.pdf',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/wav': '.wav',
  'application/zip': '.zip',
  'application/json': '.json',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'text/csv': '.csv',
  'text/html': '.html',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx'
}

export function isBlockedDownloadFilename(filenameOrUrlPath: string): boolean {
  const clean = filenameOrUrlPath.split(/[?#]/)[0].trim()
  const ext = path.extname(clean).toLowerCase()
  return Boolean(ext && BLOCKED_DOWNLOAD_EXTENSIONS.has(ext))
}

function ipv4ToUint32(ip: string): number | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let acc = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const n = Number(part)
    if (n < 0 || n > 255) return null
    acc = (acc << 8) | n
  }
  return acc >>> 0
}

function inCidr4(ipNum: number, baseStr: string, prefixLen: number): boolean {
  const base = ipv4ToUint32(baseStr)
  if (base === null) return false
  const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0
  return (ipNum & mask) === (base & mask)
}

function isBlockedIpv4(ip: string): boolean {
  const num = ipv4ToUint32(ip)
  if (num === null) return true
  return (
    inCidr4(num, '0.0.0.0', 8) ||
    inCidr4(num, '10.0.0.0', 8) ||
    inCidr4(num, '100.64.0.0', 10) ||
    inCidr4(num, '127.0.0.0', 8) ||
    inCidr4(num, '169.254.0.0', 16) ||
    inCidr4(num, '172.16.0.0', 12) ||
    inCidr4(num, '192.0.0.0', 24) ||
    inCidr4(num, '192.0.2.0', 24) ||
    inCidr4(num, '192.168.0.0', 16) ||
    inCidr4(num, '198.18.0.0', 15) ||
    inCidr4(num, '224.0.0.0', 4) ||
    inCidr4(num, '240.0.0.0', 4)
  )
}

function extractMappedIpv4FromIpv6(lowerNoZone: string): string | null {
  const dotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(lowerNoZone)
  if (dotted) return dotted[1]
  const hexPair = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lowerNoZone)
  if (hexPair) {
    const hi = parseInt(hexPair[1], 16)
    const lo = parseInt(hexPair[2], 16)
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
  }
  return null
}

export function isBlockedIpAddress(rawIp: string): boolean {
  const stripped = rawIp.trim().replace(/^\[|\]$/g, '').split('%')[0]
  if (net.isIPv4(stripped)) {
    return isBlockedIpv4(stripped)
  }
  if (net.isIPv6(stripped)) {
    const lower = stripped.toLowerCase()
    const mappedV4 = extractMappedIpv4FromIpv6(lower)
    if (mappedV4) return isBlockedIpv4(mappedV4)

    if (lower === '::' || lower === '::1' || lower === '0:0:0:0:0:0:0:1' || lower === '0:0:0:0:0:0:0:0') {
      return true
    }
    const firstHextet = parseInt(lower.split(':')[0] || '0', 16)
    if (!Number.isNaN(firstHextet)) {
      // fc00::/7 (ULA)
      if ((firstHextet & 0xfe00) === 0xfc00) return true
      // fe80::/10 (Link-local)
      if ((firstHextet & 0xffc0) === 0xfe80) return true
      // ff00::/8 (Multicast)
      if ((firstHextet & 0xff00) === 0xff00) return true
    }
    return false
  }
  return true
}

function isBlockedHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/\.+$/, '')
  if (!lower) return true
  if (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal') ||
    lower === 'metadata.google.internal'
  ) {
    return true
  }
  return false
}

export async function assertSafePublicUrl(
  rawUrl: string,
  deps?: { dnsLookup?: DnsLookupFn; allowHttp?: boolean }
): Promise<URL> {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    throw new Error(`无效 URL：${rawUrl}`)
  }

  const allowHttp = deps?.allowHttp !== false
  if (parsed.protocol !== 'https:' && !(allowHttp && parsed.protocol === 'http:')) {
    throw new Error(`不支持的 URL 协议：${parsed.protocol}（仅允许 http/https）`)
  }
  if (parsed.username || parsed.password) {
    throw new Error('URL 不允许包含嵌入的用户名或密码凭据')
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '')
  if (isBlockedHostname(host)) {
    throw new Error(`出于安全策略限制，禁止访问本地或内网主机：${host}`)
  }

  if (net.isIP(host)) {
    if (isBlockedIpAddress(host)) {
      throw new Error(`出于安全策略限制，禁止访问内网、回环或保留 IP：${host}`)
    }
    return parsed
  }

  const lookupFn: DnsLookupFn =
    deps?.dnsLookup ?? ((h, opts) => dnsLookupNative(h, opts))
  const resolved = await lookupFn(host, { all: true }).catch((err: unknown) => {
    throw new Error(`域名解析失败 (${host})：${err instanceof Error ? err.message : String(err)}`)
  })
  if (!resolved || resolved.length === 0) {
    throw new Error(`域名未解析到有效 IP：${host}`)
  }
  for (const record of resolved) {
    if (isBlockedIpAddress(record.address)) {
      throw new Error(`域名 ${host} 解析到受限内网或保留地址 (${record.address})，已拦截`)
    }
  }
  return parsed
}

function stripSensitiveHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) {
    const lk = k.toLowerCase()
    if (lk === 'authorization' || lk === 'cookie' || lk === 'proxy-authorization') continue
    out[k] = v
  }
  return out
}

export async function safeFetch(
  rawUrl: string,
  options?: {
    method?: string
    headers?: Record<string, string>
    timeoutMs?: number
    maxRedirects?: number
    signal?: AbortSignal
    dnsLookup?: DnsLookupFn
    fetchImpl?: typeof fetch
  }
): Promise<{ response: Response; finalUrl: string; redirectCount: number }> {
  const fetchFn = options?.fetchImpl ?? fetch
  const maxRedirects = options?.maxRedirects ?? 5
  const timeoutMs = options?.timeoutMs ?? 20_000
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const combinedSignal = options?.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal

  let currentUrl = (await assertSafePublicUrl(rawUrl, { dnsLookup: options?.dnsLookup })).toString()
  let currentHeaders = { ...(options?.headers ?? {}) }
  let redirectCount = 0

  while (true) {
    const prevOrigin = new URL(currentUrl).origin
    const response = await fetchFn(currentUrl, {
      method: options?.method ?? 'GET',
      headers: currentHeaders,
      redirect: 'manual',
      signal: combinedSignal
    })

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      if (!location) {
        return { response, finalUrl: currentUrl, redirectCount }
      }
      if (redirectCount >= maxRedirects) {
        throw new Error(`重定向次数过多（>${maxRedirects}）`)
      }
      const nextParsed = new URL(location, currentUrl)
      await assertSafePublicUrl(nextParsed.toString(), { dnsLookup: options?.dnsLookup })
      if (nextParsed.origin !== prevOrigin) {
        currentHeaders = stripSensitiveHeaders(currentHeaders)
      }
      currentUrl = nextParsed.toString()
      redirectCount += 1
      continue
    }

    return { response, finalUrl: currentUrl, redirectCount }
  }
}

export function sanitizeDownloadFilename(rawName: string, fallbackStem = 'download', contentType?: string): string {
  const baseOnly = path.posix.basename(rawName.replace(/\\/g, '/'))
  let cleaned = baseOnly
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim()

  if (!cleaned) {
    cleaned = fallbackStem
  }

  const ext = path.extname(cleaned)
  let stem = ext ? cleaned.slice(0, -ext.length) : cleaned
  if (!stem || WINDOWS_RESERVED_NAMES.has(stem.toUpperCase())) {
    stem = `${stem || fallbackStem}_file`
  }

  let finalExt = ext
  if (!finalExt && contentType) {
    const mime = contentType.split(';')[0].trim().toLowerCase()
    if (CONTENT_TYPE_EXT_MAP[mime]) {
      finalExt = CONTENT_TYPE_EXT_MAP[mime]
    }
  }

  const candidate = `${stem}${finalExt}`
  return candidate.length > 160 ? `${stem.slice(0, 140)}${finalExt}` : candidate
}
