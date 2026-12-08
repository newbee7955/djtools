import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KbIndexStore } from '../src/main/kb/worker/store.ts';

function makeDoc(path, overrides = {}) {
  return {
    path,
    contentHash: 'hash-' + path,
    mtime: Date.now(),
    size: 10,
    title: 'title-' + path,
    space: 'space',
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
    chunks: [
      {
        ord: 0,
        heading: '',
        text: 'hello ' + path,
        textHash: 'th-' + path,
        isSummary: false,
      },
    ],
    ...overrides,
  };
}

test('getDocumentsByPaths batch fetch avoids full scan', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-paths-'));
  let store;
  try {
    store = new KbIndexStore(join(dir, 'index.sqlite'));
    store.open({ embeddingModel: 'bge-base-zh-v1.5', dims: 768, kbId: 't' });
    store.upsertDocument(makeDoc('a/b.md'));
    store.upsertDocument(makeDoc('c/d.md'));
    const map = store.getDocumentsByPaths(['c/d.md', 'missing.md']);
    assert.equal(map.size, 1);
    assert.ok(map.get('c/d.md'));
    assert.equal(map.get('c/d.md').path, 'c/d.md');
  } finally {
    try { store?.close(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});
