import { randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { lstat, mkdir, rename, stat, unlink } from 'node:fs/promises'
import path from 'node:path'
import type { ProtectedPathOptions } from '../../services/disk-cleaner/path-guard.ts'
import { assertPathInsideAuthorizedDirs, mergeAuthorizedDirs } from '../safety/authorized-dirs.ts'
import {
  assertSafePublicUrl,
  isBlockedDownloadFilename,
  safeFetch,
  sanitizeDownloadFilename,
  type DnsLookupFn
} from '../safety/net-guard.ts'
import { redactSensitiveText } from '../safety/redact.ts'
import { inferArtifactKindFromPath } from './fs-tools.ts'
import { AssistantToolError, type AssistantToolDefinition } from './registry.ts'

const MAX_WEB_FETCH_BYTES = 2 * 1024 * 1024
const DEFAULT_FETCH_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.8',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'
}

function sanitizeCustomHeaders(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== 'string') continue
    const lk = k.trim().toLowerCase()
    if (!lk || lk === 'host' || lk === 'content-length' || lk === 'connection') continue
    if (/[\r\n]/.test(k) || /[\r\n]/.test(v)) continue
    out[k.trim()] = v
  }
  return out
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number(dec)
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const code = parseInt(hex, 16)
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
}

function extractHtmlInfo(html: string, baseUrl: string, extractLinks: boolean): {
  title: string
  text: string
  images: Array<{ url: string; alt: string }>
  links: Array<{ url: string; text: string }>
} {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/\s+/g, ' ').trim()) : ''

  const images: Array<{ url: string; alt: string }> = []
  const seenImages = new Set<string>()
  const links: Array<{ url: string; text: string }> = []
  const seenLinks = new Set<string>()

  if (extractLinks) {
    const imgRe = /<img\b([^>]*?)>/gi
    let m: RegExpExecArray | null
    while ((m = imgRe.exec(html)) !== null && images.length < 50) {
      const attrs = m[1]
      const srcMatch = /\b(?:src|data-src|data-original)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs)
      const rawSrc = (srcMatch?.[1] ?? srcMatch?.[2] ?? srcMatch?.[3] ?? '').trim()
      if (!rawSrc || rawSrc.startsWith('data:')) continue
      try {
        const abs = new URL(rawSrc, baseUrl).toString()
        if (!/^https?:\/\//i.test(abs) || seenImages.has(abs)) continue
        seenImages.add(abs)
        const altMatch = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs)
        const alt = decodeHtmlEntities((altMatch?.[1] ?? altMatch?.[2] ?? '').trim()).slice(0, 100)
        images.push({ url: abs, alt })
      } catch {
        // Ignore invalid URL
      }
    }

    const linkRe = /<a\b([^>]*?)>([\s\S]*?)<\/a>/gi
    while ((m = linkRe.exec(html)) !== null && links.length < 50) {
      const attrs = m[1]
      const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs)
      const rawHref = (hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? '').trim()
      if (!rawHref || rawHref.startsWith('#') || /^javascript:/i.test(rawHref)) continue
      try {
        const abs = new URL(rawHref, baseUrl).toString()
        if (!/^https?:\/\//i.test(abs) || seenLinks.has(abs)) continue
        seenLinks.add(abs)
        const innerText = decodeHtmlEntities(m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, 120)
        links.push({ url: abs, text: innerText || abs })
      } catch {
        // Ignore invalid URL
      }
    }
  }

  const stripped = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article|header|footer|blockquote|pre|br)\s*>/gi, '\n')
    .replace(/<(br|hr)\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')

  const normalizedText = decodeHtmlEntities(stripped)
    .replace(/[ \t\r]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  return { title, text: normalizedText, images, links }
}

async function readResponseWithCap(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal
): Promise<{ text: string; truncated: boolean; byteLength: number }> {
  if (!response.body) {
    const raw = await response.text()
    const buf = Buffer.from(raw, 'utf8')
    const truncated = buf.byteLength > maxBytes
    const sliced = truncated ? buf.subarray(0, maxBytes).toString('utf8') : raw
    return { text: sliced, truncated, byteLength: buf.byteLength }
  }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let truncated = false

  try {
    while (true) {
      if (signal?.aborted) throw new Error('请求已取消')
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      if (total + value.byteLength > maxBytes) {
        const keep = maxBytes - total
        if (keep > 0) chunks.push(value.subarray(0, keep))
        total += keep
        truncated = true
        await reader.cancel().catch(() => {})
        break
      }
      chunks.push(value)
      total += value.byteLength
    }
  } finally {
    reader.releaseLock()
  }

  const merged = Buffer.concat(chunks)
  return { text: merged.toString('utf8'), truncated, byteLength: total }
}

function parseContentDispositionFilename(headerVal: string | null): string | null {
  if (!headerVal) return null
  const utf8Match = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i.exec(headerVal)
  if (utf8Match) {
    try {
      return decodeURIComponent(utf8Match[1].trim().replace(/^["']|["']$/g, ''))
    } catch {
      return utf8Match[1].trim().replace(/^["']|["']$/g, '')
    }
  }
  const plainMatch = /filename\s*=\s*(?:"([^"]+)"|'([^']+)'|([^;\r\n]+))/i.exec(headerVal)
  if (plainMatch) {
    return (plainMatch[1] ?? plainMatch[2] ?? plainMatch[3] ?? '').trim()
  }
  return null
}

export async function resolveDownloadSaveDir(
  rawSaveDir: string | undefined,
  deps: {
    getAuthorizedDirs: () => readonly string[]
    getDefaultDownloadDir: () => string
    protectedPaths?: ProtectedPathOptions
  },
  workspaceDir?: string
): Promise<string> {
  const defaultDir = path.resolve(deps.getDefaultDownloadDir())
  const allowedDirs = [...mergeAuthorizedDirs(deps.getAuthorizedDirs(), workspaceDir), defaultDir]
  const fallbackDir = workspaceDir?.trim() ? path.resolve(workspaceDir.trim()) : defaultDir
  if (!rawSaveDir || !rawSaveDir.trim()) {
    await mkdir(fallbackDir, { recursive: true })
    const auth = await assertPathInsideAuthorizedDirs(fallbackDir, allowedDirs, deps.protectedPaths)
    return auth.canonical
  }
  const auth = await assertPathInsideAuthorizedDirs(rawSaveDir.trim(), allowedDirs, deps.protectedPaths)
  await mkdir(auth.canonical, { recursive: true })
  return auth.canonical
}

export async function pickUniqueDestPath(dir: string, filename: string, overwrite: boolean): Promise<string> {
  const direct = path.join(dir, filename)
  if (overwrite) return direct
  const ext = path.extname(filename)
  const stem = ext ? filename.slice(0, -ext.length) : filename
  for (let i = 0; i < 1000; i++) {
    const candidateName = i === 0 ? filename : `${stem} (${i})${ext}`
    const candidatePath = path.join(dir, candidateName)
    const exists = await lstat(candidatePath).catch((err: NodeJS.ErrnoException) => {
      if (err?.code === 'ENOENT') return null
      throw err
    })
    if (!exists) return candidatePath
  }
  throw new AssistantToolError('TOO_MANY_DUPLICATES', `目录中同名文件过多：${filename}`)
}

export interface NetToolsDeps {
  getAuthorizedDirs: () => readonly string[]
  getDefaultDownloadDir: () => string
  protectedPaths?: ProtectedPathOptions
  dnsLookup?: DnsLookupFn
  fetchImpl?: typeof fetch
}

export function createNetTools(deps: NetToolsDeps): AssistantToolDefinition[] {
  const webFetchTool: AssistantToolDefinition = {
    name: 'web_fetch',
    title: '读取网页正文与提取链接',
    description:
      '安全抓取公开网页或 JSON 接口内容（内置 SSRF 内网防护），自动去除脚本/样式标签并返回正文文本、页面图片链接和文档链接列表，用于后续筛选或配合 net_download 下载。',
    pluginId: 'ai-assistant',
    riskClass: 'read',
    trustBoundary: 'untrusted_data',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', minLength: 8, maxLength: 2048 },
        maxChars: { type: 'integer', minimum: 500, maximum: 30000 },
        extractLinks: { type: 'boolean' },
        headers: {
          type: 'object',
          additionalProperties: { type: 'string' }
        }
      },
      required: ['url'],
      additionalProperties: false
    },
    execute: async (args, context) => {
      const rawUrl = String(args.url ?? '').trim()
      const maxChars = Math.min(typeof args.maxChars === 'number' ? args.maxChars : 16000, 30000)
      const extractLinks = args.extractLinks !== false
      const customHeaders = sanitizeCustomHeaders(args.headers)

      const { response, finalUrl, redirectCount } = await safeFetch(rawUrl, {
        headers: { ...DEFAULT_FETCH_HEADERS, ...customHeaders },
        timeoutMs: 20_000,
        maxRedirects: 5,
        signal: context.signal,
        dnsLookup: deps.dnsLookup,
        fetchImpl: deps.fetchImpl
      })

      const contentType = response.headers.get('content-type') || ''
      const { text: rawBody, truncated: bodyTruncated } = await readResponseWithCap(
        response,
        MAX_WEB_FETCH_BYTES,
        context.signal
      )

      let title = ''
      let processedText = rawBody
      let images: Array<{ url: string; alt: string }> = []
      let links: Array<{ url: string; text: string }> = []

      const lowerCt = contentType.toLowerCase()
      if (lowerCt.includes('application/json') || lowerCt.includes('+json')) {
        try {
          processedText = JSON.stringify(JSON.parse(rawBody), null, 2)
        } catch {
          processedText = rawBody
        }
      } else if (lowerCt.includes('text/html') || /^\s*<!doctype\s+html|^\s*<html\b/i.test(rawBody)) {
        const extracted = extractHtmlInfo(rawBody, finalUrl, extractLinks)
        title = extracted.title
        processedText = extracted.text
        images = extracted.images
        links = extracted.links
      }

      const redacted = redactSensitiveText(processedText)
      const textTruncated = bodyTruncated || redacted.length > maxChars
      const finalText = redacted.length > maxChars ? `${redacted.slice(0, maxChars)}\n... [内容已截断]` : redacted

      return {
        output: {
          url: finalUrl,
          status: response.status,
          ok: response.ok,
          redirectCount,
          contentType,
          title,
          text: finalText,
          truncated: textTruncated,
          images,
          links
        }
      }
    }
  }

  const netDownloadTool: AssistantToolDefinition = {
    name: 'net_download',
    title: '下载网络图片或文件',
    description:
      '从公开网页下载单个或批量（最多 20 个）图片、文档或直链资源到默认下载目录或已授权办公目录，禁止下载可执行脚本或系统危险文件。',
    pluginId: 'ai-assistant',
    riskClass: 'write',
    trustBoundary: 'trusted_meta',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', minLength: 8, maxLength: 2048 },
        filename: { type: 'string', maxLength: 200 },
        headers: {
          type: 'object',
          additionalProperties: { type: 'string' }
        },
        items: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          items: {
            type: 'object',
            properties: {
              url: { type: 'string', minLength: 8, maxLength: 2048 },
              filename: { type: 'string', maxLength: 200 },
              headers: {
                type: 'object',
                additionalProperties: { type: 'string' }
              }
            },
            required: ['url'],
            additionalProperties: false
          }
        },
        saveDir: { type: 'string', maxLength: 600 },
        overwrite: { type: 'boolean' },
        maxFileMb: { type: 'integer', minimum: 1, maximum: 500 }
      },
      additionalProperties: false
    },
    execute: async (args, context) => {
      const itemsInput: Array<{ url: string; filename?: string; headers?: Record<string, string> }> = []
      if (Array.isArray(args.items) && args.items.length > 0) {
        for (const item of args.items) {
          if (item && typeof item === 'object' && typeof (item as { url?: unknown }).url === 'string') {
            const obj = item as { url: string; filename?: string; headers?: Record<string, string> }
            itemsInput.push({
              url: obj.url.trim(),
              filename: typeof obj.filename === 'string' && obj.filename.trim() ? obj.filename.trim() : undefined,
              headers: sanitizeCustomHeaders(obj.headers)
            })
          }
        }
      } else if (typeof args.url === 'string' && args.url.trim()) {
        itemsInput.push({
          url: args.url.trim(),
          filename: typeof args.filename === 'string' && args.filename.trim() ? args.filename.trim() : undefined,
          headers: sanitizeCustomHeaders(args.headers)
        })
      }

      if (itemsInput.length === 0 || itemsInput.length > 20) {
        throw new AssistantToolError('INVALID_ARGS', '请提供 url 或 1~20 条 items 下载列表')
      }

      // 预校验 URL 与显式文件名扩展名
      for (const item of itemsInput) {
        await assertSafePublicUrl(item.url, { dnsLookup: deps.dnsLookup })
        if (item.filename && isBlockedDownloadFilename(item.filename)) {
          throw new AssistantToolError('BLOCKED_EXTENSION', `安全策略禁止下载可执行或脚本类文件：${item.filename}`)
        }
        if (isBlockedDownloadFilename(new URL(item.url).pathname)) {
          throw new AssistantToolError('BLOCKED_EXTENSION', `安全策略禁止下载可执行或脚本类链接：${item.url}`)
        }
      }

      const saveDir = await resolveDownloadSaveDir(
        typeof args.saveDir === 'string' ? args.saveDir : undefined,
        deps,
        context.workspaceDir
      )
      const overwrite = Boolean(args.overwrite)
      const maxFileMb = Math.min(typeof args.maxFileMb === 'number' ? args.maxFileMb : 100, 500)
      const maxBytes = maxFileMb * 1024 * 1024

      const results: Array<{
        url: string
        ok: boolean
        path?: string
        filename?: string
        sizeBytes?: number
        contentType?: string
        error?: string
      }> = []
      const artifacts: Array<{ kind: ReturnType<typeof inferArtifactKindFromPath>; title: string; path: string }> = []

      for (let idx = 0; idx < itemsInput.length; idx++) {
        if (context.signal?.aborted) break
        const item = itemsInput[idx]
        let partPath = ''
        try {
          const { response, finalUrl } = await safeFetch(item.url, {
            headers: {
              'User-Agent': DEFAULT_FETCH_HEADERS['User-Agent'],
              Accept: '*/*',
              ...(item.headers ?? {})
            },
            timeoutMs: 60_000,
            maxRedirects: 5,
            signal: context.signal,
            dnsLookup: deps.dnsLookup,
            fetchImpl: deps.fetchImpl
          })

          if (!response.ok) {
            throw new AssistantToolError('HTTP_ERROR', `HTTP ${response.status} ${response.statusText || ''}`.trim())
          }

          const contentType = response.headers.get('content-type') || ''
          const contentLenHeader = response.headers.get('content-length')
          if (contentLenHeader) {
            const declaredLen = Number(contentLenHeader)
            if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
              throw new AssistantToolError(
                'FILE_TOO_LARGE',
                `文件大小 (${Math.round(declaredLen / (1024 * 1024))}MB) 超过上限 ${maxFileMb}MB`
              )
            }
          }

          const cdName = parseContentDispositionFilename(response.headers.get('content-disposition'))
          const urlName = decodeURIComponent(path.posix.basename(new URL(finalUrl).pathname || '') || '')
          const candidateRaw = item.filename || cdName || urlName || `download-${idx + 1}`
          const safeName = sanitizeDownloadFilename(candidateRaw, `download-${idx + 1}`, contentType)
          if (isBlockedDownloadFilename(safeName)) {
            throw new AssistantToolError('BLOCKED_EXTENSION', `响应文件名命中危险扩展名限制：${safeName}`)
          }

          const destPath = await pickUniqueDestPath(saveDir, safeName, overwrite)
          partPath = `${destPath}.part-${randomUUID().slice(0, 8)}`
          const ws = createWriteStream(partPath)

          let downloaded = 0
          let lastEmit = 0
          try {
            if (response.body) {
              const reader = response.body.getReader()
              try {
                while (true) {
                  if (context.signal?.aborted) throw new AssistantToolError('CANCELED', '下载已取消')
                  const { done, value } = await reader.read()
                  if (done) break
                  if (!value) continue
                  downloaded += value.byteLength
                  if (downloaded > maxBytes) {
                    await reader.cancel().catch(() => {})
                    throw new AssistantToolError('FILE_TOO_LARGE', `下载字节超过上限 ${maxFileMb}MB`)
                  }
                  await new Promise<void>((resolve, reject) => {
                    const ok = ws.write(value, (err) => (err ? reject(err) : resolve()))
                    if (!ok) ws.once('drain', resolve)
                  })
                  const now = Date.now()
                  if (now - lastEmit >= 500) {
                    lastEmit = now
                    context.onShellOutput?.('stdout', `[net_download] (${idx + 1}/${itemsInput.length}) ${safeName}: ${Math.round(downloaded / 1024)} KB\n`)
                  }
                }
              } finally {
                reader.releaseLock()
              }
            } else {
              const buf = Buffer.from(await response.arrayBuffer())
              if (buf.byteLength > maxBytes) {
                throw new AssistantToolError('FILE_TOO_LARGE', `下载字节超过上限 ${maxFileMb}MB`)
              }
              downloaded = buf.byteLength
              ws.write(buf)
            }
            await new Promise<void>((resolve, reject) => {
              ws.end((err?: Error | null) => (err ? reject(err) : resolve()))
            })
            await rename(partPath, destPath)
            partPath = ''
          } catch (err) {
            ws.destroy()
            if (partPath) await unlink(partPath).catch(() => {})
            throw err
          }

          const finalStat = await stat(destPath)
          context.onShellOutput?.('stdout', `[net_download] 完成 ${safeName} -> ${destPath}\n`)
          results.push({
            url: item.url,
            ok: true,
            path: destPath,
            filename: path.basename(destPath),
            sizeBytes: finalStat.size,
            contentType
          })
          artifacts.push({
            kind: inferArtifactKindFromPath(destPath),
            title: path.basename(destPath),
            path: destPath
          })
        } catch (err: unknown) {
          if (partPath) await unlink(partPath).catch(() => {})
          results.push({
            url: item.url,
            ok: false,
            error: err instanceof Error ? err.message : '下载失败'
          })
        }
      }

      const succeededCount = results.filter((r) => r.ok).length
      const failedCount = results.length - succeededCount
      return {
        output: {
          saveDir,
          succeededCount,
          failedCount,
          items: results
        },
        artifacts
      }
    }
  }

  return [webFetchTool, netDownloadTool]
}
