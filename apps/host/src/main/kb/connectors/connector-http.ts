import type { KbConnectorProvider } from '../../../shared/kb.ts'

export type KbConnectorFetchResponse = {
  status: number
  headers: { get(name: string): string | null }
  text(): Promise<string>
  arrayBuffer(): Promise<ArrayBuffer>
}

export type KbConnectorFetch = (
  input: string,
  init: {
    method: string
    headers: Record<string, string>
    redirect: string
    signal?: AbortSignal
  }
) => Promise<KbConnectorFetchResponse>

export class ConnectorHttpError extends Error {
  readonly status?: number
  constructor(message: string, status?: number) {
    super(message)
    this.name = 'ConnectorHttpError'
    this.status = status
  }
}

export class ConnectorAuthError extends ConnectorHttpError {
  constructor(status: number) {
    super(status === 401 ? '认证失败（401），请检查 PAT 或账号密码' : '没有访问权限（403），请检查账号权限', status)
    this.name = 'ConnectorAuthError'
  }
}

export class ConnectorNotFoundError extends ConnectorHttpError {
  constructor() {
    super('远程文档不存在或已被删除（404）', 404)
    this.name = 'ConnectorNotFoundError'
  }
}

export interface KbConnectorHttpDeps {
  baseUrl: string
  provider: KbConnectorProvider
  authHeader?: string
  fetchImpl: KbConnectorFetch
  requestIntervalMs?: number
  timeoutMs?: number
  maxResponseBytes?: number
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  onLog?: (entry: { method: string; url: string; status?: number; durationMs: number; error?: string }) => void
}

const BACKOFF_MS = [1000, 5000, 15000]
const MAX_RETRIES = 3
const MAX_REDIRECTS = 5

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export class KbConnectorHttpClient {
  private readonly base: URL
  private readonly basePath: string
  private readonly deps: KbConnectorHttpDeps & {
    requestIntervalMs: number
    timeoutMs: number
    maxResponseBytes: number
    sleep: (ms: number) => Promise<void>
    now: () => number
  }
  private lastRequestAt = 0
  private throttleChain: Promise<void> = Promise.resolve()

  constructor(deps: KbConnectorHttpDeps) {
    this.base = new URL(deps.baseUrl)
    this.basePath = this.base.pathname === '/' ? '' : this.base.pathname.replace(/\/+$/, '')
    this.deps = {
      ...deps,
      requestIntervalMs: deps.requestIntervalMs ?? 150,
      timeoutMs: deps.timeoutMs ?? 30_000,
      maxResponseBytes: deps.maxResponseBytes ?? 10 * 1024 * 1024,
      sleep: deps.sleep ?? defaultSleep,
      now: deps.now ?? (() => Date.now())
    }
  }

  private allowedPrefixes(): string[] {
    return this.deps.provider === 'confluence' ? ['/rest/api/', '/download/'] : ['/rest/api/2/']
  }

  /** Resolve a caller path to an absolute URL, enforcing same-origin + path whitelist. */
  public resolveUrl(rawPath: string): string {
    const trimmed = String(rawPath ?? '').trim()
    if (!trimmed) throw new ConnectorHttpError('请求路径无效')
    let url: URL
    try {
      url = new URL(trimmed, this.base)
    } catch {
      throw new ConnectorHttpError('请求路径无效')
    }
    if (url.origin !== this.base.origin) {
      throw new ConnectorHttpError(`拒绝非同源请求：${url.origin}`)
    }
    const pathname = url.pathname
    const rel = this.basePath && pathname.startsWith(this.basePath) ? pathname.slice(this.basePath.length) : pathname
    const normalizedRel = '/' + rel.replace(/^\/+/, '')
    // Collapse dot segments manually so "/rest/api/../../admin" cannot escape the whitelist.
    const segments: string[] = []
    for (const seg of normalizedRel.split('/')) {
      if (seg === '' || seg === '.') continue
      if (seg === '..') {
        segments.pop()
        continue
      }
      segments.push(seg)
    }
    const relPath = '/' + segments.join('/')
    const allowed = this.allowedPrefixes().some((prefix) => relPath.startsWith(prefix) || relPath === prefix.replace(/\/$/, ''))
    if (!allowed) {
      throw new ConnectorHttpError(`不允许的请求路径：${relPath}`)
    }
    const resolved = new URL(`${this.base.origin}${this.basePath}${relPath}`)
    resolved.search = url.search
    return resolved.toString()
  }

  private async throttle(): Promise<void> {
    const interval = this.deps.requestIntervalMs
    if (interval <= 0) return
    const run = async () => {
      const wait = this.lastRequestAt + interval - this.deps.now()
      if (wait > 0) await this.deps.sleep(wait)
      this.lastRequestAt = this.deps.now()
    }
    const next = this.throttleChain.then(run, run)
    this.throttleChain = next.then(
      () => {},
      () => {}
    )
    await next
  }

  private log(entry: { method: string; url: string; status?: number; durationMs: number; error?: string }): void {
    try {
      const safeUrl = entry.url.split('?')[0]
      this.deps.onLog?.({ ...entry, url: safeUrl })
    } catch {
      // logging must never break requests
    }
  }

  private async requestWithRetries(
    initialUrl: string,
    accept: string,
    signal?: AbortSignal
  ): Promise<{ response: KbConnectorFetchResponse; finalUrl: string }> {
    let lastError: unknown
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
      try {
        return await this.requestOnce(initialUrl, accept, signal)
      } catch (err) {
        if (err instanceof ConnectorAuthError || err instanceof ConnectorNotFoundError) throw err
        if (err instanceof ConnectorHttpError && err.status !== undefined && err.status !== 429 && err.status < 500) throw err
        lastError = err
        if (attempt >= MAX_RETRIES) break
        const retryAfterMs =
          err instanceof ConnectorHttpError && err.status === 429 ? ((err as ConnectorHttpError & { retryAfterMs?: number }).retryAfterMs ?? 0) : 0
        const backoff = retryAfterMs > 0 ? Math.min(retryAfterMs, 60_000) : BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)]
        await this.deps.sleep(backoff)
      }
    }
    if (lastError instanceof ConnectorHttpError) throw lastError
    throw new ConnectorHttpError(lastError instanceof Error ? lastError.message : '网络请求失败')
  }

  private async requestOnce(
    initialUrl: string,
    accept: string,
    callerSignal?: AbortSignal
  ): Promise<{ response: KbConnectorFetchResponse; finalUrl: string }> {
    let currentUrl = initialUrl
    for (let redirectCount = 0; redirectCount <= MAX_REDIRECTS; redirectCount += 1) {
      await this.throttle()
      const startedAt = this.deps.now()
      const controller = new AbortController()
      const onAbort = () => controller.abort()
      callerSignal?.addEventListener('abort', onAbort, { once: true })
      const timer = setTimeout(() => controller.abort(), this.deps.timeoutMs)
      let response: KbConnectorFetchResponse
      try {
        const headers: Record<string, string> = {
          Accept: accept,
          'User-Agent': 'Doujiao-KB-Connector/1.0'
        }
        if (this.deps.authHeader) headers.Authorization = this.deps.authHeader
        response = await this.deps.fetchImpl(currentUrl, {
          method: 'GET',
          headers,
          redirect: 'manual',
          signal: controller.signal
        })
      } catch (err) {
        this.log({ method: 'GET', url: currentUrl, durationMs: this.deps.now() - startedAt, error: err instanceof Error ? err.message : String(err) })
        if (callerSignal?.aborted) throw new ConnectorHttpError('同步已取消')
        throw err
      } finally {
        clearTimeout(timer)
        callerSignal?.removeEventListener('abort', onAbort)
      }
      this.log({ method: 'GET', url: currentUrl, status: response.status, durationMs: this.deps.now() - startedAt })

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location') ?? response.headers.get('Location')
        if (!location) throw new ConnectorHttpError(`服务器返回重定向但缺少 Location（${response.status}）`, response.status)
        if (redirectCount >= MAX_REDIRECTS) throw new ConnectorHttpError('重定向次数过多', response.status)
        let nextUrl: string
        try {
          nextUrl = this.resolveUrl(location)
        } catch (err) {
          throw new ConnectorHttpError(`拒绝不安全的重定向：${err instanceof Error ? err.message : String(err)}`, response.status)
        }
        currentUrl = nextUrl
        continue
      }

      if (response.status === 401 || response.status === 403) throw new ConnectorAuthError(response.status)
      if (response.status === 404) throw new ConnectorNotFoundError()
      if (response.status === 429) {
        const retryAfter = Number(response.headers.get('retry-after') ?? '0')
        const err = new ConnectorHttpError('请求过于频繁（429）', 429) as ConnectorHttpError & { retryAfterMs?: number }
        err.retryAfterMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 2000
        throw err
      }
      if (response.status >= 400) {
        throw new ConnectorHttpError(`远程服务返回错误（${response.status}）`, response.status)
      }
      return { response, finalUrl: currentUrl }
    }
    throw new ConnectorHttpError('重定向次数过多')
  }

  private async readLimited(response: KbConnectorFetchResponse): Promise<Buffer> {
    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.byteLength > this.deps.maxResponseBytes) {
      throw new ConnectorHttpError(`响应过大（${buffer.byteLength} 字节，上限 ${this.deps.maxResponseBytes}）`)
    }
    return buffer
  }

  public async getBuffer(path: string, options?: { signal?: AbortSignal; accept?: string }): Promise<Buffer> {
    const url = this.resolveUrl(path)
    const { response } = await this.requestWithRetries(url, options?.accept ?? '*/*', options?.signal)
    return this.readLimited(response)
  }

  public async getText(path: string, options?: { signal?: AbortSignal }): Promise<string> {
    const buffer = await this.getBuffer(path, { signal: options?.signal, accept: 'text/plain, text/html, */*' })
    return buffer.toString('utf8')
  }

  public async getJson<T>(path: string, options?: { signal?: AbortSignal }): Promise<T> {
    const url = this.resolveUrl(path)
    const { response } = await this.requestWithRetries(url, 'application/json', options?.signal)
    const buffer = await this.readLimited(response)
    const text = buffer.toString('utf8')
    try {
      return JSON.parse(text) as T
    } catch {
      throw new ConnectorHttpError('远程响应不是合法 JSON')
    }
  }

  /** Binary download helper (attachments/images). Same GET-only path as getBuffer. */
  public async getBinary(path: string, options?: { signal?: AbortSignal }): Promise<Buffer> {
    return this.getBuffer(path, options)
  }
}
