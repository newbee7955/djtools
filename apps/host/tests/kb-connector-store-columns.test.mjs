import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { KbIndexStore } from '../src/main/kb/worker/store.ts'

function cleanupDir(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  } catch {
    // Windows may briefly hold WAL handles after DatabaseSync close; temp dirs are disposable.
  }
}

function remoteDoc(overrides = {}) {
  return {
    path: '工作/Confluence/DEV/2026-12-09-部署手册.md',
    contentHash: 'hash-remote-1',
    mtime: 1000,
    size: 128,
    title: '部署手册',
    space: '工作',
    category: 'Confluence/DEV',
    type: 'reference',
    tags: [],
    privacy: 'private',
    status: 'active',
    supersedes: [],
    supersededBy: null,
    related: [],
    sourceType: 'confluence',
    sourceRemoteId: '42',
    connectorId: 'conn-1',
    capturedAt: '2026-12-09T10:00:00.000+08:00',
    updatedAt: '2026-12-09T10:00:00.000+08:00',
    aiStatus: 'skipped',
    chunks: [],
    ...overrides
  }
}

test('store persists remote identity columns and looks up by (connector, externalId)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-store-cols-'))
  let store
  try {
    store = new KbIndexStore(join(dir, 'index.sqlite'))
    store.open({ embeddingModel: 'bge-base-zh-v1.5', dims: 768, kbId: 'kb-1' })
    store.upsertDocument(remoteDoc())

    const byPath = store.getDocumentByPath(remoteDoc().path)
    assert.equal(byPath.connectorId, 'conn-1')
    assert.equal(byPath.sourceRemoteId, '42')

    const byRemote = store.getDocumentByRemoteIdentity('conn-1', '42')
    assert.equal(byRemote.path, remoteDoc().path)
    assert.equal(store.getDocumentByRemoteIdentity('conn-1', 'nope'), null)
    assert.deepEqual(store.listDocumentsMissingRemoteColumns(), [])
  } finally {
    store?.close()
    cleanupDir(dir)
  }
})

test('old DB without remote columns migrates on open and backfills', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-store-cols2-'))
  const dbPath = join(dir, 'index.sqlite')
  let store
  try {
    // Create a new-schema DB with a remote doc, then strip the new columns
    // to simulate a pre-connector database.
    store = new KbIndexStore(dbPath)
    store.open({ embeddingModel: 'bge-base-zh-v1.5', dims: 768, kbId: 'kb-1' })
    store.upsertDocument(remoteDoc())
    store.close()
    store = undefined

    const raw = new DatabaseSync(dbPath)
    raw.exec('DROP INDEX IF EXISTS idx_documents_connector_remote')
    raw.exec('ALTER TABLE documents DROP COLUMN connector_id')
    raw.exec('ALTER TABLE documents DROP COLUMN source_remote_id')
    raw.close()

    // Reopen through the store: columns must be re-added (null), then backfill works.
    store = new KbIndexStore(dbPath)
    store.open({ embeddingModel: 'bge-base-zh-v1.5', dims: 768, kbId: 'kb-1' })
    const migrated = store.getDocumentByPath(remoteDoc().path)
    assert.equal(migrated.connectorId, null)
    assert.deepEqual(store.listDocumentsMissingRemoteColumns(), [remoteDoc().path])

    const updated = store.backfillRemoteColumns([
      { path: remoteDoc().path, connectorId: 'conn-1', sourceRemoteId: '42' }
    ])
    assert.equal(updated, 1)
    assert.equal(store.getDocumentByRemoteIdentity('conn-1', '42').path, remoteDoc().path)
    assert.deepEqual(store.listDocumentsMissingRemoteColumns(), [])
  } finally {
    store?.close()
    cleanupDir(dir)
  }
})
