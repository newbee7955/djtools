import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  KbAiStatus,
  KbEntryStatus,
  KbEntryType,
  KbPrivacy,
  KbSourceType
} from '../../../shared/kb.ts'
import { segmentZh } from './segment.ts'

export const KB_INDEX_SCHEMA_VERSION = 1
export const KB_CHUNKER_VERSION = 1

/** Configuration metadata stored inside the SQLite index `meta` table. */
export interface KbIndexMetaConfig {
  embeddingModel: string
  dims: number
  kbId: string
}

/** Quantized int8 vector payload for a single chunk. */
export interface QuantizedVector {
  scale: number
  data: Int8Array
}

/** Input chunk shape for `KbIndexStore.upsertDocument`. */
export interface UpsertChunkInput {
  ord: number
  heading: string
  text: string
  textHash: string
  isSummary: boolean
  segmented?: string
  vector?: QuantizedVector | null
}

/** Input document shape for `KbIndexStore.upsertDocument`. */
export interface UpsertDocumentInput {
  path: string
  contentHash: string
  mtime: number
  size: number
  title: string
  space: string
  category: string
  type: KbEntryType
  tags: string[]
  privacy: KbPrivacy
  status: KbEntryStatus
  supersedes: string[]
  supersededBy: string | null
  related: string[]
  sourceType: KbSourceType
  agentKind?: import('../../../shared/kb.ts').KbAgentKind
  agentOccurredAt?: string
  capturedAt: string
  updatedAt: string
  aiStatus: KbAiStatus
  sourceRemoteId?: string | null
  connectorId?: string | null
  chunks: UpsertChunkInput[]
}

/** Stored document metadata record returned from SQLite. */
export interface KbDocumentRecord {
  id: number
  path: string
  contentHash: string
  mtime: number
  size: number
  title: string
  space: string
  category: string
  type: KbEntryType
  tags: string[]
  privacy: KbPrivacy
  status: KbEntryStatus
  supersedes: string[]
  supersededBy: string | null
  related: string[]
  sourceType: KbSourceType
  agentKind?: import('../../../shared/kb.ts').KbAgentKind
  agentOccurredAt?: string
  capturedAt: string
  updatedAt: string
  aiStatus: KbAiStatus
  sourceRemoteId: string | null
  connectorId: string | null
}

/** Lightweight document stamp used during incremental startup scans. */
export interface KbDocumentStamp {
  id: number
  path: string
  contentHash: string
  mtime: number
  size: number
}

/** Stored chunk record returned by ID or adjacency lookups. */
export interface KbChunkRecord {
  id: number
  docId: number
  ord: number
  heading: string
  text: string
  textHash: string
  isSummary: boolean
}

/** Single FTS5 BM25 search candidate. */
export interface KbFtsHit {
  chunkId: number
  docId: number
  rank: number
}

/** Packed typed-array matrix of all int8 chunk vectors for fast linear scan. */
export interface VectorMemoryCache {
  chunkIds: Int32Array
  docIds: Int32Array
  scales: Float32Array
  matrix: Int8Array
  dims: number
  count: number
  /** Allocated row capacity; may exceed count for amortized appends. */
  capacity?: number
}

/** Summary counts for the current SQLite index. */
export interface KbIndexStats {
  documents: number
  chunks: number
  vectors: number
}

const SQLITE_IN_BATCH_SIZE = 500

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL UNIQUE,
  content_hash TEXT NOT NULL,
  mtime INTEGER NOT NULL,
  size INTEGER NOT NULL,
  title TEXT NOT NULL,
  space TEXT NOT NULL,
  category TEXT NOT NULL,
  type TEXT NOT NULL,
  tags TEXT NOT NULL,
  privacy TEXT NOT NULL,
  status TEXT NOT NULL,
  supersedes TEXT NOT NULL,
  superseded_by TEXT,
  related TEXT NOT NULL,
  source_type TEXT NOT NULL,
  agent_kind TEXT,
  agent_occurred_at TEXT,
  captured_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  ai_status TEXT NOT NULL,
  source_remote_id TEXT,
  connector_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_documents_space_status ON documents(space, status);
CREATE INDEX IF NOT EXISTS idx_documents_privacy ON documents(privacy);
CREATE INDEX IF NOT EXISTS idx_documents_ai_status ON documents(ai_status);

CREATE TABLE IF NOT EXISTS chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  ord INTEGER NOT NULL,
  heading TEXT NOT NULL,
  text TEXT NOT NULL,
  segmented TEXT NOT NULL,
  text_hash TEXT NOT NULL,
  is_summary INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chunks_doc_id ON chunks(doc_id);
CREATE INDEX IF NOT EXISTS idx_chunks_text_hash ON chunks(text_hash);

CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
  segmented,
  content='chunks',
  content_rowid='id',
  tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
  INSERT INTO chunks_fts(rowid, segmented) VALUES (new.id, new.segmented);
END;

CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
  INSERT INTO chunks_fts(chunks_fts, rowid, segmented) VALUES ('delete', old.id, old.segmented);
END;

CREATE TRIGGER IF NOT EXISTS chunks_au AFTER UPDATE ON chunks BEGIN
  INSERT INTO chunks_fts(chunks_fts, rowid, segmented) VALUES ('delete', old.id, old.segmented);
  INSERT INTO chunks_fts(rowid, segmented) VALUES (new.id, new.segmented);
END;

CREATE TABLE IF NOT EXISTS vectors (
  chunk_id INTEGER PRIMARY KEY REFERENCES chunks(id) ON DELETE CASCADE,
  scale REAL NOT NULL,
  data BLOB NOT NULL
);
`

function parseJsonStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

function mapDocumentRow(row: Record<string, unknown>): KbDocumentRecord {
  return {
    id: Number(row.id),
    path: String(row.path),
    contentHash: String(row.content_hash),
    mtime: Number(row.mtime),
    size: Number(row.size),
    title: String(row.title),
    space: String(row.space),
    category: String(row.category),
    type: String(row.type) as KbEntryType,
    tags: parseJsonStringArray(row.tags),
    privacy: String(row.privacy) as KbPrivacy,
    status: String(row.status) as KbEntryStatus,
    supersedes: parseJsonStringArray(row.supersedes),
    supersededBy: row.superseded_by === null || row.superseded_by === undefined ? null : String(row.superseded_by),
    related: parseJsonStringArray(row.related),
    sourceType: String(row.source_type) as KbSourceType,
    ...(row.agent_kind ? { agentKind: String(row.agent_kind) as KbDocumentRecord['agentKind'] } : {}),
    ...(row.agent_occurred_at ? { agentOccurredAt: String(row.agent_occurred_at) } : {}),
    capturedAt: String(row.captured_at),
    updatedAt: String(row.updated_at),
    aiStatus: String(row.ai_status) as KbAiStatus,
    sourceRemoteId:
      row.source_remote_id === null || row.source_remote_id === undefined ? null : String(row.source_remote_id),
    connectorId: row.connector_id === null || row.connector_id === undefined ? null : String(row.connector_id)
  }
}

function mapChunkRow(row: Record<string, unknown>): KbChunkRecord {
  return {
    id: Number(row.id),
    docId: Number(row.doc_id),
    ord: Number(row.ord),
    heading: String(row.heading),
    text: String(row.text),
    textHash: String(row.text_hash),
    isSummary: Number(row.is_summary) === 1
  }
}

/** SQLite-backed document, FTS5, and int8 vector index store for the knowledge base worker. */
export class KbIndexStore {
  private readonly dbPath: string
  private db: DatabaseSync | null = null
  private pendingCorruptionRebuild = false

  /** True when the most recent `open()` recovered from a corrupt SQLite database file. */
  public recoveredFromCorruption = false

  constructor(dbPath: string) {
    this.dbPath = dbPath
  }

  /** Open (or initialize) the SQLite index, verifying integrity and recovering from corruption if needed. */
  public open(config: Partial<KbIndexMetaConfig> = {}): void {
    this.close()
    this.recoveredFromCorruption = false
    this.pendingCorruptionRebuild = false

    const resolvedConfig: KbIndexMetaConfig = {
      embeddingModel: config.embeddingModel ?? 'bge-base-zh-v1.5',
      dims: config.dims ?? 768,
      kbId: config.kbId ?? ''
    }

    mkdirSync(path.dirname(this.dbPath), { recursive: true })

    let db = this.openAndCheckIntegrity()
    if (!db) {
      this.quarantineCorruptFiles()
      this.recoveredFromCorruption = true
      this.pendingCorruptionRebuild = true
      db = new DatabaseSync(this.dbPath)
    }

    db.exec('PRAGMA foreign_keys = ON;')
    db.exec('PRAGMA journal_mode = WAL;')
    db.exec('PRAGMA synchronous = NORMAL;')
    db.exec(SCHEMA_SQL)
    this.ensureRemoteColumns(db)

    this.db = db

    const existingMeta = this.getMeta()
    if (Object.keys(existingMeta).length === 0) {
      this.writeMeta(resolvedConfig)
    }
  }

  /** Close the underlying SQLite connection if open. */
  public close(): void {
    if (!this.db) return
    try {
      if (this.db.isOpen) this.db.close()
    } finally {
      this.db = null
    }
  }

  /** Return all key/value pairs from the `meta` table. */
  public getMeta(): Record<string, string> {
    const db = this.requireDb()
    const rows = db.prepare('SELECT key, value FROM meta').all() as Array<{ key: string; value: string }>
    const out: Record<string, string> = {}
    for (const row of rows) {
      out[row.key] = row.value
    }
    return out
  }

  /** Return true if corruption recovery occurred or stored index metadata mismatches expected config. */
  public needsRebuild(expected: { embeddingModel: string; dims: number }): boolean {
    if (this.pendingCorruptionRebuild) return true
    const meta = this.getMeta()
    if (meta.schemaVersion !== String(KB_INDEX_SCHEMA_VERSION)) return true
    if (meta.chunkerVersion !== String(KB_CHUNKER_VERSION)) return true
    if (meta.embeddingModel !== expected.embeddingModel) return true
    if (expected.dims > 0 && meta.dims !== String(expected.dims)) return true
    if (expected.dims <= 0 && Number(meta.dims) <= 0 && this.getStats().vectors > 0) return true
    return false
  }

  /** Update stored embedding model/dims metadata without clearing pending rebuild state. */
  public updateEmbeddingMeta(config: KbIndexMetaConfig): void {
    this.requireDb()
    this.writeMeta(config)
  }

  /** Remove all stored vectors (e.g. when dynamic remote embedding dimension changes). */
  public clearVectors(): void {
    const db = this.requireDb()
    this.runInTransaction(() => {
      db.prepare('DELETE FROM vectors').run()
    })
  }

  /** Record updated index metadata and clear pending corruption-rebuild state after a full rebuild completes. */
  public markRebuilt(config: KbIndexMetaConfig): void {
    this.requireDb()
    this.writeMeta(config)
    this.pendingCorruptionRebuild = false
  }

  /** Add connector identity columns to pre-connector databases (idempotent migration). */
  private ensureRemoteColumns(db: DatabaseSync): void {
    const cols = db.prepare('PRAGMA table_info(documents)').all() as Array<{ name: string }>
    const names = new Set(cols.map((c) => String(c.name)))
    if (!names.has('source_remote_id')) db.exec('ALTER TABLE documents ADD COLUMN source_remote_id TEXT')
    if (!names.has('connector_id')) db.exec('ALTER TABLE documents ADD COLUMN connector_id TEXT')
    if (!names.has('agent_kind')) db.exec('ALTER TABLE documents ADD COLUMN agent_kind TEXT')
    if (!names.has('agent_occurred_at')) db.exec('ALTER TABLE documents ADD COLUMN agent_occurred_at TEXT')
    db.exec(
      'CREATE INDEX IF NOT EXISTS idx_documents_connector_remote ON documents(connector_id, source_remote_id)'
    )
  }

  /** Fetch a document by its connector remote identity `(connectorId, sourceRemoteId)`. */
  public getDocumentByRemoteIdentity(
    connectorId: string,
    sourceRemoteId: string
  ): KbDocumentRecord | null {
    const db = this.requireDb()
    const row = db
      .prepare('SELECT * FROM documents WHERE connector_id = ? AND source_remote_id = ? ORDER BY updated_at DESC LIMIT 1')
      .get(connectorId, sourceRemoteId) as Record<string, unknown> | undefined
    return row ? mapDocumentRow(row) : null
  }

  /** Paths of remote-sourced documents whose connector identity columns are not yet populated. */
  public listDocumentsMissingRemoteColumns(): string[] {
    const db = this.requireDb()
    const rows = db
      .prepare(
        "SELECT path FROM documents WHERE source_type IN ('confluence', 'jira') AND connector_id IS NULL"
      )
      .all() as Array<{ path: string }>
    return rows.map((r) => String(r.path))
  }

  /** Backfill connector identity columns from front-matter (called by the watcher after scans). */
  public backfillRemoteColumns(
    items: Array<{ path: string; connectorId: string; sourceRemoteId: string }>
  ): number {
    if (items.length === 0) return 0
    const db = this.requireDb()
    let updated = 0
    this.runInTransaction(() => {
      const stmt = db.prepare(
        'UPDATE documents SET connector_id = ?, source_remote_id = ? WHERE path = ? AND (connector_id IS NOT ? OR source_remote_id IS NOT ?)'
      )
      for (const item of items) {
        const res = stmt.run(item.connectorId, item.sourceRemoteId, item.path, item.connectorId, item.sourceRemoteId)
        updated += Number(res.changes ?? 0)
      }
    })
    return updated
  }

  /** Fetch a single document record by its KB-relative path. */
  public getDocumentByPath(docPath: string): KbDocumentRecord | null {
    const db = this.requireDb()
    const row = db.prepare('SELECT * FROM documents WHERE path = ?').get(docPath) as
      | Record<string, unknown>
      | undefined
    return row ? mapDocumentRow(row) : null
  }

  /** Fetch a single document record by its numeric ID. */
  public getDocumentById(docId: number): KbDocumentRecord | null {
    const db = this.requireDb()
    const row = db.prepare('SELECT * FROM documents WHERE id = ?').get(docId) as
      | Record<string, unknown>
      | undefined
    return row ? mapDocumentRow(row) : null
  }

  /** Fetch multiple document records keyed by their numeric IDs (batched <= 500 IDs per query). */
  public getDocumentsByIds(docIds: number[]): Map<number, KbDocumentRecord> {
    const result = new Map<number, KbDocumentRecord>()
    if (docIds.length === 0) return result
    const db = this.requireDb()
    const unique = [...new Set(docIds)]
    for (let i = 0; i < unique.length; i += SQLITE_IN_BATCH_SIZE) {
      const batch = unique.slice(i, i + SQLITE_IN_BATCH_SIZE)
      const placeholders = batch.map(() => '?').join(',')
      const rows = db.prepare(`SELECT * FROM documents WHERE id IN (${placeholders})`).all(...batch) as Array<
        Record<string, unknown>
      >
      for (const row of rows) {
        const doc = mapDocumentRow(row)
        result.set(doc.id, doc)
      }
    }
    return result
  }

  /** Fetch multiple document records keyed by their KB-relative paths (batched <= 500 per query). */
  public getDocumentsByPaths(docPaths: string[]): Map<string, KbDocumentRecord> {
    const result = new Map<string, KbDocumentRecord>();
    if (docPaths.length === 0) return result;
    const db = this.requireDb();
    const unique = [...new Set(docPaths.filter((p) => typeof p === 'string' && p))];
    for (let i = 0; i < unique.length; i += SQLITE_IN_BATCH_SIZE) {
      const batch = unique.slice(i, i + SQLITE_IN_BATCH_SIZE);
      const placeholders = batch.map(() => '?').join(',');
      const rows = db
        .prepare(`SELECT * FROM documents WHERE path IN (${placeholders})`)
        .all(...batch) as Array<Record<string, unknown>>;
      for (const row of rows) {
        const doc = mapDocumentRow(row);
        result.set(doc.path, doc);
      }
    }
    return result;
  }

  /** List lightweight file stamps for all indexed documents. */
  public listDocumentStamps(): KbDocumentStamp[] {
    const db = this.requireDb()
    const rows = db
      .prepare('SELECT id, path, content_hash, mtime, size FROM documents ORDER BY id ASC')
      .all() as Array<Record<string, unknown>>
    return rows.map((row) => ({
      id: Number(row.id),
      path: String(row.path),
      contentHash: String(row.content_hash),
      mtime: Number(row.mtime),
      size: Number(row.size)
    }))
  }

  /** List indexed documents whose `ai_status` is `'pending'`. */
  public listPendingDocuments(limit = 500): KbDocumentRecord[] {
    if (limit <= 0) return []
    const db = this.requireDb()
    const rows = db
      .prepare(
        `SELECT * FROM documents
         WHERE ai_status = 'pending'
         ORDER BY updated_at DESC, id DESC
         LIMIT ?`
      )
      .all(limit) as Array<Record<string, unknown>>
    return rows.map(mapDocumentRow)
  }

  /** List all indexed document records. */
  public listAllDocuments(): KbDocumentRecord[] {
    const db = this.requireDb()
    const rows = db.prepare('SELECT * FROM documents ORDER BY updated_at DESC, id DESC').all() as Array<
      Record<string, unknown>
    >
    return rows.map(mapDocumentRow)
  }

  /** SQL-prefilter document IDs by space/type/privacy/sourceType to avoid full table deserialization. */
  public filterDocumentIds(filters: {
    space?: string
    type?: string
    privacy?: string
    excludePrivate?: boolean
    sourceType?: string
  }): Set<number> {
    const db = this.requireDb()
    const clauses: string[] = []
    const params: Array<string | number> = []
    if (filters.space) {
      clauses.push('space = ?')
      params.push(filters.space)
    }
    if (filters.type) {
      clauses.push('type = ?')
      params.push(filters.type)
    }
    if (filters.excludePrivate) {
      clauses.push("privacy != 'private'")
    } else if (filters.privacy) {
      clauses.push('privacy = ?')
      params.push(filters.privacy)
    }
    if (filters.sourceType) {
      clauses.push('source_type = ?')
      params.push(filters.sourceType)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = db.prepare(`SELECT id FROM documents ${where}`).all(...params) as Array<{ id: number }>
    return new Set(rows.map((r) => Number(r.id)))
  }

  /** List relative paths of documents that currently have at least one chunk missing a vector. */
  public listDocumentsMissingVectors(): string[] {
    const db = this.requireDb()
    const rows = db
      .prepare(
        `SELECT DISTINCT d.path AS path
         FROM documents d
         JOIN chunks c ON c.doc_id = d.id
         LEFT JOIN vectors v ON v.chunk_id = c.id
         WHERE v.chunk_id IS NULL`
      )
      .all() as Array<{ path: string }>
    return rows.map((r) => r.path)
  }

  /** Return existing quantized vectors keyed by chunk `textHash` for an already-indexed document. */
  public getReusableVectors(docPath: string): Map<string, QuantizedVector> {
    const db = this.requireDb()
    const rows = db
      .prepare(
        `SELECT c.text_hash AS textHash, v.scale AS scale, v.data AS data
         FROM chunks c
         JOIN documents d ON d.id = c.doc_id
         JOIN vectors v ON v.chunk_id = c.id
         WHERE d.path = ?`
      )
      .all(docPath) as Array<{ textHash: string; scale: number; data: Uint8Array }>

    const map = new Map<string, QuantizedVector>()
    for (const row of rows) {
      if (!row.data || row.data.byteLength === 0) continue
      const copy = new Int8Array(row.data.buffer, row.data.byteOffset, row.data.byteLength).slice()
      map.set(row.textHash, { scale: Number(row.scale), data: copy })
    }
    return map
  }

  /** Insert or replace a document along with its chunks, FTS tokens, and optional int8 vectors. */
  public upsertDocument(input: UpsertDocumentInput): number {
    const db = this.requireDb()
    return this.runInTransaction(() => {
      const existing = db.prepare('SELECT id FROM documents WHERE path = ?').get(input.path) as
        | { id: number }
        | undefined

      const tagsJson = JSON.stringify(input.tags ?? [])
      const supersedesJson = JSON.stringify(input.supersedes ?? [])
      const relatedJson = JSON.stringify(input.related ?? [])

      let docId: number
      if (existing) {
        docId = Number(existing.id)
        db.prepare(
          `UPDATE documents SET
            content_hash = ?, mtime = ?, size = ?, title = ?, space = ?, category = ?,
            type = ?, tags = ?, privacy = ?, status = ?, supersedes = ?, superseded_by = ?,
            related = ?, source_type = ?, captured_at = ?, updated_at = ?, ai_status = ?,
            source_remote_id = ?, connector_id = ?, agent_kind = ?, agent_occurred_at = ?
           WHERE id = ?`
        ).run(
          input.contentHash,
          input.mtime,
          input.size,
          input.title,
          input.space,
          input.category,
          input.type,
          tagsJson,
          input.privacy,
          input.status,
          supersedesJson,
          input.supersededBy,
          relatedJson,
          input.sourceType,
          input.capturedAt,
          input.updatedAt,
          input.aiStatus,
          input.sourceRemoteId ?? null,
          input.connectorId ?? null,
          input.agentKind ?? null,
          input.agentOccurredAt ?? null,
          docId
        )
      } else {
        const res = db
          .prepare(
            `INSERT INTO documents (
              path, content_hash, mtime, size, title, space, category, type, tags,
              privacy, status, supersedes, superseded_by, related, source_type,
              captured_at, updated_at, ai_status, source_remote_id, connector_id, agent_kind, agent_occurred_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            input.path,
            input.contentHash,
            input.mtime,
            input.size,
            input.title,
            input.space,
            input.category,
            input.type,
            tagsJson,
            input.privacy,
            input.status,
            supersedesJson,
            input.supersededBy,
            relatedJson,
            input.sourceType,
            input.capturedAt,
            input.updatedAt,
            input.aiStatus,
            input.sourceRemoteId ?? null,
            input.connectorId ?? null,
            input.agentKind ?? null,
            input.agentOccurredAt ?? null
          )
        docId = Number(res.lastInsertRowid)
      }

      const insertChunk = db.prepare(
        `INSERT INTO chunks (doc_id, ord, heading, text, segmented, text_hash, is_summary)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      const updateChunk = db.prepare(
        `UPDATE chunks SET ord = ?, heading = ?, text = ?, segmented = ?, text_hash = ?, is_summary = ?
         WHERE id = ? AND doc_id = ?`
      )
      const insertVector = db.prepare(
        'INSERT INTO vectors (chunk_id, scale, data) VALUES (?, ?, ?) ON CONFLICT(chunk_id) DO UPDATE SET scale = excluded.scale, data = excluded.data'
      )

      if (existing) {
        // Diff reuse: keep chunk IDs stable for unchanged textHash to avoid FTS/vector churn
        const oldRows = db
          .prepare('SELECT id, text_hash AS textHash FROM chunks WHERE doc_id = ? ORDER BY id ASC')
          .all(docId) as Array<{ id: number; textHash: string }>
        const byHash = new Map<string, number[]>()
        for (const r of oldRows) {
          const k = String(r.textHash)
          if (!byHash.has(k)) byHash.set(k, [])
          byHash.get(k)!.push(Number(r.id))
        }
        const reusedIds = new Set<number>()
        for (const chunk of input.chunks) {
          const segmented =
            chunk.segmented ??
            segmentZh(
              chunk.isSummary || chunk.ord === 0
                ? [input.title, ...input.tags, chunk.heading, chunk.text].filter(Boolean).join(' ')
                : [chunk.heading, chunk.text].filter(Boolean).join(' ')
            )
          const queue = byHash.get(chunk.textHash)
          const reuseId = queue && queue.length > 0 ? queue.shift()! : null
          if (reuseId !== null) {
            updateChunk.run(
              chunk.ord,
              chunk.heading,
              chunk.text,
              segmented,
              chunk.textHash,
              chunk.isSummary ? 1 : 0,
              reuseId,
              docId
            )
            reusedIds.add(reuseId)
            if (chunk.vector) {
              insertVector.run(reuseId, chunk.vector.scale, chunk.vector.data)
            }
          } else {
            const chunkRes = insertChunk.run(
              docId,
              chunk.ord,
              chunk.heading,
              chunk.text,
              segmented,
              chunk.textHash,
              chunk.isSummary ? 1 : 0
            )
            const chunkId = Number(chunkRes.lastInsertRowid)
            reusedIds.add(chunkId)
            if (chunk.vector) {
              insertVector.run(chunkId, chunk.vector.scale, chunk.vector.data)
            }
          }
        }
        if (reusedIds.size === 0) {
          db.prepare('DELETE FROM chunks WHERE doc_id = ?').run(docId)
        } else {
          const placeholders = [...reusedIds].map(() => '?').join(',')
          db.prepare(`DELETE FROM chunks WHERE doc_id = ? AND id NOT IN (${placeholders})`).run(docId, ...[...reusedIds])
        }
      } else {
        for (const chunk of input.chunks) {
          const segmented =
            chunk.segmented ??
            segmentZh(
              chunk.isSummary || chunk.ord === 0
                ? [input.title, ...input.tags, chunk.heading, chunk.text].filter(Boolean).join(' ')
                : [chunk.heading, chunk.text].filter(Boolean).join(' ')
            )
          const chunkRes = insertChunk.run(
            docId,
            chunk.ord,
            chunk.heading,
            chunk.text,
            segmented,
            chunk.textHash,
            chunk.isSummary ? 1 : 0
          )
          const chunkId = Number(chunkRes.lastInsertRowid)
          if (chunk.vector) {
            insertVector.run(chunkId, chunk.vector.scale, chunk.vector.data)
          }
        }
      }

      return docId
    })
  }

  /** Delete all stored vectors for a document while keeping its chunks/FTS rows. */
  public clearVectorsForDocument(docPath: string): number {
    const db = this.requireDb()
    return this.runInTransaction(() => {
      const res = db
        .prepare(
          `DELETE FROM vectors
           WHERE chunk_id IN (
             SELECT c.id FROM chunks c JOIN documents d ON d.id = c.doc_id WHERE d.path = ?
           )`
        )
        .run(docPath)
      return Number(res.changes)
    })
  }

  /** Delete a document by path, cascading to its chunks, FTS5 entries, and vectors. */
  public deleteDocument(docPath: string): boolean {
    const db = this.requireDb()
    return this.runInTransaction(() => {
      const res = db.prepare('DELETE FROM documents WHERE path = ?').run(docPath)
      return Number(res.changes) > 0
    })
  }

  /** Load all stored int8 vectors into contiguous typed arrays for fast similarity scanning. */
  public loadVectorCache(expectedDims?: number): VectorMemoryCache {
    const db = this.requireDb()
    const meta = this.getMeta()
    const metaDims = Number(meta.dims) || 0
    const preferredDims = expectedDims && expectedDims > 0 ? expectedDims : metaDims

    const rows = db
      .prepare(
        `SELECT v.chunk_id AS chunkId, c.doc_id AS docId, v.scale AS scale, v.data AS data
         FROM vectors v
         JOIN chunks c ON c.id = v.chunk_id
         ORDER BY v.chunk_id ASC`
      )
      .all() as Array<{ chunkId: number; docId: number; scale: number; data: Uint8Array }>

    if (rows.length === 0) {
      return {
        chunkIds: new Int32Array(0),
        docIds: new Int32Array(0),
        scales: new Float32Array(0),
        matrix: new Int8Array(0),
        dims: preferredDims,
        count: 0,
        capacity: 0
      }
    }

    const dims = preferredDims > 0 ? preferredDims : rows[0].data.byteLength
    const capacity = rows.length
    const chunkIds = new Int32Array(capacity)
    const docIds = new Int32Array(capacity)
    const scales = new Float32Array(capacity)
    const matrix = new Int8Array(capacity * dims)

    let written = 0
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]
      const blob = row.data
      if (!blob || blob.byteLength !== dims) continue
      chunkIds[written] = Number(row.chunkId)
      docIds[written] = Number(row.docId)
      scales[written] = Number(row.scale)
      matrix.set(new Int8Array(blob.buffer, blob.byteOffset, dims), written * dims)
      written += 1
    }

    return { chunkIds, docIds, scales, matrix, dims, count: written, capacity }
  }

  /** Compact FTS segments and let SQLite update its query planner statistics. */
  public optimize(): void {
    const db = this.requireDb()
    try {
      db.exec('PRAGMA optimize;')
      db.exec("INSERT INTO chunks_fts(chunks_fts) VALUES('optimize');")
    } catch {
      // Optimization is best-effort; never fail indexing because of it.
    }
  }

  /** Run an FTS5 BM25 search against `chunks_fts`, optionally restricted to allowed document IDs. */
  public loadVectorsForDoc(docId: number): Array<{ chunkId: number; docId: number; scale: number; data: Int8Array }> {
    const db = this.requireDb();
    if (!Number.isInteger(docId) || docId <= 0) return [];
    const rows = db
      .prepare(
        `SELECT v.chunk_id AS chunkId, c.doc_id AS docId, v.scale AS scale, v.data AS data
         FROM vectors v JOIN chunks c ON c.id = v.chunk_id WHERE c.doc_id = ? ORDER BY v.chunk_id ASC`
      )
      .all(docId) as Array<{ chunkId: number; docId: number; scale: number; data: Uint8Array }>;
    return rows
      .filter((r) => r.data && r.data.byteLength > 0)
      .map((r) => ({
        chunkId: Number(r.chunkId),
        docId: Number(r.docId),
        scale: Number(r.scale),
        data: new Int8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength).slice(),
      }));
  }

  /** Load vectors for a document by its KB-relative path. */
  public loadVectorsForDocByPath(docPath: string): Array<{ chunkId: number; docId: number; scale: number; data: Int8Array }> {
    const doc = this.getDocumentByPath(docPath);
    if (!doc) return [];
    return this.loadVectorsForDoc(doc.id);
  }

  public ftsSearch(ftsQuery: string, limit = 50, allowedDocIds?: Set<number>): KbFtsHit[] {
    if (!ftsQuery || !ftsQuery.trim() || limit <= 0) return []
    if (allowedDocIds && allowedDocIds.size === 0) return []
    const db = this.requireDb()

    if (allowedDocIds && allowedDocIds.size <= 500) {
      const ids = [...allowedDocIds]
      const placeholders = ids.map(() => '?').join(',')
      const rows = db
        .prepare(
          `SELECT c.id AS chunkId, c.doc_id AS docId, bm25(chunks_fts) AS rank
           FROM chunks_fts
           JOIN chunks c ON c.id = chunks_fts.rowid
           WHERE chunks_fts MATCH ? AND c.doc_id IN (${placeholders})
           ORDER BY rank ASC
           LIMIT ?`
        )
        .all(ftsQuery, ...ids, limit) as Array<{ chunkId: number; docId: number; rank: number }>
      return rows.map((r) => ({
        chunkId: Number(r.chunkId),
        docId: Number(r.docId),
        rank: Number(r.rank)
      }))
    }

    if (allowedDocIds) {
      const hits: KbFtsHit[] = []
      const stmt = db.prepare(
        `SELECT c.id AS chunkId, c.doc_id AS docId, bm25(chunks_fts) AS rank
         FROM chunks_fts
         JOIN chunks c ON c.id = chunks_fts.rowid
         WHERE chunks_fts MATCH ?
         ORDER BY rank ASC`
      )
      for (const row of stmt.iterate(ftsQuery) as Iterable<{
        chunkId: number
        docId: number
        rank: number
      }>) {
        const docId = Number(row.docId)
        if (!allowedDocIds.has(docId)) continue
        hits.push({
          chunkId: Number(row.chunkId),
          docId,
          rank: Number(row.rank)
        })
        if (hits.length >= limit) break
      }
      return hits
    }

    const rows = db
      .prepare(
        `SELECT c.id AS chunkId, c.doc_id AS docId, bm25(chunks_fts) AS rank
         FROM chunks_fts
         JOIN chunks c ON c.id = chunks_fts.rowid
         WHERE chunks_fts MATCH ?
         ORDER BY rank ASC
         LIMIT ?`
      )
      .all(ftsQuery, limit) as Array<{ chunkId: number; docId: number; rank: number }>
    return rows.map((r) => ({
      chunkId: Number(r.chunkId),
      docId: Number(r.docId),
      rank: Number(r.rank)
    }))
  }

  /** Fetch chunk records by their primary IDs (batched <= 500 IDs per query). */
  public getChunksByIds(chunkIds: number[]): KbChunkRecord[] {
    if (chunkIds.length === 0) return []
    const db = this.requireDb()
    const unique = [...new Set(chunkIds)]
    const out: KbChunkRecord[] = []
    for (let i = 0; i < unique.length; i += SQLITE_IN_BATCH_SIZE) {
      const batch = unique.slice(i, i + SQLITE_IN_BATCH_SIZE)
      const placeholders = batch.map(() => '?').join(',')
      const rows = db
        .prepare(
          `SELECT id, doc_id, ord, heading, text, text_hash, is_summary
           FROM chunks
           WHERE id IN (${placeholders})`
        )
        .all(...batch) as Array<Record<string, unknown>>
      for (const row of rows) {
        out.push(mapChunkRow(row))
      }
    }
    return out
  }

  /** Fetch chunks adjacent to a given chunk ordinal within the same document (for RAG context expansion). */
  public getAdjacentChunks(docId: number, ord: number, radius = 1): KbChunkRecord[] {
    const db = this.requireDb()
    const minOrd = Math.max(0, ord - Math.max(0, radius))
    const maxOrd = ord + Math.max(0, radius)
    const rows = db
      .prepare(
        `SELECT id, doc_id, ord, heading, text, text_hash, is_summary
         FROM chunks
         WHERE doc_id = ? AND ord BETWEEN ? AND ?
         ORDER BY ord ASC`
      )
      .all(docId, minOrd, maxOrd) as Array<Record<string, unknown>>
    return rows.map(mapChunkRow)
  }

  /** Fetch specific chunks by `(docId, ords)` pairs (batched per doc), ordered by `doc_id ASC, ord ASC`. */
  public getChunksByDocAndOrds(
    pairs: ReadonlyArray<{ docId: number; ords: ReadonlyArray<number> }>,
    options?: { excludeSummary?: boolean }
  ): KbChunkRecord[] {
    if (!Array.isArray(pairs) || pairs.length === 0) return []
    const db = this.requireDb()
    const byDoc = new Map<number, Set<number>>()
    for (const pair of pairs) {
      if (!Number.isInteger(pair.docId) || pair.docId <= 0 || !Array.isArray(pair.ords)) continue
      let set = byDoc.get(pair.docId)
      for (const ord of pair.ords) {
        if (!Number.isInteger(ord) || ord < 0) continue
        if (!set) {
          set = new Set<number>()
          byDoc.set(pair.docId, set)
        }
        set.add(ord)
      }
    }
    if (byDoc.size === 0) return []

    const excludeSummarySql = options?.excludeSummary ? ' AND is_summary = 0' : ''
    const out: KbChunkRecord[] = []
    for (const [docId, ordSet] of byDoc.entries()) {
      const ords = [...ordSet].sort((a, b) => a - b)
      for (let i = 0; i < ords.length; i += SQLITE_IN_BATCH_SIZE) {
        const batch = ords.slice(i, i + SQLITE_IN_BATCH_SIZE)
        const placeholders = batch.map(() => '?').join(',')
        const rows = db
          .prepare(
            `SELECT id, doc_id, ord, heading, text, text_hash, is_summary
             FROM chunks
             WHERE doc_id = ? AND ord IN (${placeholders})${excludeSummarySql}
             ORDER BY ord ASC`
          )
          .all(docId, ...batch) as Array<Record<string, unknown>>
        for (const row of rows) {
          out.push(mapChunkRow(row))
        }
      }
    }
    out.sort((a, b) => (a.docId !== b.docId ? a.docId - b.docId : a.ord - b.ord))
    return out
  }

  /** Return aggregate counts of documents, chunks, and quantized vectors in the index. */
  public getStats(): KbIndexStats {
    const db = this.requireDb()
    const row = db
      .prepare(
        `SELECT
          (SELECT COUNT(*) FROM documents) AS documents,
          (SELECT COUNT(*) FROM chunks) AS chunks,
          (SELECT COUNT(*) FROM vectors) AS vectors`
      )
      .get() as { documents: number; chunks: number; vectors: number }
    return {
      documents: Number(row.documents),
      chunks: Number(row.chunks),
      vectors: Number(row.vectors)
    }
  }

  private requireDb(): DatabaseSync {
    if (!this.db || !this.db.isOpen) {
      throw new Error('KbIndexStore is not open')
    }
    return this.db
  }

  private writeMeta(config: KbIndexMetaConfig): void {
    const db = this.requireDb()
    const upsert = db.prepare(
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    )
    this.runInTransaction(() => {
      upsert.run('schemaVersion', String(KB_INDEX_SCHEMA_VERSION))
      upsert.run('chunkerVersion', String(KB_CHUNKER_VERSION))
      upsert.run('embeddingModel', config.embeddingModel)
      upsert.run('dims', String(config.dims))
      upsert.run('kbId', config.kbId)
    })
  }

  private openAndCheckIntegrity(): DatabaseSync | null {
    if (!existsSync(this.dbPath)) {
      return new DatabaseSync(this.dbPath)
    }
    let db: DatabaseSync | null = null
    try {
      db = new DatabaseSync(this.dbPath)
      // Fast path: quick_check is O(pages) without full B-tree scan; full integrity_check runs lazily on idle
      const rows = db.prepare('PRAGMA quick_check').all() as Array<Record<string, unknown>>
      if (rows.length === 1 && (rows[0].quick_check === 'ok' || rows[0].integrity_check === 'ok')) {
        return db
      }
      db.close()
      return null
    } catch {
      try {
        if (db?.isOpen) db.close()
      } catch {
        // Ignore close errors on corrupt handle.
      }
      return null
    }
  }

  private quarantineCorruptFiles(): void {
    const suffix = `${Date.now()}`
    if (existsSync(this.dbPath)) {
      let target = `${this.dbPath}.corrupt.${suffix}`
      let attempt = 0
      while (existsSync(target)) {
        attempt += 1
        target = `${this.dbPath}.corrupt.${suffix}-${attempt}`
      }
      renameSync(this.dbPath, target)
    }
    rmSync(`${this.dbPath}-wal`, { force: true })
    rmSync(`${this.dbPath}-shm`, { force: true })
  }

  private runInTransaction<T>(fn: () => T): T {
    const db = this.requireDb()
    if (db.isTransaction) {
      return fn()
    }
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (err) {
      if (db.isTransaction) {
        try {
          db.exec('ROLLBACK')
        } catch {
          // Ignore rollback failure when original error is propagated.
        }
      }
      throw err
    }
  }
}
