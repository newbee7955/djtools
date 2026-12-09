import { ConnectorNotFoundError, type KbConnectorHttpClient } from '../connector-http.ts'

export interface ConfluenceSpaceData {
  key: string
  name: string
}

export interface ConfluencePageSummary {
  externalId: string
  title: string
  spaceKey: string
  spaceName?: string
  version?: string
  updatedAt?: string
  url: string
}

export interface ConfluencePageData extends ConfluencePageSummary {
  ancestors: string[]
  storage: string
}

type JsonRecord = Record<string, any>

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonRecord) : {}
}

function resultsOf(payload: unknown): JsonRecord[] {
  const root = asRecord(payload)
  return Array.isArray(root.results) ? root.results.map(asRecord) : []
}

export class KbConfluenceClient {
  private readonly http: KbConnectorHttpClient
  private readonly baseUrl: string

  constructor(http: KbConnectorHttpClient, baseUrl: string) {
    this.http = http
    this.baseUrl = baseUrl
  }

  private pageUrl(pageId: string): string {
    return `${this.baseUrl.replace(/\/+$/, '')}/pages/viewpage.action?pageId=${encodeURIComponent(pageId)}`
  }

  private mapSummary(raw: JsonRecord): ConfluencePageSummary {
    const space = asRecord(raw.space)
    const versionObj = asRecord(raw.version)
    const lastUpdated = asRecord(asRecord(raw.history).lastUpdated)
    const versionNumber = versionObj.number
    return {
      externalId: String(raw.id ?? ''),
      title: String(raw.title ?? '').trim(),
      spaceKey: String(space.key ?? '').trim(),
      spaceName: typeof space.name === 'string' && space.name.trim() ? space.name.trim() : undefined,
      version: typeof versionNumber === 'number' || typeof versionNumber === 'string' ? String(versionNumber) : undefined,
      updatedAt:
        (typeof lastUpdated.when === 'string' && lastUpdated.when) ||
        (typeof versionObj.when === 'string' && versionObj.when) ||
        undefined,
      url: this.pageUrl(String(raw.id ?? ''))
    }
  }

  public async testConnection(): Promise<{ user?: string }> {
    const data = await this.http.getJson<JsonRecord>('/rest/api/user/current')
    const user = [data.displayName, data.username].find((v) => typeof v === 'string' && v.trim()) as string | undefined
    return { user: user?.trim() }
  }

  public async listSpaces(): Promise<ConfluenceSpaceData[]> {
    const data = await this.http.getJson<unknown>('/rest/api/space?type=global&limit=500')
    return resultsOf(data)
      .map((raw) => ({
        key: String(raw.key ?? '').trim(),
        name: String(raw.name ?? raw.key ?? '').trim()
      }))
      .filter((s) => s.key)
  }

  public async listPagesBySpace(
    spaceKey: string,
    options: { start?: number; limit?: number } = {}
  ): Promise<{ results: ConfluencePageSummary[]; size: number }> {
    const start = options.start ?? 0
    const limit = options.limit ?? 50
    const path = `/rest/api/content?type=page&spaceKey=${encodeURIComponent(spaceKey)}&limit=${limit}&start=${start}&expand=version,space,ancestors`
    const data = await this.http.getJson<JsonRecord>(path)
    return {
      results: resultsOf(data).map((raw) => this.mapSummary(raw)),
      size: typeof data.size === 'number' ? data.size : resultsOf(data).length
    }
  }

  public async searchByCql(
    cql: string,
    options: { start?: number; limit?: number } = {}
  ): Promise<{ results: ConfluencePageSummary[]; size: number }> {
    const start = options.start ?? 0
    const limit = options.limit ?? 50
    const path = `/rest/api/content/search?cql=${encodeURIComponent(cql)}&limit=${limit}&start=${start}&expand=version,space`
    const data = await this.http.getJson<JsonRecord>(path)
    return {
      results: resultsOf(data).map((raw) => this.mapSummary(raw)),
      size: typeof data.size === 'number' ? data.size : resultsOf(data).length
    }
  }

  public async getPage(pageId: string): Promise<ConfluencePageData> {
    const path = `/rest/api/content/${encodeURIComponent(pageId)}?expand=body.storage,version,space,ancestors,history.lastUpdated`
    const raw = asRecord(await this.http.getJson<unknown>(path))
    const summary = this.mapSummary(raw)
    const storageValue = asRecord(asRecord(asRecord(raw.body).storage).value)
    const storage =
      typeof asRecord(raw.body).storage?.value === 'string' ? String(asRecord(raw.body).storage.value) : ''
    void storageValue
    const ancestors = Array.isArray(raw.ancestors)
      ? raw.ancestors
          .map((a) => String(asRecord(a).title ?? '').trim())
          .filter(Boolean)
      : []
    return { ...summary, ancestors, storage }
  }

  public async getPageByTitle(spaceKey: string, title: string): Promise<ConfluencePageData | null> {
    const path = `/rest/api/content?type=page&spaceKey=${encodeURIComponent(spaceKey)}&title=${encodeURIComponent(title)}&expand=version,space,ancestors`
    const data = await this.http.getJson<JsonRecord>(path)
    const first = resultsOf(data)[0]
    if (!first?.id) return null
    return this.getPage(String(first.id))
  }

  /** List direct child pages of a page (used for page-subtree scopes). */
  public async listChildPages(
    pageId: string,
    options: { start?: number; limit?: number } = {}
  ): Promise<{ results: ConfluencePageSummary[]; size: number }> {
    const start = options.start ?? 0
    const limit = options.limit ?? 50
    const path = `/rest/api/content/${encodeURIComponent(pageId)}/child/page?expand=version,space,ancestors&limit=${limit}&start=${start}`
    const data = await this.http.getJson<JsonRecord>(path)
    return {
      results: resultsOf(data).map((raw) => this.mapSummary(raw)),
      size: typeof data.size === 'number' ? data.size : resultsOf(data).length
    }
  }

  /**
   * Enumerate root pages plus all descendants (BFS over child-page listings).
   * Roots are fetched via getPage for their summary; missing roots are skipped.
   */
  public async listSubtreeSummaries(rootIds: string[], maxItems = 5000): Promise<ConfluencePageSummary[]> {
    const out: ConfluencePageSummary[] = []
    const seen = new Set<string>()
    const expandQueue: string[] = []
    for (const rootIdRaw of rootIds) {
      const rootId = String(rootIdRaw).trim()
      if (!rootId || seen.has(rootId) || out.length >= maxItems) continue
      seen.add(rootId)
      try {
        const page = await this.getPage(rootId)
        out.push({
          externalId: page.externalId,
          title: page.title,
          spaceKey: page.spaceKey,
          ...(page.spaceName ? { spaceName: page.spaceName } : {}),
          version: page.version,
          updatedAt: page.updatedAt,
          url: page.url
        })
        expandQueue.push(rootId)
      } catch (err) {
        if (err instanceof ConnectorNotFoundError) continue
        throw err
      }
    }
    while (expandQueue.length > 0 && out.length < maxItems) {
      const parentId = expandQueue.shift()!
      let start = 0
      for (;;) {
        const page = await this.listChildPages(parentId, { start, limit: 50 })
        for (const child of page.results) {
          if (seen.has(child.externalId)) continue
          seen.add(child.externalId)
          out.push(child)
          expandQueue.push(child.externalId)
          if (out.length >= maxItems) break
        }
        if (page.results.length < 50 || out.length >= maxItems) break
        start += 50
      }
    }
    return out
  }

  public async resolveAttachmentDownload(pageId: string, filename: string): Promise<string | null> {
    const path = `/rest/api/content/${encodeURIComponent(pageId)}/child/attachment?filename=${encodeURIComponent(filename)}`
    const data = await this.http.getJson<JsonRecord>(path)
    const first = resultsOf(data)[0]
    const download = asRecord(first?._links).download
    return typeof download === 'string' && download.trim() ? download : null
  }
}
