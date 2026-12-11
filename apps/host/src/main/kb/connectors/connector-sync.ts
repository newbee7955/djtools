import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import path from 'node:path'
import type {
  KbConnectorConfig,
  KbConnectorPlanItem,
  KbConnectorPlanResult,
  KbConnectorProgressEvent,
  KbConnectorSyncState,
  KbConnectorSyncResultSummary,
  KbEntryTypeConfig,
  KbSourceSyncResult
} from '../../../shared/kb.ts'
import type { KbConnectorStore } from './connector-store.ts'
import {
  ConnectorAuthError,
  ConnectorHttpError,
  ConnectorNotFoundError,
  type KbConnectorHttpClient
} from './connector-http.ts'
import { KbConfluenceClient, type ConfluencePageData } from './confluence/client.ts'
import { confluenceStorageToMarkdown, extractStorageImages } from './confluence/storage-to-md.ts'
import { KbJiraClient, type JiraCommentData, type JiraIssueData } from './jira/client.ts'
import { jiraBodyToMarkdown } from './jira/wiki-to-md.ts'
import { buildConfluenceCql, buildJiraJql } from './queries.ts'
import {
  importRemoteEntry,
  remoteImagePlaceholder,
  scanLegacyRemoteEntries,
  scanRemoteEntries,
  type ExistingRemoteEntry,
  type RemoteEntryDraft,
  type RemoteImportResult
} from './connector-import.ts'
import { updateEntryFrontMatterAtomic } from '../entry-writer.ts'

export interface KbConnectorSyncDeps {
  store: KbConnectorStore
  rootDirProvider: () => string
  httpFactory: (config: KbConnectorConfig, secret: string | undefined) => KbConnectorHttpClient
  maxAttachmentBytes: number | (() => number)
  onEntryUpdated?: (relativePath: string) => void | Promise<void>
  onProgress?: (event: KbConnectorProgressEvent) => void
  onReprocessAi?: (relativePath: string) => Promise<boolean>
  entryTypes?: KbEntryTypeConfig[]
  now?: () => number
  isoNow?: () => string
}

interface ConnectorStateFile {
  version: 1
  states: KbConnectorSyncState[]
}

const PAGE_SIZE = 50
const OVERLAP_MS = 10 * 60 * 1000

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function deterministicSummary(markdown: string, maxLen = 200): string {
  const withoutCode = String(markdown ?? '').replace(/```[\s\S]*?```/g, ' ')
  const paragraphs = withoutCode.split(/\n{2,}/)
  for (const paragraph of paragraphs) {
    const cleaned = paragraph
      .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .split('\n')
      .map((line) =>
        line
          .replace(/^\s{0,3}#{1,6}\s+/, '')
          .replace(/^\s*>\s?/, '')
          .replace(/^\s*[-*+]\s+/, '')
          .replace(/\*\*([^*]+)\*\*/g, '$1')
          .replace(/`([^`]+)`/g, '$1')
          .replace(/[*_~]/g, '')
          .trim()
      )
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (cleaned) return cleaned.slice(0, maxLen)
  }
  return ''
}

function maxIso(current: string | undefined, candidate: string | undefined): string | undefined {
  if (!candidate) return current
  if (!current) return candidate
  const a = Date.parse(current)
  const b = Date.parse(candidate)
  if (Number.isFinite(a) && Number.isFinite(b)) return b >= a ? candidate : current
  return candidate > current ? candidate : current
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && (err.name === 'AbortError' || /取消/.test(err.message))
}

export class KbConnectorSyncService {
  private readonly deps: KbConnectorSyncDeps & {
    now: () => number
    isoNow: () => string
  }
  private states = new Map<string, KbConnectorSyncState>()
  private loadedRootDir: string | null = null
  private readonly inFlight = new Map<string, AbortController>()
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(deps: KbConnectorSyncDeps) {
    this.deps = {
      ...deps,
      now: deps.now ?? (() => Date.now()),
      isoNow: deps.isoNow ?? (() => new Date().toISOString())
    }
  }

  // --------------------------------------------------------------------------
  // State persistence (.kb/connectors/state.json)
  // --------------------------------------------------------------------------

  private stateFilePath(rootDir: string): string {
    return path.join(rootDir, '.kb', 'connectors', 'state.json')
  }

  private async ensureStatesLoaded(rootDir: string): Promise<void> {
    if (this.loadedRootDir === rootDir) return
    this.states = new Map()
    this.loadedRootDir = rootDir
    try {
      const text = await readFile(this.stateFilePath(rootDir), 'utf8')
      const parsed = JSON.parse(text) as Partial<ConnectorStateFile>
      if (Array.isArray(parsed.states)) {
        for (const state of parsed.states) {
          if (state && typeof state.connectorId === 'string') {
            this.states.set(state.connectorId, {
              connectorId: state.connectorId,
              cursor: typeof state.cursor === 'string' ? state.cursor : undefined,
              lastFullReconcileAt:
                typeof state.lastFullReconcileAt === 'string' ? state.lastFullReconcileAt : undefined,
              status: state.status === 'auth-failed' || state.status === 'unreachable' || state.status === 'error' ? state.status : 'ok',
              lastResult: state.lastResult
            })
          }
        }
      }
    } catch {
      // missing/unreadable state file: start empty (state is derived data)
    }
  }

  private async saveStates(rootDir: string): Promise<void> {
    const filePath = this.stateFilePath(rootDir)
    await mkdir(path.dirname(filePath), { recursive: true })
    const payload: ConnectorStateFile = { version: 1, states: [...this.states.values()] }
    const tempPath = `${filePath}.${randomUUID()}.tmp`
    const handle = await open(tempPath, 'wx', 0o600)
    try {
      await handle.writeFile(JSON.stringify(payload, null, 2), 'utf8')
      await handle.sync()
      await handle.close()
      await rename(tempPath, filePath)
    } finally {
      await handle.close().catch(() => {})
      await unlink(tempPath).catch(() => {})
    }
  }

  private getStateOrDefault(config: KbConnectorConfig): KbConnectorSyncState {
    const existing = this.states.get(config.id)
    if (existing) return existing
    return { connectorId: config.id, status: config.sync.enabled ? 'ok' : 'paused' }
  }

  public getStatus(config: KbConnectorConfig): KbConnectorSyncState {
    if (this.inFlight.has(config.id)) {
      return { ...this.getStateOrDefault(config), status: 'syncing' }
    }
    return this.getStateOrDefault(config)
  }

  public async getStates(): Promise<KbConnectorSyncState[]> {
    const rootDir = this.deps.rootDirProvider()
    if (rootDir) await this.ensureStatesLoaded(rootDir).catch(() => {})
    return this.deps.store.list().map((cfg) => this.getStatus(cfg))
  }

  private setState(connectorId: string, patch: Partial<KbConnectorSyncState>): KbConnectorSyncState {
    const current = this.states.get(connectorId) ?? { connectorId, status: 'ok' as const }
    const next = { ...current, ...patch, connectorId }
    this.states.set(connectorId, next)
    return next
  }

  // --------------------------------------------------------------------------
  // Helpers
  // --------------------------------------------------------------------------

  /** Load persisted sync states for the current KB root (no-op when KB is unavailable). */
  public async init(): Promise<void> {
    const rootDir = this.deps.rootDirProvider()
    if (!rootDir) return
    await this.ensureStatesLoaded(rootDir).catch(() => {})
  }

  private requireRootDir(): string {
    const rootDir = this.deps.rootDirProvider()
    if (!rootDir) throw new Error('知识库目录不可用')
    return rootDir
  }

  public httpFor(config: KbConnectorConfig): KbConnectorHttpClient {
    return this.deps.httpFactory(config, this.deps.store.getSecret(config.id))
  }

  private emitProgress(event: KbConnectorProgressEvent): void {
    try {
      this.deps.onProgress?.(event)
    } catch {
      // subscriber errors must not break sync
    }
  }

  private importDeps(): { maxAttachmentBytes: number; entryTypes?: KbEntryTypeConfig[] } {
    return {
      maxAttachmentBytes:
        typeof this.deps.maxAttachmentBytes === 'function'
          ? this.deps.maxAttachmentBytes()
          : this.deps.maxAttachmentBytes,
      ...(this.deps.entryTypes ? { entryTypes: this.deps.entryTypes } : {})
    }
  }

  private emptySummary(): KbConnectorSyncResultSummary {
    const startedAt = this.deps.isoNow()
    return {
      startedAt,
      finishedAt: startedAt,
      created: 0,
      updated: 0,
      unchanged: 0,
      missing: 0,
      failed: 0,
      errors: []
    }
  }

  private tally(result: RemoteImportResult, summary: KbConnectorSyncResultSummary, externalId: string): void {
    if (result.action === 'created') summary.created += 1
    else if (result.action === 'updated') summary.updated += 1
    else if (result.action === 'unchanged') summary.unchanged += 1
    else {
      summary.failed += 1
      summary.errors.push({ externalId, message: '原文节已被用户手动修改，已跳过同步（冲突）' })
    }
  }

  private async notifyEntryUpdated(relativePath: string): Promise<void> {
    try {
      await this.deps.onEntryUpdated?.(relativePath)
    } catch {
      // watcher will still pick the change up
    }
  }

  private async maybeReprocessAi(config: KbConnectorConfig, draft: RemoteEntryDraft, relativePath: string): Promise<void> {
    if (!config.sync.reprocessAiOnSync || draft.privacy === 'private' || !this.deps.onReprocessAi) return
    try {
      await this.deps.onReprocessAi(relativePath)
    } catch {
      // AI reprocess failure must not fail the sync itself
    }
  }

  private async markDeleted(
    rootDir: string,
    entry: ExistingRemoteEntry,
    remoteOverride?: ExistingRemoteEntry['frontMatter']['source']['remote']
  ): Promise<void> {
    const nowIso = this.deps.isoNow()
    await updateEntryFrontMatterAtomic(rootDir, entry.relativePath, (fm) => {
      const remote = fm.source.remote ?? remoteOverride
      return {
        frontMatter: {
          ...fm,
          source: {
            ...fm.source,
            remote: remote ? { ...remote, deletedAt: nowIso } : remote
          }
        }
      }
    })
    await this.notifyEntryUpdated(entry.relativePath)
  }

  private latestByExternalId(entries: ExistingRemoteEntry[]): Map<string, ExistingRemoteEntry> {
    const sorted = [...entries].sort((a, b) => {
      const ta = a.frontMatter.updatedAt || a.frontMatter.capturedAt || ''
      const tb = b.frontMatter.updatedAt || b.frontMatter.capturedAt || ''
      return tb.localeCompare(ta)
    })
    const map = new Map<string, ExistingRemoteEntry>()
    for (const entry of sorted) {
      const extId = entry.frontMatter.source.remote?.externalId
      if (extId && !map.has(extId)) map.set(extId, entry)
    }
    return map
  }

  /**
   * Current connector entries plus legacy entries that predate `source.remote`.
   * Legacy entries are matched in-memory by page URL so sync plans classify them
   * as unchanged/update instead of create. Only matched candidates are consulted,
   * so missing-entry scans must keep using `remoteMap` alone.
   */
  private async localEntryMaps(
    rootDir: string,
    config: KbConnectorConfig
  ): Promise<{ remoteMap: Map<string, ExistingRemoteEntry>; legacyMap: Map<string, ExistingRemoteEntry> }> {
    const [remote, legacy] = await Promise.all([
      scanRemoteEntries(rootDir, config.id),
      scanLegacyRemoteEntries(rootDir, {
        connectorId: config.id,
        provider: config.provider,
        baseUrl: config.baseUrl
      })
    ])
    return {
      remoteMap: this.latestByExternalId(remote),
      legacyMap: this.latestByExternalId(legacy)
    }
  }

  // --------------------------------------------------------------------------
  // Draft builders
  // --------------------------------------------------------------------------

  private async buildConfluenceDraft(
    config: KbConnectorConfig,
    client: KbConfluenceClient,
    http: KbConnectorHttpClient,
    page: ConfluencePageData,
    signal?: AbortSignal
  ): Promise<RemoteEntryDraft> {
    const filenames = extractStorageImages(page.storage).slice(0, 20)
    const images: RemoteEntryDraft['images'] = []
    const fallbackUrls = new Map<string, string>()
    for (const filename of filenames) {
      const guessed = `${config.baseUrl.replace(/\/+$/, '')}/download/attachments/${encodeURIComponent(page.externalId)}/${encodeURIComponent(filename)}`
      try {
        const downloadPath = await client.resolveAttachmentDownload(page.externalId, filename)
        if (!downloadPath) throw new Error('no download path')
        const bytes = await http.getBinary(downloadPath, { signal })
        images.push({ filename, bytes })
        fallbackUrls.set(filename, new URL(downloadPath, config.baseUrl).toString())
      } catch {
        fallbackUrls.set(filename, guessed)
      }
    }
    const converted = confluenceStorageToMarkdown(page.storage, {
      baseUrl: config.baseUrl,
      imageUrlFor: (filename) => remoteImagePlaceholder(filename)
    })
    const crumbParts = [`空间：${page.spaceName || page.spaceKey || '-'}`, ...(page.ancestors.length ? page.ancestors : [])]
    const crumb = `> ${crumbParts.join(' / ')} · 版本 ${page.version ?? '-'}`
    const rawMarkdown = `${crumb}\n\n${converted.markdown || '（无正文）'}`

    const baseCategory = config.target.category?.trim() || `Confluence/${page.spaceKey || '未分类'}`
    const category =
      config.target.mirrorPageTree && page.ancestors.length > 0
        ? `${baseCategory}/${page.ancestors.join('/')}`
        : baseCategory

    return {
      connectorId: config.id,
      provider: 'confluence',
      externalId: page.externalId,
      externalKey: page.spaceKey || undefined,
      title: page.title || page.externalId,
      space: config.target.space,
      category,
      entryType: config.target.entryType,
      privacy: config.target.privacy,
      tags: [],
      summary: deterministicSummary(converted.markdown),
      useCase: `Confluence 空间 ${page.spaceKey || '-'}${page.spaceName ? `（${page.spaceName}）` : ''} · 版本 ${page.version ?? '-'}`,
      rawMarkdown,
      sourceSha256: sha256Hex(page.storage),
      remoteUrl: page.url,
      remoteVersion: page.version,
      remoteUpdatedAt: page.updatedAt,
      images,
      imageFallbackUrls: fallbackUrls
    }
  }

  private async buildJiraDraft(
    config: KbConnectorConfig,
    http: KbConnectorHttpClient,
    issue: JiraIssueData,
    comments: JiraCommentData[],
    signal?: AbortSignal
  ): Promise<RemoteEntryDraft> {
    const wikiCtx = {
      baseUrl: config.baseUrl,
      imageUrlFor: (filename: string) => remoteImagePlaceholder(filename)
    }
    const descriptionMd = jiraBodyToMarkdown(issue.description ?? '', wikiCtx)

    const images: RemoteEntryDraft['images'] = []
    const fallbackUrls = new Map<string, string>()
    for (const att of issue.attachments) {
      if (!att.filename) continue
      if (att.url) fallbackUrls.set(att.filename, att.url)
      if (!/\.(png|jpe?g|gif|webp|svg|bmp)$/i.test(att.filename) || !att.url) continue
      try {
        const bytes = await http.getBinary(att.url, { signal })
        images.push({ filename: att.filename, bytes })
      } catch {
        // fallback URL already recorded
      }
    }

    const metaLines = [
      `- 项目：${issue.projectKey ?? '-'} · 类型：${issue.issueType ?? '-'} · 状态：${issue.status ?? '-'} · 优先级：${issue.priority ?? '-'}`,
      `- 经办人：${issue.assignee ?? '未指派'} · 报告人：${issue.reporter ?? '-'}`,
      `- 创建：${issue.createdAt ?? '-'} · 更新：${issue.updatedAt ?? '-'}`,
      `- 远程链接：${issue.url}`
    ].join('\n')

    const parts: string[] = [metaLines, `## 描述\n${descriptionMd || '（无描述）'}`]
    if (config.sync.includeComments && comments.length > 0) {
      const commentBlocks = comments.map((comment) => {
        const bodyMd = jiraBodyToMarkdown(comment.body ?? '', wikiCtx)
        return `### ${comment.author ?? '未知'} · ${comment.createdAt ?? ''}\n${bodyMd}`
      })
      parts.push(`## 评论\n${commentBlocks.join('\n\n')}`)
    }
    if (issue.attachments.length > 0) {
      const lines = issue.attachments.map((att) =>
        att.url ? `- [${att.filename}](${att.url})` : `- ${att.filename}`
      )
      parts.push(`## 附件\n${lines.join('\n')}`)
    }

    const prefix = [issue.status, issue.issueType, issue.priority].filter(Boolean).join(' · ')
    const descFirstLine = deterministicSummary(descriptionMd, 120)
    const summary = [prefix, descFirstLine].filter(Boolean).join('：')

    const baseCategory = config.target.category?.trim() || `Jira/${issue.projectKey || '未分类'}`

    return {
      connectorId: config.id,
      provider: 'jira',
      externalId: issue.externalId,
      externalKey: issue.issueKey || undefined,
      title: `${issue.issueKey} ${issue.summary}`.trim() || issue.issueKey,
      space: config.target.space,
      category: baseCategory,
      entryType: config.target.entryType,
      privacy: config.target.privacy,
      tags: issue.labels.slice(0, 5),
      summary,
      useCase: `Jira 项目 ${issue.projectKey ?? '-'} · 状态 ${issue.status ?? '-'}`,
      rawMarkdown: parts.join('\n\n'),
      sourceSha256: sha256Hex(`${issue.updatedAt ?? ''}\0${JSON.stringify(issue.description ?? '')}\0${issue.summary}`),
      remoteUrl: issue.url,
      remoteVersion: issue.updatedAt,
      remoteUpdatedAt: issue.updatedAt,
      images,
      imageFallbackUrls: fallbackUrls
    }
  }

  private async fetchAllComments(client: KbJiraClient, issue: JiraIssueData, signal?: AbortSignal): Promise<JiraCommentData[]> {
    const all: JiraCommentData[] = []
    let startAt = 0
    for (;;) {
      if (signal?.aborted) throw Object.assign(new Error('同步已取消'), { name: 'AbortError' })
      const page = await client.listComments(issue.externalId || issue.issueKey, { startAt, maxResults: PAGE_SIZE })
      all.push(...page.comments)
      startAt += page.comments.length
      if (page.comments.length === 0 || startAt >= page.total) break
    }
    return all
  }

  // --------------------------------------------------------------------------
  // Provider sync flows
  // --------------------------------------------------------------------------

  private async syncConfluence(
    config: KbConnectorConfig,
    http: KbConnectorHttpClient,
    rootDir: string,
    state: KbConnectorSyncState,
    summary: KbConnectorSyncResultSummary,
    options: { full: boolean; signal?: AbortSignal; onlyExternalIds?: string[]; markMissingIds?: string[] }
  ): Promise<{ cursorMax?: string; reconciled: boolean }> {
    const client = new KbConfluenceClient(http, config.baseUrl)
    const { remoteMap, legacyMap } = await this.localEntryMaps(rootDir, config)

    this.emitProgress({
      connectorId: config.id,
      phase: 'listing',
      processed: 0,
      total: 0,
      created: 0,
      updated: 0,
      unchanged: 0,
      missing: 0,
      failed: 0
    })

    const candidates: Array<{ externalId: string; version?: string; updatedAt?: string }> = []
    const seenIds = new Set<string>()
    const spaceKeys = config.scope.spaceKeys ?? []
    if (spaceKeys.length > 0 && options.full) {
      for (const spaceKey of spaceKeys) {
        let start = 0
        for (;;) {
          const page = await client.listPagesBySpace(spaceKey, { start, limit: PAGE_SIZE })
          for (const item of page.results) {
            if (seenIds.has(item.externalId)) continue
            seenIds.add(item.externalId)
            candidates.push(item)
          }
          if (page.results.length < PAGE_SIZE || candidates.length >= config.sync.maxItems) break
          start += PAGE_SIZE
        }
        if (candidates.length >= config.sync.maxItems) break
      }
    } else if (spaceKeys.length > 0) {
      const since = state.cursor
        ? (() => {
            const t = Date.parse(state.cursor)
            return Number.isFinite(t) ? new Date(t - OVERLAP_MS) : undefined
          })()
        : undefined
      const cql = buildConfluenceCql({
        spaceKeys,
        labels: config.scope.labels,
        extra: config.scope.extraCql,
        updatedSince: since
      })
      let start = 0
      for (;;) {
        const page = await client.searchByCql(cql, { start, limit: PAGE_SIZE })
        for (const item of page.results) {
          if (seenIds.has(item.externalId)) continue
          seenIds.add(item.externalId)
          candidates.push(item)
        }
        if (page.results.length < PAGE_SIZE || candidates.length >= config.sync.maxItems) break
        start += PAGE_SIZE
      }
    }

    // Page-subtree scope: roots + descendants, enumerated in both full and
    // incremental mode (per-page versions still decide detail fetches below).
    const pageIds = config.scope.pageIds ?? []
    if (pageIds.length > 0 && candidates.length < config.sync.maxItems) {
      const subtree = await client.listSubtreeSummaries(pageIds, config.sync.maxItems)
      for (const item of subtree) {
        if (seenIds.has(item.externalId)) continue
        seenIds.add(item.externalId)
        candidates.push(item)
      }
    }
    if (candidates.length > config.sync.maxItems) candidates.splice(config.sync.maxItems)

    let cursorMax = state.cursor
    let processed = 0
    const onlySet = options.onlyExternalIds ? new Set(options.onlyExternalIds) : null
    const totalToProcess = onlySet ? candidates.filter((c) => onlySet.has(c.externalId)).length : candidates.length
    for (const candidate of candidates) {
      if (options.signal?.aborted) throw Object.assign(new Error('同步已取消'), { name: 'AbortError' })
      if (onlySet && !onlySet.has(candidate.externalId)) continue
      processed += 1
      const local = remoteMap.get(candidate.externalId) ?? legacyMap.get(candidate.externalId)
      const localRemote = local?.frontMatter.source.remote
      const alreadySynced =
        local &&
        !localRemote?.deletedAt &&
        localRemote?.version &&
        candidate.version &&
        localRemote.version === candidate.version
      if (alreadySynced) {
        summary.unchanged += 1
        cursorMax = maxIso(cursorMax, candidate.updatedAt)
        this.emitProgress({
          connectorId: config.id,
          phase: 'fetching',
          processed,
          total: totalToProcess,
          created: summary.created,
          updated: summary.updated,
          unchanged: summary.unchanged,
          missing: summary.missing,
          failed: summary.failed
        })
        continue
      }

      let page: ConfluencePageData
      try {
        page = await client.getPage(candidate.externalId)
      } catch (err) {
        if (err instanceof ConnectorNotFoundError && local) {
          await this.markDeleted(rootDir, local, localRemote).catch(() => {})
          summary.missing += 1
          continue
        }
        throw err
      }

      const draft = await this.buildConfluenceDraft(config, client, http, page, options.signal)
      const result = await importRemoteEntry(rootDir, draft, {
        ...this.importDeps(),
        ...(local ? { existing: local } : {})
      })
      this.tally(result, summary, candidate.externalId)
      if (result.action === 'created' || result.action === 'updated') {
        await this.notifyEntryUpdated(result.relativePath)
        await this.maybeReprocessAi(config, draft, result.relativePath)
      }
      cursorMax = maxIso(cursorMax, page.updatedAt)
      this.emitProgress({
        connectorId: config.id,
        phase: 'writing',
        processed,
        total: totalToProcess,
        created: summary.created,
        updated: summary.updated,
        unchanged: summary.unchanged,
        missing: summary.missing,
        failed: summary.failed
      })
    }

    if (options.markMissingIds) {
      for (const externalId of options.markMissingIds) {
        const local = remoteMap.get(externalId)
        const remote = local?.frontMatter.source.remote
        if (!local || !remote || remote.detachedAt || remote.deletedAt) continue
        await this.markDeleted(rootDir, local, remote).catch(() => {})
        summary.missing += 1
      }
    } else if (options.full) {
      for (const [externalId, local] of remoteMap) {
        const remote = local.frontMatter.source.remote
        if (!remote || remote.detachedAt || remote.deletedAt) continue
        if (!seenIds.has(externalId)) {
          await this.markDeleted(rootDir, local, remote).catch(() => {})
          summary.missing += 1
        }
      }
    }

    return { cursorMax, reconciled: options.full }
  }

  private async syncJira(
    config: KbConnectorConfig,
    http: KbConnectorHttpClient,
    rootDir: string,
    state: KbConnectorSyncState,
    summary: KbConnectorSyncResultSummary,
    options: { full: boolean; signal?: AbortSignal; onlyExternalIds?: string[]; markMissingIds?: string[] }
  ): Promise<{ cursorMax?: string; reconciled: boolean }> {
    const client = new KbJiraClient(http, config.baseUrl)
    const { remoteMap, legacyMap } = await this.localEntryMaps(rootDir, config)

    this.emitProgress({
      connectorId: config.id,
      phase: 'listing',
      processed: 0,
      total: 0,
      created: 0,
      updated: 0,
      unchanged: 0,
      missing: 0,
      failed: 0
    })

    const since = options.full
      ? undefined
      : state.cursor
        ? (() => {
            const t = Date.parse(state.cursor)
            return Number.isFinite(t) ? new Date(t - OVERLAP_MS) : undefined
          })()
        : undefined
    const jql = buildJiraJql({
      projectKeys: config.scope.projectKeys ?? [],
      labels: config.scope.labels,
      extra: config.scope.extraJql,
      updatedSince: since
    })

    const candidates: JiraIssueData[] = []
    const seenIds = new Set<string>()
    let startAt = 0
    for (;;) {
      const page = await client.search(jql, { startAt, maxResults: PAGE_SIZE })
      for (const issue of page.issues) {
        if (seenIds.has(issue.externalId)) continue
        seenIds.add(issue.externalId)
        candidates.push(issue)
      }
      startAt += page.issues.length
      if (page.issues.length === 0 || startAt >= page.total || candidates.length >= config.sync.maxItems) break
    }

    let cursorMax = state.cursor
    let processed = 0
    const onlySet = options.onlyExternalIds ? new Set(options.onlyExternalIds) : null
    const totalToProcess = onlySet ? candidates.filter((c) => onlySet.has(c.externalId)).length : candidates.length
    for (const issue of candidates) {
      if (options.signal?.aborted) throw Object.assign(new Error('同步已取消'), { name: 'AbortError' })
      if (onlySet && !onlySet.has(issue.externalId)) continue
      processed += 1
      const local = remoteMap.get(issue.externalId) ?? legacyMap.get(issue.issueKey)
      const localRemote = local?.frontMatter.source.remote
      const alreadySynced =
        local &&
        !localRemote?.deletedAt &&
        localRemote?.updatedAt &&
        issue.updatedAt &&
        localRemote.updatedAt === issue.updatedAt
      if (alreadySynced) {
        summary.unchanged += 1
        cursorMax = maxIso(cursorMax, issue.updatedAt)
        this.emitProgress({
          connectorId: config.id,
          phase: 'fetching',
          processed,
          total: totalToProcess,
          created: summary.created,
          updated: summary.updated,
          unchanged: summary.unchanged,
          missing: summary.missing,
          failed: summary.failed
        })
        continue
      }

      const comments = config.sync.includeComments
        ? await this.fetchAllComments(client, issue, options.signal)
        : []
      const draft = await this.buildJiraDraft(config, http, issue, comments, options.signal)
      const result = await importRemoteEntry(rootDir, draft, {
        ...this.importDeps(),
        ...(local ? { existing: local } : {})
      })
      this.tally(result, summary, issue.externalId)
      if (result.action === 'created' || result.action === 'updated') {
        await this.notifyEntryUpdated(result.relativePath)
        await this.maybeReprocessAi(config, draft, result.relativePath)
      }
      cursorMax = maxIso(cursorMax, issue.updatedAt)
      this.emitProgress({
        connectorId: config.id,
        phase: 'writing',
        processed,
        total: totalToProcess,
        created: summary.created,
        updated: summary.updated,
        unchanged: summary.unchanged,
        missing: summary.missing,
        failed: summary.failed
      })
    }

    if (options.markMissingIds) {
      for (const externalId of options.markMissingIds) {
        const local = remoteMap.get(externalId)
        const remote = local?.frontMatter.source.remote
        if (!local || !remote || remote.detachedAt || remote.deletedAt) continue
        await this.markDeleted(rootDir, local, remote).catch(() => {})
        summary.missing += 1
      }
    } else if (options.full) {
      for (const [externalId, local] of remoteMap) {
        const remote = local.frontMatter.source.remote
        if (!remote || remote.detachedAt || remote.deletedAt) continue
        if (!seenIds.has(externalId)) {
          await this.markDeleted(rootDir, local, remote).catch(() => {})
          summary.missing += 1
        }
      }
    }

    return { cursorMax, reconciled: options.full }
  }

  // --------------------------------------------------------------------------
  // Public operations
  // --------------------------------------------------------------------------

  public async syncConnector(
    connectorId: string,
    options?: {
      full?: boolean
      signal?: AbortSignal
      /** When set, only these external ids are processed (plan-confirmed execution). */
      onlyExternalIds?: string[]
      /** When set, these local entries are marked deleted instead of auto full-missing detection. */
      markMissingExternalIds?: string[]
    }
  ): Promise<KbConnectorSyncResultSummary> {
    if (this.inFlight.has(connectorId)) throw new Error('该连接器正在同步中，请稍后再试')
    const config = this.deps.store.getConfig(connectorId)
    if (!config) throw new Error('连接器不存在')
    const rootDir = this.requireRootDir()
    await this.ensureStatesLoaded(rootDir)
    const stateBefore = this.getStateOrDefault(config)

    if (!this.deps.store.getSecret(connectorId)) {
      const summary = this.emptySummary()
      summary.finishedAt = this.deps.isoNow()
      summary.failed = 1
      summary.errors.push({ message: '连接器未配置凭据，请重新填写 PAT 或密码' })
      this.setState(connectorId, { status: 'auth-failed', lastResult: summary })
      await this.saveStates(rootDir).catch(() => {})
      return summary
    }

    const controller = new AbortController()
    const callerSignal = options?.signal
    const onCallerAbort = () => controller.abort()
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true })
    this.inFlight.set(connectorId, controller)

    const summary = this.emptySummary()
    const full = options?.full ?? !stateBefore.cursor
    this.setState(connectorId, { status: 'syncing' })

    try {
      const http = this.httpFor(config)
      const outcome =
        config.provider === 'confluence'
          ? await this.syncConfluence(config, http, rootDir, stateBefore, summary, {
              full,
              signal: controller.signal,
              onlyExternalIds: options?.onlyExternalIds,
              markMissingIds: options?.markMissingExternalIds
            })
          : await this.syncJira(config, http, rootDir, stateBefore, summary, {
              full,
              signal: controller.signal,
              onlyExternalIds: options?.onlyExternalIds,
              markMissingIds: options?.markMissingExternalIds
            })
      summary.finishedAt = this.deps.isoNow()
      // Filtered (plan-confirmed) runs must not advance the incremental cursor:
      // unselected pages keep their chance to be picked up by the next scheduled sync.
      const advanceCursor = !options?.onlyExternalIds || options.onlyExternalIds.length === 0
      this.setState(connectorId, {
        status: 'ok',
        cursor: advanceCursor ? (outcome.cursorMax ?? stateBefore.cursor) : stateBefore.cursor,
        ...(outcome.reconciled ? { lastFullReconcileAt: summary.finishedAt } : {}),
        lastResult: summary
      })
      this.emitProgress({
        connectorId,
        phase: 'done',
        processed: summary.created + summary.updated + summary.unchanged + summary.failed,
        total: summary.created + summary.updated + summary.unchanged + summary.missing + summary.failed,
        created: summary.created,
        updated: summary.updated,
        unchanged: summary.unchanged,
        missing: summary.missing,
        failed: summary.failed
      })
      return summary
    } catch (err) {
      summary.finishedAt = this.deps.isoNow()
      const aborted = isAbortError(err) || controller.signal.aborted
      let status: KbConnectorSyncState['status']
      if (aborted) status = stateBefore.status === 'syncing' ? 'ok' : stateBefore.status
      else if (err instanceof ConnectorAuthError) status = 'auth-failed'
      else if (err instanceof ConnectorHttpError && err.status === undefined) status = 'unreachable'
      else status = 'error'
      if (!aborted) {
        summary.failed = Math.max(summary.failed, 1)
        summary.errors.push({ message: err instanceof Error ? err.message : String(err) })
      }
      this.setState(connectorId, { status, lastResult: summary })
      this.emitProgress({
        connectorId,
        phase: 'error',
        processed: summary.created + summary.updated + summary.unchanged,
        total: 0,
        created: summary.created,
        updated: summary.updated,
        unchanged: summary.unchanged,
        missing: summary.missing,
        failed: summary.failed,
        message: aborted ? '同步已取消' : err instanceof Error ? err.message : String(err)
      })
      return summary
    } finally {
      this.inFlight.delete(connectorId)
      callerSignal?.removeEventListener('abort', onCallerAbort)
      await this.saveStates(rootDir).catch(() => {})
    }
  }

  public async reconcile(connectorId: string): Promise<KbConnectorSyncResultSummary> {
    if (this.inFlight.has(connectorId)) throw new Error('该连接器正在同步中，请稍后再试')
    const config = this.deps.store.getConfig(connectorId)
    if (!config) throw new Error('连接器不存在')
    const rootDir = this.requireRootDir()
    await this.ensureStatesLoaded(rootDir)

    const controller = new AbortController()
    this.inFlight.set(connectorId, controller)
    const summary = this.emptySummary()
    try {
      const http = this.httpFor(config)
      const seen = new Set<string>()
      this.emitProgress({
        connectorId,
        phase: 'reconciling',
        processed: 0,
        total: 0,
        created: 0,
        updated: 0,
        unchanged: 0,
        missing: 0,
        failed: 0
      })
      if (config.provider === 'confluence') {
        const client = new KbConfluenceClient(http, config.baseUrl)
        for (const spaceKey of config.scope.spaceKeys ?? []) {
          let start = 0
          for (;;) {
            const page = await client.listPagesBySpace(spaceKey, { start, limit: PAGE_SIZE })
            for (const item of page.results) seen.add(item.externalId)
            if (page.results.length < PAGE_SIZE || seen.size >= config.sync.maxItems) break
            start += PAGE_SIZE
          }
        }
        if ((config.scope.pageIds ?? []).length > 0 && seen.size < config.sync.maxItems) {
          const subtree = await client.listSubtreeSummaries(config.scope.pageIds ?? [], config.sync.maxItems)
          for (const item of subtree) seen.add(item.externalId)
        }
      } else {
        const client = new KbJiraClient(http, config.baseUrl)
        const jql = buildJiraJql({ projectKeys: config.scope.projectKeys ?? [], labels: config.scope.labels, extra: config.scope.extraJql })
        let startAt = 0
        for (;;) {
          const page = await client.search(jql, { startAt, maxResults: PAGE_SIZE })
          for (const issue of page.issues) seen.add(issue.externalId)
          startAt += page.issues.length
          if (page.issues.length === 0 || startAt >= page.total || seen.size >= config.sync.maxItems) break
        }
      }

      const locals = this.latestByExternalId(await scanRemoteEntries(rootDir, connectorId))
      for (const [externalId, local] of locals) {
        const remote = local.frontMatter.source.remote
        if (!remote || remote.detachedAt || remote.deletedAt) continue
        if (!seen.has(externalId)) {
          await this.markDeleted(rootDir, local).catch(() => {})
          summary.missing += 1
        }
      }
      summary.finishedAt = this.deps.isoNow()
      this.setState(connectorId, { status: 'ok', lastFullReconcileAt: summary.finishedAt, lastResult: summary })
      return summary
    } catch (err) {
      summary.finishedAt = this.deps.isoNow()
      summary.failed = Math.max(summary.failed, 1)
      summary.errors.push({ message: err instanceof Error ? err.message : String(err) })
      const status = err instanceof ConnectorAuthError ? 'auth-failed' : 'error'
      this.setState(connectorId, { status, lastResult: summary })
      return summary
    } finally {
      this.inFlight.delete(connectorId)
      await this.saveStates(rootDir).catch(() => {})
    }
  }

  /** Sync a single remote-backed entry by its KB relative path. */
  public async syncEntry(relativePath: string): Promise<KbSourceSyncResult> {
    const rootDir = this.requireRootDir()
    const normalized = String(relativePath ?? '').replace(/\\/g, '/').trim()
    const entries = await scanRemoteEntries(rootDir)
    const entry = entries.find((e) => e.relativePath === normalized)
    const remote = entry?.frontMatter.source.remote
    if (!entry || !remote) {
      return { relativePath: normalized, updated: false, state: 'missing', error: '该条目未关联远程来源' }
    }
    const config = this.deps.store.getConfig(remote.connectorId)
    if (!config) {
      return { relativePath: normalized, updated: false, state: 'missing', error: '连接器不存在或已被删除' }
    }

    const http = this.httpFor(config)
    let draft: RemoteEntryDraft
    try {
      if (config.provider === 'confluence') {
        const client = new KbConfluenceClient(http, config.baseUrl)
        const page = await client.getPage(remote.externalId)
        draft = await this.buildConfluenceDraft(config, client, http, page)
      } else {
        const client = new KbJiraClient(http, config.baseUrl)
        const issue = await client.getIssue(remote.externalId)
        const comments = config.sync.includeComments ? await this.fetchAllComments(client, issue) : []
        draft = await this.buildJiraDraft(config, http, issue, comments)
      }
    } catch (err) {
      if (err instanceof ConnectorNotFoundError) {
        await this.markDeleted(rootDir, entry).catch(() => {})
        return { relativePath: normalized, updated: false, state: 'missing', error: '远程文档不存在或已被删除（404）' }
      }
      return {
        relativePath: normalized,
        updated: false,
        state: 'missing',
        error: err instanceof Error ? err.message : String(err)
      }
    }

    const result = await importRemoteEntry(rootDir, draft, this.importDeps())
    if (result.action === 'conflict') {
      return {
        relativePath: normalized,
        updated: false,
        state: 'modified',
        error: '原文节已被手动修改，已跳过同步；如需覆盖请在收录记录中确认'
      }
    }
    if (result.action === 'created' || result.action === 'updated') {
      await this.notifyEntryUpdated(result.relativePath)
      await this.maybeReprocessAi(config, draft, result.relativePath)
      return { relativePath: normalized, updated: true, state: 'synced' }
    }
    return { relativePath: normalized, updated: false, state: 'synced' }
  }

  /** Fetch a single remote document draft (used by single-page import). */
  public async buildDraftForExternalId(config: KbConnectorConfig, externalId: string): Promise<RemoteEntryDraft> {
    const http = this.httpFor(config)
    if (config.provider === 'confluence') {
      const client = new KbConfluenceClient(http, config.baseUrl)
      const page = await client.getPage(externalId)
      return this.buildConfluenceDraft(config, client, http, page)
    }
    const client = new KbJiraClient(http, config.baseUrl)
    const issue = await client.getIssue(externalId)
    const comments = config.sync.includeComments ? await this.fetchAllComments(client, issue) : []
    return this.buildJiraDraft(config, http, issue, comments)
  }

  /** Drop persisted sync state for a deleted connector (best-effort). */
  public async forgetConnector(connectorId: string): Promise<void> {
    this.states.delete(connectorId)
    const rootDir = this.deps.rootDirProvider()
    if (rootDir && this.loadedRootDir === rootDir) {
      await this.saveStates(rootDir).catch(() => {})
    }
  }

  /**
   * Build a dry-run sync plan: enumerate the full scope, compare remote
   * version/updated markers against local entries, and classify each item
   * without fetching any document bodies.
   */
  public async buildSyncPlan(connectorId: string): Promise<KbConnectorPlanResult> {
    const config = this.deps.store.getConfig(connectorId)
    if (!config) throw new Error('连接器不存在')
    const rootDir = this.requireRootDir()
    await this.ensureStatesLoaded(rootDir)
    if (!this.deps.store.getSecret(connectorId)) {
      throw new Error('连接器未配置凭据，请先填写 PAT 或密码')
    }
    const http = this.httpFor(config)
    const { remoteMap, legacyMap } = await this.localEntryMaps(rootDir, config)
    const items: KbConnectorPlanItem[] = []
    const seen = new Set<string>()
    let truncated = false
    const maxItems = config.sync.maxItems

    if (config.provider === 'confluence') {
      const client = new KbConfluenceClient(http, config.baseUrl)
      const candidates: Array<{ externalId: string; title: string; version?: string; updatedAt?: string }> = []
      for (const spaceKey of config.scope.spaceKeys ?? []) {
        let start = 0
        for (;;) {
          const page = await client.listPagesBySpace(spaceKey, { start, limit: PAGE_SIZE })
          for (const item of page.results) {
            if (seen.has(item.externalId)) continue
            seen.add(item.externalId)
            candidates.push(item)
          }
          if (page.results.length < PAGE_SIZE) break
          if (candidates.length >= maxItems) {
            truncated = true
            break
          }
          start += PAGE_SIZE
        }
        if (truncated) break
      }
      if (!truncated && (config.scope.pageIds ?? []).length > 0) {
        const subtree = await client.listSubtreeSummaries(config.scope.pageIds ?? [], maxItems)
        for (const item of subtree) {
          if (seen.has(item.externalId)) continue
          seen.add(item.externalId)
          candidates.push(item)
        }
        if (candidates.length >= maxItems) truncated = subtree.length >= maxItems
      }
      for (const candidate of candidates.slice(0, maxItems)) {
        const local = remoteMap.get(candidate.externalId) ?? legacyMap.get(candidate.externalId)
        const remote = local?.frontMatter.source.remote
        const action: KbConnectorPlanItem['action'] = !local
          ? 'create'
          : remote?.deletedAt
            ? 'update'
            : remote?.version && candidate.version && remote.version === candidate.version
              ? 'unchanged'
              : 'update'
        items.push({
          externalId: candidate.externalId,
          title: candidate.title || candidate.externalId,
          action,
          version: candidate.version,
          updatedAt: candidate.updatedAt,
          existingPath: local?.relativePath
        })
      }
    } else {
      const client = new KbJiraClient(http, config.baseUrl)
      const jql = buildJiraJql({
        projectKeys: config.scope.projectKeys ?? [],
        labels: config.scope.labels,
        extra: config.scope.extraJql
      })
      let startAt = 0
      const candidates: JiraIssueData[] = []
      for (;;) {
        const page = await client.search(jql, { startAt, maxResults: PAGE_SIZE })
        for (const issue of page.issues) {
          if (seen.has(issue.externalId)) continue
          seen.add(issue.externalId)
          candidates.push(issue)
        }
        startAt += page.issues.length
        if (page.issues.length === 0 || startAt >= page.total) break
        if (candidates.length >= maxItems) {
          truncated = true
          break
        }
      }
      for (const issue of candidates.slice(0, maxItems)) {
        const local = remoteMap.get(issue.externalId) ?? legacyMap.get(issue.issueKey)
        const remote = local?.frontMatter.source.remote
        const action: KbConnectorPlanItem['action'] = !local
          ? 'create'
          : remote?.deletedAt
            ? 'update'
            : remote?.updatedAt && issue.updatedAt && remote.updatedAt === issue.updatedAt
              ? 'unchanged'
              : 'update'
        items.push({
          externalId: issue.externalId,
          title: `${issue.issueKey} ${issue.summary}`.trim() || issue.issueKey,
          action,
          updatedAt: issue.updatedAt,
          existingPath: local?.relativePath
        })
      }
    }

    for (const [externalId, local] of remoteMap) {
      const remote = local.frontMatter.source.remote
      if (!remote || remote.detachedAt || remote.deletedAt) continue
      if (!seen.has(externalId)) {
        items.push({
          externalId,
          title: local.frontMatter.title || externalId,
          action: 'missing',
          existingPath: local.relativePath
        })
      }
    }

    const ACTION_ORDER: Record<KbConnectorPlanItem['action'], number> = {
      create: 0,
      update: 1,
      unchanged: 2,
      missing: 3
    }
    items.sort(
      (a, b) => ACTION_ORDER[a.action] - ACTION_ORDER[b.action] || a.title.localeCompare(b.title)
    )
    return { items, truncated, generatedAt: this.deps.isoNow() }
  }

  public cancel(connectorId: string): boolean {
    const controller = this.inFlight.get(connectorId)
    if (!controller) return false
    controller.abort()
    return true
  }

  public async tick(): Promise<string[]> {
    const rootDir = this.deps.rootDirProvider()
    if (!rootDir) return []
    await this.ensureStatesLoaded(rootDir).catch(() => {})
    const nowMs = this.deps.now()
    const due: string[] = []
    for (const config of this.deps.store.list()) {
      if (!config.sync.enabled || this.inFlight.has(config.id)) continue
      const state = this.getStateOrDefault(config)
      const lastStarted = state.lastResult ? Date.parse(state.lastResult.startedAt) : NaN
      if (!Number.isFinite(lastStarted) || nowMs - lastStarted >= config.sync.intervalMinutes * 60_000) {
        due.push(config.id)
      }
    }
    for (const id of due) {
      await this.syncConnector(id).catch(() => {})
      // Periodic reconcile when the last one is older than 24h.
      const config = this.deps.store.getConfig(id)
      if (config) {
        const state = this.states.get(id)
        const lastReconcile = state?.lastFullReconcileAt ? Date.parse(state.lastFullReconcileAt) : NaN
        if (!Number.isFinite(lastReconcile) || nowMs - lastReconcile >= 24 * 3600_000) {
          await this.reconcile(id).catch(() => {})
        }
      }
    }
    return due
  }

  public start(): void {
    if (this.timer) return
    void this.tick().catch(() => {})
    this.timer = setInterval(() => {
      void this.tick().catch(() => {})
    }, 60_000)
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }
}
