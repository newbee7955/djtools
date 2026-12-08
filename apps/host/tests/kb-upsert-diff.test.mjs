import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KbIndexStore } from '../src/main/kb/worker/store.ts';

function docWithTexts(path, texts) {
  return {
    path,
    contentHash: 'h-' + texts.join('|'),
    mtime: Date.now(),
    size: 10,
    title: 't',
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
      heading: 'h' + i,
      text: t,
      textHash: 'th-' + t,
      isSummary: false,
      vector: { scale: 0.01, data: new Int8Array(4).fill(i + 1) },
    })),
  };
}

test('upsert diff reuses unchanged chunk ids', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-diff-'));
  let store;
  try {
    store = new KbIndexStore(join(dir, 'index.sqlite'));
    store.open({ embeddingModel: 'm', dims: 4, kbId: 't' });
    store.upsertDocument(docWithTexts('a.md', ['alpha', 'beta', 'gamma']));
    const before = store.getChunksByDocAndOrds([{ docId: 1, ords: [0, 1, 2] }]);
    assert.equal(before.length, 3);
    const beforeIds = new Map(before.map((c) => [c.text, c.id]));
    // update middle chunk only
    store.upsertDocument(docWithTexts('a.md', ['alpha', 'BETA2', 'gamma']));
    const after = store.getChunksByDocAndOrds([{ docId: 1, ords: [0, 1, 2] }]);
    assert.equal(after.length, 3);
    const afterByText = new Map(after.map((c) => [c.text, c.id]));
    assert.equal(afterByText.get('alpha'), beforeIds.get('alpha'));
    assert.equal(afterByText.get('gamma'), beforeIds.get('gamma'));
    assert.notEqual(afterByText.get('BETA2'), beforeIds.get('beta'));
    store.close(); store = null;
  } finally {
    try { store?.close(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});
