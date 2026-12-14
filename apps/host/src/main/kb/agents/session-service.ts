import { randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, posix, win32 } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  KbAgentClaim, KbAgentIgnore, KbAgentMode, KbAgentParseRef, KbAgentProgressDetail, KbAgentRef, KbAgentReview, KbAgentTask
} from '@doujiao/plugin-sdk'
import type { AgentEvent, AgentSourceRow } from './adapter-types.ts'
import {
  affectedClaim, decisionsConflict, evidenceSize, extractClaims, isReplacement, MAX_TOTAL_PROMPT_CHARS,
  mergeClaims, recheckClaims, summarizeClaims
} from './core-claims.ts'
import { cleanMetadata, digest, prepareMaterial, sessionKey } from './core-material.ts'
import { missingReply, SourceError } from './adapters/common.ts'
import { isConversationUuid, unnamedTitle } from './adapters/antigravity.ts'
import { linkedDesigns } from './linked-designs.ts'
import { isScriptMaterial } from './script-filter.ts'
import type { AgentMaterial } from './core-material.ts'

type Privacy = 'private' | 'normal'
type Ingestion = NonNullable<KbAgentParseRef['ingestion']>
type Outcome = NonNullable<KbAgentTask['outcome']>
type PublicationClaim = KbAgentClaim & { restorePublication?: boolean }
type Metadata = Omit<KbAgentTask, 'key' | 'revision' | 'state' | 'reason' | 'publishedCount'>

interface Dependencies {
  read: (row: AgentSourceRow) => Promise<AgentEvent[]>
  summarize?: (prompt: string) => Promise<string>
  publish: (task: KbAgentTask, claim: PublicationClaim, privacy: Privacy, previousPaths: string[]) => Promise<string>
  suspend?: (paths: string[]) => Promise<void>
}

interface SessionRow {
  key: string
  revision: number
  active: number
  unavailable: string | null
  metadata: string
  processed_hash: string | null
  processed_mode: KbAgentMode | null
  processed_revision: number | null
  event_range: string | null
  failed_revision: number | null
  failure: string | null
  ignored_revision: number | null
  ignored_always: number
  done?: number
  ingestion?: Ingestion | null
  auto_count?: number
  outcome?: Outcome | null
}

interface VersionRow {
  mode: KbAgentMode
  review: string
  fingerprints: string
  restricted: number
  done: number
  ingestion: Ingestion | null
  auto_complete: number
}

interface PublishedRow {
  id: string
  path: string
  payload: string
  current: number
  suspended: number
  auto_revision: number | null
  auto_hash: string | null
  withdrawn: number
}

interface PublishedDecision {
  text: string
  at: string | null
}

const SCHEMA = [
  'PRAGMA foreign_keys = ON',
  'PRAGMA busy_timeout = 5000',
  'CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS antigravity_identity (native_hash TEXT PRIMARY KEY, instance TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS antigravity_duplicates (key TEXT PRIMARY KEY)',
  'CREATE TABLE IF NOT EXISTS sessions (' +
    'key TEXT PRIMARY KEY, revision INTEGER NOT NULL, hint TEXT NOT NULL, active INTEGER NOT NULL, ' +
    'unavailable TEXT, metadata TEXT NOT NULL, processed_hash TEXT, processed_mode TEXT, processed_revision INTEGER, event_range TEXT, ' +
    'failed_revision INTEGER, failure TEXT, ignored_revision INTEGER, ignored_always INTEGER NOT NULL DEFAULT 0)',
  'CREATE TABLE IF NOT EXISTS versions (' +
    'session_key TEXT NOT NULL REFERENCES sessions(key), hash TEXT NOT NULL, mode TEXT NOT NULL, review TEXT NOT NULL, ' +
    'fingerprints TEXT NOT NULL, restricted INTEGER NOT NULL, done INTEGER NOT NULL DEFAULT 0, ' +
    'PRIMARY KEY (session_key, hash, mode))',
  'CREATE TABLE IF NOT EXISTS publications (' +
    'session_key TEXT NOT NULL REFERENCES sessions(key), id TEXT NOT NULL, path TEXT NOT NULL, ' +
    'payload TEXT NOT NULL, project_key TEXT, current INTEGER NOT NULL DEFAULT 1, suspended INTEGER NOT NULL DEFAULT 0, ' +
    'PRIMARY KEY (session_key, id))'
].join(';\n')
const SUSPENSION_WARNING = '部分旧知识仍处于暂停状态，请复核历史记录及其证据。'

function claimText(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[\s。！？.!?]+$/gu, '').replace(/\s+/gu, '')
}

function implementationRank(claim: KbAgentClaim): number {
  if (claim.kind !== 'proposal') return 0
  if (claim.implementation === 'implemented') return 2
  return claim.implementation === 'planned' ? 1 : 0
}

function equalKnowledge(left: KbAgentClaim, right: KbAgentClaim): boolean {
  return left.kind === right.kind && claimText(left.text) === claimText(right.text)
}

function isoDate(value: string | undefined): string | undefined {
  return value && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : undefined
}

function storedMetadata(row: AgentSourceRow, parent?: AgentSourceRow): Metadata {
  return {
    kind: row.kind, title: cleanMetadata(row.title) ?? '未命名会话',
    project: cleanMetadata(row.project), parentId: row.parentId ? sessionKey(parent ?? row, row.parentId) : undefined,
    startedAt: isoDate(row.startedAt), updatedAt: isoDate(row.updatedAt), archived: row.archived || undefined
  }
}

function validRelativePath(value: string): boolean {
  return typeof value === 'string' && !!value && !/^(?:[\\/]|[A-Za-z]:)/.test(value) &&
    !value.split(/[/\\]/).some((part) => part === '..')
}

function preview(version: VersionRow): Pick<KbAgentReview, 'claims' | 'warnings'> {
  return JSON.parse(version.review)
}

export class AgentSessionService {
  private readonly db: DatabaseSync
  private readonly salt: string
  private readonly deps: Dependencies
  private sources = new Map<string, AgentSourceRow>()
  private readonly running = new Set<string>()
  private publicationQueue = Promise.resolve()

  constructor(dbPath: string, deps: Dependencies) {
    this.deps = deps
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true })
    this.db = new DatabaseSync(dbPath)
    this.db.exec(SCHEMA)
    if (!this.db.prepare('PRAGMA table_info(sessions)').all().some((column) => column.name === 'event_range')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN event_range TEXT')
    }
    if (!this.db.prepare('PRAGMA table_info(publications)').all().some((column) => column.name === 'project_key')) {
      this.db.exec('ALTER TABLE publications ADD COLUMN project_key TEXT')
    }
    for (const [table, columns] of [
      ['versions', { ingestion: 'TEXT', auto_complete: 'INTEGER NOT NULL DEFAULT 0', outcome: 'TEXT' }],
      ['publications', { auto_revision: 'INTEGER', auto_hash: 'TEXT', withdrawn: 'INTEGER NOT NULL DEFAULT 0' }]
    ] as const) {
      const known = new Set(this.db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name))
      for (const [name, definition] of Object.entries(columns)) {
        if (!known.has(name)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`)
      }
      if (table === 'versions' && !known.has('outcome')) {
        this.db.exec(
          "UPDATE versions SET outcome = CASE WHEN ingestion = 'summary' OR EXISTS (" +
          "SELECT 1 FROM json_each(versions.review, '$.claims') c WHERE " +
          "json_extract(c.value, '$.kind') <> 'unverified' AND json_extract(c.value, '$.blockedReason') IS NULL" +
          ") THEN 'summary' ELSE 'empty' END WHERE done = 1"
        )
      }
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS publications_project ON publications(project_key) WHERE current = 1 AND suspended = 0')
    this.db.prepare("INSERT OR IGNORE INTO settings(key, value) VALUES ('fingerprint-salt', ?)")
      .run(randomBytes(32).toString('hex'))
    this.salt = String(this.db.prepare("SELECT value FROM settings WHERE key = 'fingerprint-salt'").get()?.value)
  }

  // A mirror may be index-only. Keep the existing ledger identity independent of
  // which client has the best transcript, including after a client disappears.
  private mergeAntigravity(rows: AgentSourceRow[]): Map<string, AgentSourceRow> {
    const groups = new Map<string, AgentSourceRow[]>()
    for (const row of rows) {
      if (row.kind !== 'antigravity') continue
      const group = groups.get(row.id) ?? []
      group.push(row)
      groups.set(row.id, group)
    }
    const merged = new Map<string, AgentSourceRow>()
    if (!groups.size) return merged
    const saved = this.db.prepare('SELECT instance FROM antigravity_identity WHERE native_hash = ?')
    const remember = this.db.prepare('INSERT OR IGNORE INTO antigravity_identity VALUES (?, ?)')
    const hide = this.db.prepare('INSERT OR IGNORE INTO antigravity_duplicates SELECT key FROM sessions WHERE key = ?')
    const prior = this.db.prepare(
      'SELECT CASE WHEN EXISTS (SELECT 1 FROM publications WHERE session_key = s.key) THEN 5 ' +
      'WHEN ignored_always THEN 4 WHEN processed_hash IS NOT NULL THEN 3 ' +
      'WHEN ignored_revision = revision THEN 2 ELSE 1 END AS priority FROM sessions s WHERE key = ?'
    )
    for (const [id, group] of groups) {
      group.sort((a, b) => Number(!!a.unavailable) - Number(!!b.unavailable)
        || (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '')
        || Number(!!b.locator.full) - Number(!!a.locator.full)
        || a.instance.localeCompare(b.instance))
      const best = group[0]
      const hash = digest([this.salt, id])
      let instance = saved.get(hash)?.instance as string | undefined
      if (!instance) {
        let highest = -1
        for (const candidate of group) {
          const priority = Number(prior.get(sessionKey(candidate))?.priority ?? 0)
          if (priority > highest) { highest = priority; instance = candidate.instance }
        }
        remember.run(hash, instance!)
      }
      for (const candidate of group) if (candidate.instance !== instance) hide.run(sessionKey(candidate))
      const workspace = group.find(r => r.locator.projectPath) ?? best
      // A mirror with no transcript can still have the authoritative title.
      const named = group.find(r => (r.titleSource ?? 'title') === 'title' && r.title && r.title !== id && !isConversationUuid(r.title))
        ?? group.find(r => r.titleSource === 'preview')
        ?? group.find(r => r.titleSource === 'prompt')
        ?? best
      merged.set(id, {
        ...best, instance: instance!,
        title: named.title, titleSource: named.titleSource,
        startedAt: group.find(r => r.startedAt)?.startedAt,
        parentId: group.find(r => r.parentId)?.parentId,
        project: workspace.project ?? group.find(r => r.project)?.project,
        projectPaths: workspace.projectPaths,
        locator: { ...best.locator, ...(workspace.locator.projectPath ? { projectPath: workspace.locator.projectPath } : {}) }
      })
    }
    return merged
  }

  discover(rows: AgentSourceRow[]): void {
    const discovered = new Map<string, AgentSourceRow>()
    for (const row of rows) {
      if (row.kind === 'antigravity') continue
      const key = sessionKey(row)
      if (!discovered.has(key) || (!!discovered.get(key)?.unavailable && !row.unavailable)) {
        discovered.set(key, row)
      }
    }
    this.transaction(() => {
      const merged = this.mergeAntigravity(rows)
      for (const row of merged.values()) discovered.set(sessionKey(row), row)
      const missing = this.db.prepare('UPDATE sessions SET active = 0 WHERE key = ?')
      for (const { key } of this.db.prepare('SELECT key FROM sessions WHERE active = 1').all()) {
        if (!discovered.has(String(key))) missing.run(key)
      }
      const update = this.db.prepare(
        'INSERT INTO sessions(key, revision, hint, active, unavailable, metadata) VALUES (?, 1, ?, 1, ?, ?) ' +
        'ON CONFLICT(key) DO UPDATE SET active = 1, revision = ' +
        'sessions.revision + CASE WHEN sessions.hint <> excluded.hint THEN 1 ELSE 0 END, ' +
        'hint = excluded.hint, unavailable = excluded.unavailable, metadata = excluded.metadata ' +
        'WHERE sessions.active = 0 OR sessions.hint <> excluded.hint OR ' +
        'sessions.unavailable IS NOT excluded.unavailable OR sessions.metadata <> excluded.metadata'
      )
      for (const [key, row] of discovered) {
        const hint = digest([row.hint, !!row.unavailable])
        const parent = row.kind === 'antigravity' && row.parentId ? merged.get(row.parentId) : undefined
        update.run(key, hint, cleanMetadata(row.unavailable) ?? null, JSON.stringify(storedMetadata(row, parent)))
      }
    })
    this.sources = discovered
  }

  list(): KbAgentTask[] {
    // Listing thousands of tasks should never load the stored evidence or event fingerprints.
    const rows = this.db.prepare(
      'SELECT s.*, v.done, v.ingestion, v.outcome, (SELECT COUNT(*) FROM publications p WHERE p.session_key = s.key ' +
      'AND p.auto_revision = s.revision AND p.auto_hash = s.processed_hash AND p.current = 1 AND p.suspended = 0) AS auto_count ' +
      'FROM sessions s LEFT JOIN versions v ON ' +
      'v.session_key = s.key AND v.hash = s.processed_hash AND v.mode = s.processed_mode ' +
      'WHERE s.key NOT IN (SELECT key FROM antigravity_duplicates)'
    ).all() as unknown as SessionRow[]
    const counts = this.db.prepare(
      'SELECT session_key, COUNT(*) AS count FROM publications WHERE current = 1 AND suspended = 0 GROUP BY session_key'
    ).all()
    const published = new Map(counts.map((item) => [String(item.session_key), Number(item.count)]))
    const suspended = this.db.prepare(
      'SELECT DISTINCT session_key FROM publications WHERE current = 1 AND suspended = 1'
    ).all()
    const suspendedKeys = new Set(suspended.map((row) => row.session_key))
    return rows.map((row) => this.task(row, published.get(row.key), suspendedKeys.has(row.key))).sort((left, right) =>
      (right.updatedAt ?? right.startedAt ?? '').localeCompare(left.updatedAt ?? left.startedAt ?? '') ||
      left.title.localeCompare(right.title) || left.key.localeCompare(right.key)
    )
  }

  async parse(
    ref: KbAgentParseRef, mode: KbAgentMode, progress?: (detail: KbAgentProgressDetail) => void,
    cancelled: () => boolean = () => false
  ): Promise<void> {
    await this.exclusive(ref, async () => {
      const current = this.requireCurrent(ref)
      if (mode !== 'ai' && mode !== 'local') throw new Error('无效的会话解析方式。')
      const ingestion = mode === 'ai' ? ref.ingestion ?? 'manual' : 'manual'
      const checkCancelled = () => {
        if (cancelled()) throw new Error('已停止解析。')
      }
      let saved = false
      try {
        progress?.({ stage: 'prepare' })
        checkCancelled()
        const includeDocs = mode === 'ai' && ref.includeDesignDocs === true
        const material = await this.readMaterial(ref, includeDocs)
        progress?.({ stage: 'filter' })
        checkCancelled()
        const existing = this.publications(ref.key)
        if (current.processed_hash && current.processed_revision === ref.revision && current.processed_hash !== material.hash) {
          await this.invalidate(ref, material, existing)
        }
        await this.suspendAffected(ref, material, existing)
        this.requireCurrent(ref)
        if (mode === 'ai' && material.restricted) throw new Error('检测到私密或敏感内容，请使用本地解析。')
        const refresh = ref.reanalyze || includeDocs
        const sameMode = this.version(ref.key, material.hash, mode)
        const compatible = sameMode && (mode === 'local' || sameMode.ingestion) &&
          (sameMode.ingestion ?? 'manual') === ingestion &&
          (ingestion !== 'auto' || sameMode.auto_complete)
        const cached = refresh ? undefined : (ingestion === 'manual' && !ref.ingestion
          ? this.completedVersion(ref.key, material.hash) : undefined) ?? (compatible ? sameMode : undefined)
        if (cached) {
          this.setProcessed(ref, material, cached.mode)
          return
        }
        const previous = current.processed_hash && current.processed_mode
          ? this.version(ref.key, current.processed_hash, current.processed_mode) : undefined
        const fingerprints = previous ? JSON.parse(previous.fingerprints) as string[] : []
        const append = !refresh && !!previous && fingerprints.length < material.fingerprints.length &&
          fingerprints.every((fingerprint, index) => fingerprint === material.fingerprints[index])
        const old = new Set(append ? fingerprints : [])
        const fresh = material.evidence.filter((event) => !old.has(event.fingerprint))
        const publishedClaims = existing.filter((item) => item.current).map((item) => JSON.parse(item.payload) as KbAgentClaim)
        const pending = append && previous && !previous.done
          ? preview(previous).claims.filter((claim) => !existing.some((item) => item.id === claim.id && !item.withdrawn))
          : []
        const warnings: string[] = []
        if (includeDocs) {
          warnings.push(...(material.documentWarnings ?? []))
          if (material.documentHash) warnings.push('已使用会话引用的设计文档。文档时间为文件修改时间，方案的实施状态仍需核实。')
          else warnings.push('本次未使用设计文档，仅依据会话内容提炼。')
        }
        if (material.redacted) warnings.push('已移除检测到的敏感字段。')
        if (material.restricted) warnings.push('此会话仅允许本地解析，核准的候选只能发布为私密知识。')
        if (previous && !append && current.processed_hash !== material.hash) {
          warnings.push('已重新核对来源内容，旧证据可能已经失效。')
        }
        let claims: KbAgentClaim[]
        if (mode === 'ai') {
          if (!this.deps.summarize) throw new Error('没有可用的会话摘要模型。')
          const summarize = this.deps.summarize
          const result = await summarizeClaims(fresh, material.evidence, [...pending, ...publishedClaims], async (prompt) => {
            checkCancelled()
            this.requireCurrent(ref)
            try {
              return await summarize(prompt)
            } catch (err) {
              if (err instanceof Error && /^会话摘要模型/.test(err.message)) {
                throw err
              }
              throw new Error('会话摘要模型调用失败。')
            }
          }, progress)
          claims = result.claims
          checkCancelled()
          if (result.discarded) warnings.push('已排除无效引用、复核否决或不适合收录的候选。')
        } else {
          claims = extractClaims(fresh, material.evidence)
        }
        const published = new Map(ingestion === 'summary' ? [] : existing.filter((item) => !item.withdrawn)
          .map((item) => [item.id, JSON.parse(item.payload) as KbAgentClaim]))
        claims = mergeClaims(recheckClaims(pending, material.evidence), claims).flatMap((claim) => {
          if (isScriptMaterial(claim.text)) return []
          const prior = published.get(claim.id)
          if (!prior) return [claim]
          if (implementationRank(claim) <= implementationRank(prior)) return []
          const id = digest([claim.id, 'implementation', claim.implementation!])
          return published.has(id) ? [] : [{ ...claim, id }]
        })
        progress?.({ stage: 'save' })
        checkCancelled()
        const save = (
          reviewClaims: KbAgentClaim[], done: boolean, outcome: Outcome | null, autoComplete = false
        ) => {
          checkCancelled()
          this.requireCurrent(ref)
          this.transaction(() => {
            this.db.prepare(
              'INSERT INTO versions(session_key, hash, mode, review, fingerprints, restricted, ingestion, done, outcome, auto_complete) ' +
              'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
              'ON CONFLICT(session_key, hash, mode) DO UPDATE SET review = excluded.review, ' +
              'fingerprints = excluded.fingerprints, restricted = excluded.restricted, ingestion = excluded.ingestion, ' +
              'done = excluded.done, outcome = excluded.outcome, auto_complete = excluded.auto_complete'
            ).run(ref.key, material.hash, mode, JSON.stringify({ claims: reviewClaims, warnings, documentHash: material.documentHash }),
              JSON.stringify(material.fingerprints), Number(material.restricted), ingestion, Number(done), outcome, Number(autoComplete))
            this.setProcessed(ref, material, mode)
          })
          saved = true
        }
        if (ingestion === 'auto') {
          await this.serializePublications(async () => {
            checkCancelled()
            await this.verifySource(ref, material.hash, material.documentHash)
            if (!ref.reanalyze || current.processed_revision !== ref.revision || !current.processed_hash) {
              save(claims, false, null)
            }
            const result = await this.autoPublish(ref, material, claims, checkCancelled)
            save(result.claims, result.done, result.outcome, true)
          })
        } else {
          if (mode === 'ai') await this.verifySource(ref, material.hash, material.documentHash)
          save(claims, ingestion === 'summary', ingestion === 'summary' ? 'summary' : null)
        }
      } catch (error) {
        if (cancelled()) throw error
        if (ingestion === 'auto' && saved) throw error
        if (ref.reanalyze && current.processed_revision === ref.revision && current.processed_hash) throw error
        const message = error instanceof Error ? error.message : '会话解析失败。'
        this.db.prepare(
          'UPDATE sessions SET failed_revision = ?, failure = ? WHERE key = ? AND revision = ? AND active = 1'
        ).run(ref.revision, message, ref.key, ref.revision)
        throw error
      }
    })
  }

  review(ref: KbAgentRef): KbAgentReview {
    const row = this.requireCurrent(ref)
    const version = this.currentVersion(ref, row)
    const result = preview(version)
    const published = this.publications(ref.key)
    const currentAuto = published.filter((item) => item.current && !item.suspended &&
      item.auto_revision === ref.revision && item.auto_hash === row.processed_hash)
    const automatic = new Set(currentAuto.map((item) => item.id))
    for (const item of currentAuto) {
      if (!result.claims.some((claim) => claim.id === item.id)) result.claims.push(JSON.parse(item.payload) as KbAgentClaim)
    }
    result.claims = result.claims.map((claim) => automatic.has(claim.id) ? { ...claim, autoPublished: true } : claim)
    if (published.some((item) => item.current && item.suspended)) result.warnings.push(SUSPENSION_WARNING)
    this.addProjectDecisionNotes(ref.key, result)
    return { key: ref.key, revision: ref.revision, privateOnly: Boolean(version.restricted), ...result }
  }

  async publish(ref: KbAgentRef, claimIds: string[], privacy: Privacy): Promise<void> {
    await this.exclusive(ref, () => this.serializePublications(async () => {
      const row = this.requireCurrent(ref)
      const version = this.currentVersion(ref, row)
      if (version.ingestion === 'summary') throw new Error('此版本仅用于查看摘要，请选择入库方式后重新解析。')
      if (privacy !== 'private' && privacy !== 'normal') throw new Error('无效的发布隐私设置。')
      if (version.restricted && privacy !== 'private') throw new Error('私密会话的知识只能发布为私密。')
      if (!claimIds.length) throw new Error('请选择需要发布的审核结论。')
      const ids = new Set(claimIds)
      const claims = preview(version).claims.filter((claim) => ids.has(claim.id))
      if (claims.length !== ids.size || claims.some((claim) => claim.blockedReason || claim.kind === 'unverified' || isScriptMaterial(claim.text))) {
        throw new Error('所选结论包含未通过证据检查的审核项。')
      }
      const published = this.publications(ref.key)
      const rowsById = new Map(published.map((item) => [item.id, item]))
      if (version.done) {
        if (claims.every((claim) => rowsById.has(claim.id))) return
        throw new Error('此版本已完成审核。')
      }
      const expectedHash = row.processed_hash!
      const documentHash = JSON.parse(version.review).documentHash as string | undefined
      const projectKey = this.projectKey(ref.key)
      await this.verifySource(ref, expectedHash, documentHash)
      for (const claim of claims) {
        const prior = rowsById.get(claim.id)
        if (prior && !prior.withdrawn) continue
        this.requireCurrent(ref)
        const replaces = published.filter((item) => {
          if (!item.current) return false
          const latest = JSON.parse(item.payload) as KbAgentClaim
          return isReplacement(latest, claim) ||
            (equalKnowledge(latest, claim) && implementationRank(claim) > implementationRank(latest))
        })
        await this.writeClaim(row, claim, privacy, replaces, projectKey, Boolean(prior?.withdrawn))
      }
      await this.verifySource(ref, expectedHash, documentHash)
      this.db.prepare("UPDATE versions SET done = 1, outcome = 'published' WHERE session_key = ? AND hash = ? AND mode = ?")
        .run(ref.key, expectedHash, version.mode)
    }))
  }

  async undo(ref: KbAgentRef): Promise<void> {
    await this.exclusive(ref, () => this.serializePublications(async () => {
      const row = this.requireCurrent(ref, true)
      const version = this.currentVersion(ref, row)
      const entries = this.publications(ref.key).filter((item) => item.current &&
        item.auto_revision === ref.revision && item.auto_hash === row.processed_hash)
      if (!entries.length) return
      if (!this.deps.suspend) throw new Error('无法撤销自动入库，请检查知识库后重试。')
      const active = entries.filter((entry) => !entry.suspended)
      if (active.length) await this.deps.suspend(active.map((entry) => entry.path))
      const review = JSON.parse(version.review) as ReturnType<typeof preview>
      const stillPublished = new Set(this.publications(ref.key).filter((item) => !item.withdrawn &&
        !entries.some((entry) => entry.id === item.id)).map((item) => item.id))
      review.claims = review.claims.filter((claim) => !stillPublished.has(claim.id))
      for (const entry of entries) {
        if (!review.claims.some((claim) => claim.id === entry.id)) {
          const claim = JSON.parse(entry.payload) as KbAgentClaim
          delete claim.autoPublished
          review.claims.push(claim)
        }
      }
      this.transaction(() => {
        const withdraw = this.db.prepare(
          'UPDATE publications SET current = 0, suspended = 1, withdrawn = 1 WHERE session_key = ? AND id = ?'
        )
        for (const entry of entries) withdraw.run(ref.key, entry.id)
        this.db.prepare("UPDATE versions SET review = ?, done = 0, outcome = NULL, ingestion = 'manual', auto_complete = 0 WHERE session_key = ? AND hash = ? AND mode = ?")
          .run(JSON.stringify(review), ref.key, row.processed_hash!, version.mode)
      })
    }))
  }

  ignore(ref: KbAgentRef, mode: KbAgentIgnore): void {
    if (this.running.has(ref.key)) throw new Error('该会话正在处理中。')
    this.requireCurrent(ref, true)
    if (mode === 'restore') {
      this.db.prepare('UPDATE sessions SET ignored_always = 0, ignored_revision = NULL WHERE key = ?').run(ref.key)
    } else if (mode === 'always' || mode === 'revision') {
      this.db.prepare('UPDATE sessions SET ignored_always = ?, ignored_revision = ? WHERE key = ?')
        .run(Number(mode === 'always'), mode === 'revision' ? ref.revision : null, ref.key)
    } else {
      throw new Error('无效的会话忽略方式。')
    }
  }

  close(): void {
    this.db.close()
  }

  private requireCurrent(ref: KbAgentRef, allowUnavailableOrIgnored = false): SessionRow {
    const row = this.db.prepare('SELECT * FROM sessions WHERE key = ?').get(ref.key) as unknown as SessionRow | undefined
    if (!row || row.revision !== ref.revision) throw new Error('会话版本已过期，请刷新任务。')
    if (!allowUnavailableOrIgnored) {
      if (!row.active || row.unavailable || !this.sources.has(ref.key)) throw new Error('会话来源不可读取，请刷新任务。')
      if (row.ignored_always || row.ignored_revision === row.revision) throw new Error('该会话已忽略，请先恢复。')
    }
    return row
  }

  private task(row: SessionRow, publishedCount = 0, suspended = false): KbAgentTask {
    const base = { ...JSON.parse(row.metadata) as Metadata, key: row.key, revision: row.revision, publishedCount }
    // Paths are displayed only by the local picker. Never persist them in review metadata or model prompts.
    const source = this.sources.get(row.key)
    if (base.kind === 'antigravity') {
      const nativeId = source?.id ?? base.title
      if (isConversationUuid(nativeId)) base.conversationId = nativeId
      if (isConversationUuid(base.title)) base.title = unnamedTitle(base.startedAt ?? base.updatedAt)
    }
    if (source?.locator.projectPath) base.projectPath = source.locator.projectPath
    if (source?.projectPaths) base.projectPaths = source.projectPaths
    if (row.processed_revision === row.revision && row.event_range) {
      const [first, last] = JSON.parse(row.event_range)
      base.startedAt ??= first
      base.updatedAt ??= last
    }
    if (!row.active || row.unavailable || !this.sources.has(row.key)) {
      return { ...base, state: 'unavailable', reason: row.unavailable ?? '本次扫描未找到来源。' }
    }
    if (row.ignored_always || row.ignored_revision === row.revision) return { ...base, state: 'ignored' }
    if (row.failed_revision === row.revision) {
      const reason = row.failure === '无法读取完整的会话正文，请刷新来源后重试。'
        ? '上次未能读取正文。请重新解析，检查最新的正文和来源状态。' : row.failure ?? undefined
      return { ...base, state: row.failure === missingReply ? 'unavailable' : 'failed', reason }
    }
    if (row.processed_revision === row.revision && row.processed_hash && row.processed_mode) {
      return {
        ...base, state: row.done ? 'done' : 'review',
        autoPublishedCount: row.auto_count || undefined,
        summaryOnly: row.ingestion === 'summary' || undefined,
        outcome: row.done ? (row.ingestion === 'summary' ? 'summary'
          : publishedCount ? 'published' : row.outcome === 'published' ? 'summary' : row.outcome ?? 'empty') : undefined,
        reason: suspended ? SUSPENSION_WARNING : undefined
      }
    }
    return { ...base, state: row.processed_hash ? 'updated' : 'new' }
  }

  private version(key: string, hash: string, mode: KbAgentMode): VersionRow | undefined {
    return this.db.prepare('SELECT * FROM versions WHERE session_key = ? AND hash = ? AND mode = ?')
      .get(key, hash, mode) as unknown as VersionRow | undefined
  }

  private completedVersion(key: string, hash: string): VersionRow | undefined {
    return this.db.prepare("SELECT * FROM versions WHERE session_key = ? AND hash = ? AND done = 1 AND COALESCE(ingestion, 'manual') = 'manual'")
      .get(key, hash) as unknown as VersionRow | undefined
  }

  private currentVersion(ref: KbAgentRef, row: SessionRow): VersionRow {
    const version = row.processed_hash && row.processed_mode && row.processed_revision === ref.revision
      ? this.version(ref.key, row.processed_hash, row.processed_mode) : undefined
    if (!version) throw new Error('会话审核预览已过期或尚未生成。')
    return version
  }

  private setProcessed(ref: KbAgentRef, material: AgentMaterial, mode: KbAgentMode): void {
    let first: string | undefined
    let last: string | undefined
    for (const { at, role } of material.evidence) {
      if (role === 'document') continue
      if (at && (!first || at < first)) first = at
      if (at && (!last || at > last)) last = at
    }
    this.db.prepare(
      'UPDATE sessions SET processed_hash = ?, processed_mode = ?, processed_revision = ?, ' +
      'event_range = ?, failed_revision = NULL, failure = NULL WHERE key = ?'
    ).run(material.hash, mode, ref.revision, first ? JSON.stringify([first, last]) : null, ref.key)
  }

  private publications(key: string): PublishedRow[] {
    return this.db.prepare('SELECT id, path, payload, current, suspended, auto_revision, auto_hash, withdrawn FROM publications WHERE session_key = ?')
      .all(key) as unknown as PublishedRow[]
  }

  private async autoPublish(
    ref: KbAgentRef, material: AgentMaterial, claims: KbAgentClaim[], checkCancelled: () => void
  ): Promise<{ claims: KbAgentClaim[]; done: boolean; outcome: Outcome | null }> {
    checkCancelled()
    const row = this.requireCurrent(ref)
    const projectKey = this.projectKey(ref.key)
    const active = this.db.prepare(
      'SELECT payload FROM publications WHERE current = 1 AND suspended = 0 AND (project_key = ? OR session_key = ?)'
    ).all(projectKey, ref.key).map((item) => JSON.parse(String(item.payload)) as KbAgentClaim)
    const restored = new Set(this.publications(ref.key).filter((item) => item.withdrawn).map((item) => item.id))
    const duplicates = new Set<string>()
    const pending = new Set<string>()
    const conflicts = new Set<string>()
    let written = false
    for (const claim of [...claims].sort((left, right) => implementationRank(right) - implementationRank(left))) {
      checkCancelled()
      this.requireCurrent(ref)
      if (claim.kind === 'unverified' || claim.blockedReason) continue
      const matches = active.filter((previous) => equalKnowledge(previous, claim))
      if (matches.some((previous) => implementationRank(previous) >= implementationRank(claim))) {
        duplicates.add(claim.id)
        continue
      }
      const conflict = claim.kind === 'decision' && [...active, ...claims].some((candidate) =>
        candidate.kind === 'decision' && !candidate.blockedReason && decisionsConflict(candidate.text, claim.text))
      if (conflict) conflicts.add(claim.id)
      const numbers = (text: string) => text.normalize('NFKC').match(/\d+(?:\.\d+)?%?/g) ?? []
      const observed = new Set(claim.evidence.flatMap(e => numbers(e.text)))
      const unsupported = numbers(claim.text).some(n => !observed.has(n))
      if (!claim.modelReviewed || conflict || unsupported || matches.length || !['decision', 'experience', 'proposal'].includes(claim.kind) ||
          !this.deps.suspend || restored.has(claim.id)) {
        if (unsupported) claim.reviewNotes = [...(claim.reviewNotes ?? []), '摘要中有数值未在原始证据中出现，需人工核对。']
        if (matches.length) claim.reviewNotes = [...(claim.reviewNotes ?? []), '已有相同方案。请先核对实施状态与适用范围，再确认更新。']
        pending.add(claim.id)
        continue
      }
      await this.writeClaim(row, claim, 'private', [], projectKey, false, material.hash)
      written = true
      active.push(claim)
    }
    await this.verifySource(ref, material.hash, material.documentHash)
    checkCancelled()
    const reviewed = claims.filter((claim) => !duplicates.has(claim.id)).map((claim) => conflicts.has(claim.id)
      ? { ...claim, reviewNotes: [...(claim.reviewNotes ?? []), '检测到可能冲突的决策，请核对适用范围后人工选择。'] }
      : claim)
    const outcome: Outcome | null = pending.size ? null : written ? 'published' : duplicates.size ? 'skipped' : 'empty'
    return { claims: reviewed, done: pending.size === 0, outcome }
  }

  private async writeClaim(
    row: SessionRow, claim: KbAgentClaim, privacy: Privacy, replaces: PublishedRow[], projectKey: string | null,
    restorePublication: boolean, autoHash?: string
  ): Promise<void> {
    let path: string
    try {
      path = await this.deps.publish(this.task(row), {
        ...claim, ...(autoHash ? { autoPublished: true } : {}), ...(restorePublication ? { restorePublication } : {})
      }, privacy, replaces.map((item) => item.path))
    } catch {
      throw new Error('写入审核结论失败。请检查知识库后重试。')
    }
    if (!validRelativePath(path)) throw new Error('发布时未得到有效的知识库相对路径。')
    this.transaction(() => {
      this.db.prepare(
        'INSERT INTO publications(session_key, id, path, payload, project_key, auto_revision, auto_hash) VALUES (?, ?, ?, ?, ?, ?, ?) ' +
        'ON CONFLICT(session_key, id) DO UPDATE SET path = excluded.path, payload = excluded.payload, project_key = excluded.project_key, ' +
        'auto_revision = excluded.auto_revision, auto_hash = excluded.auto_hash, current = 1, suspended = 0, withdrawn = 0 WHERE withdrawn = 1'
      ).run(row.key, claim.id, path, JSON.stringify(claim), projectKey, autoHash ? row.revision : null, autoHash ?? null)
      for (const item of replaces) {
        this.db.prepare('UPDATE publications SET current = 0 WHERE session_key = ? AND id = ?').run(row.key, item.id)
        item.current = 0
      }
    })
  }

  private projectKey(key: string): string | null {
    const source = this.sources.get(key)
    if (!source || source.projectPaths?.length) return null
    const path = source.locator.projectPath?.trim()
    if (path && /^(?:[A-Za-z]:[\\/]|\\\\)/.test(path)) {
      return digest([this.salt, win32.normalize(path).replace(/[\\/]+$/, '').toLowerCase()])
    }
    if (path && posix.isAbsolute(path)) {
      return digest([this.salt, posix.normalize(path).replace(/\/+$/, '')])
    }
    const name = source.project?.trim().normalize('NFC')
    return name ? digest([this.salt, source.kind, source.instance, name]) : null
  }

  private addProjectDecisionNotes(key: string, result: Pick<KbAgentReview, 'claims' | 'warnings'>): void {
    const projectKey = this.projectKey(key)
    if (!projectKey || !result.claims.some((claim) => claim.kind === 'decision')) return
    const others = this.db.prepare(
      "SELECT json_extract(payload, '$.text') AS text, json_extract(payload, '$.at') AS at FROM publications " +
      "WHERE project_key = ? AND session_key <> ? AND current = 1 AND suspended = 0 AND json_extract(payload, '$.kind') = 'decision' " +
      'ORDER BY at DESC'
    ).all(projectKey, key) as unknown as PublishedDecision[]
    let hasConflicts = false
    let hasOlderCandidate = false
    for (const claim of result.claims) {
      if (claim.kind !== 'decision') continue
      const conflictingTimes = new Set<string>()
      for (const previous of others) {
        if (!decisionsConflict(previous.text, claim.text)) continue
        hasConflicts = true
        const time = previous.at ?? '未知'
        conflictingTimes.add(time)
        if (claim.at && previous.at && Date.parse(claim.at) < Date.parse(previous.at)) hasOlderCandidate = true
        if (conflictingTimes.size === 3) break
      }
      if (conflictingTimes.size) {
        claim.reviewNotes = [
          ...(claim.reviewNotes ?? []),
          '其他会话中有不同的已发布决策。' +
          '本候选证据时间 ' + (claim.at ?? '未知') +
          '，已发布决策证据时间 ' + [...conflictingTimes].join('、') + '。请核对适用范围。'
        ]
      }
    }
    if (hasConflicts) result.warnings.push('同项目范围可能存在不同的已发布决策，请核对标注的候选。')
    if (hasOlderCandidate) result.warnings.push('部分候选的证据早于已发布决策，请按决策时间判断是否仍然适用。')
  }

  private async suspendAffected(ref: KbAgentRef, material: AgentMaterial, rows: PublishedRow[]): Promise<void> {
    const suspend = this.deps.suspend
    if (!suspend) return
    const affected = rows.filter((row) => row.current && !row.suspended &&
      affectedClaim(JSON.parse(row.payload) as KbAgentClaim, material.evidence))
    if (!affected.length) return
    try {
      await suspend(affected.map((row) => row.path))
    } catch {
      throw new Error('无法暂停证据已变化的历史知识，请检查知识库后重试。')
    }
    this.transaction(() => {
      for (const item of affected) {
        this.db.prepare('UPDATE publications SET suspended = 1 WHERE session_key = ? AND id = ?').run(ref.key, item.id)
      }
    })
  }

  private async readMaterial(ref: KbAgentRef, includeDocs = false): Promise<AgentMaterial> {
    this.requireCurrent(ref)
    const source = this.sources.get(ref.key)!
    let material: AgentMaterial
    try {
      const events = await this.deps.read(source)
      material = prepareMaterial(source, events, this.salt)
      if (includeDocs) {
        const warnings: string[] = []
        material.documentWarnings = warnings
        const docs = await linkedDesigns(source, events, warnings)
        const accepted: AgentEvent[] = []
        let remaining = MAX_TOTAL_PROMPT_CHARS - evidenceSize(material.evidence)
        for (const doc of docs) {
          const linked = prepareMaterial(source, [doc], this.salt)
          material.restricted ||= linked.restricted
          material.redacted ||= linked.redacted
          const additions = linked.evidence.map((event, i) => ({ ...event, sequence: material.evidence.length + i }))
          const size = evidenceSize(additions)
          if (size > remaining) {
            warnings.push('已跳过一份设计文档，加入后会超出模型输入总长度限制，可单独导入。')
            continue
          }
          if (!additions.length) continue
          remaining -= size
          material.evidence.push(...additions)
          accepted.push(doc)
          material.documentHash = linked.hash
        }
        // Preserve the existing multi-document hash for pending reviews.
        if (accepted.length > 1) material.documentHash = prepareMaterial(source, accepted, this.salt).hash
      }
    } catch (error) {
      // Adapters expose fixed, path-free messages. Never forward native or parser errors.
      if (error instanceof SourceError) throw error
      throw new Error('无法读取完整的会话正文，请刷新来源后重试。')
    }
    this.requireCurrent(ref)
    return material
  }

  private async verifySource(ref: KbAgentRef, expectedHash: string, documentHash?: string): Promise<void> {
    const actual = await this.readMaterial(ref, !!documentHash)
    if (actual.documentHash !== documentHash) throw new Error('引用的设计文档已变化，请重新分析并核实。')
    if (actual.hash !== expectedHash) await this.invalidate(ref, actual, this.publications(ref.key))
  }

  private async invalidate(ref: KbAgentRef, material: AgentMaterial, published: PublishedRow[]): Promise<never> {
    this.db.prepare('UPDATE sessions SET revision = revision + 1 WHERE key = ? AND revision = ?').run(ref.key, ref.revision)
    await this.suspendAffected(ref, material, published)
    throw new Error('会话内容已变化，审核预览过期，请重新解析。')
  }

  private async exclusive(ref: KbAgentRef, run: () => Promise<void>): Promise<void> {
    if (this.running.has(ref.key)) throw new Error('该会话正在处理中。')
    this.running.add(ref.key)
    try {
      await run()
    } finally {
      this.running.delete(ref.key)
    }
  }

  private serializePublications(run: () => Promise<void>): Promise<void> {
    const operation = this.publicationQueue.then(run)
    this.publicationQueue = operation.catch(() => {})
    return operation
  }

  private transaction<T>(run: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = run()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
}
