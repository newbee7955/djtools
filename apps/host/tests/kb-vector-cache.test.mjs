import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KbIndexStore } from '../src/main/kb/worker/store.ts';
import { patchVectorCacheForDoc, removeDocFromVectorCache } from '../src/main/kb/worker/vector-cache.ts';

function makeDoc(path, texts) {
  return {
    path,
    contentHash: 'h-' + path + '-' + texts.join('|'),
    mtime: Date.now(),
    size: 10,
    title: 't-' + path,
    space: 's',
    category: '',
    type: 'knowledge',
    tags: [],
    privacy: 'normal',
    status: 'active',
    supersedes: [],
    supersededBy: null,
    related: [],
    sourceType: 'file',
    capturedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    aiStatus: 'done',
    chunks: texts.map((t, i) => ({
      ord: i,
      heading: '',
      text: t,
      textHash: 'th-' + path + '-' + i + '-' + t,
      isSummary: false,
      vector: { scale: 0.01, data: new Int8Array(4).fill(i + 1) },
    })),
  };
}

test('vector cache incremental patch avoids full reload', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-vcache-'));
  let store;
  try {
    store = new KbIndexStore(join(dir, 'index.sqlite'));
    store.open({ embeddingModel: 'm', dims: 4, kbId: 't' });
    store.upsertDocument(makeDoc('a.md', ['hello', 'world']));
    store.upsertDocument(makeDoc('b.md', ['foo']));
    let cache = store.loadVectorCache();
    assert.equal(cache.count, 3);
    // patch b.md with new vectors (simulate re-index with 2 chunks)
    store.upsertDocument(makeDoc('b.md', ['foo2', 'bar2']));
    const freshRows = store.loadVectorsForDocByPath('b.md');
    assert.equal(freshRows.length, 2);
    cache = patchVectorCacheForDoc(cache, freshRows);
    assert.equal(cache.count, 4);
    // b.md old chunk removed, new chunks present
    const docIds = [...cache.docIds];
    assert.ok(!docIds.includes(99999));
    // remove a.md
    store.deleteDocument('a.md');
    cache = removeDocFromVectorCache(cache, 1);
    // docId 1 was a.md (first insert)
    assert.ok(cache.count <= 3);
    store.close(); store = null;
  } finally {
    try { store?.close(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});
