import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KbIndexCoordinator } from '../src/main/kb/worker/watcher.ts';

function makeMd(title) {
  return `---\ntitle: ${title}\nspace: s\ncategory: ''\ntype: knowledge\ntags: []\nprivacy: normal\nstatus: active\nsupersedes: []\nsupersededBy: null\nrelated: []\nsource: { type: file }\ncapturedAt: 2026-01-01T00:00:00.000Z\nupdatedAt: 2026-01-01T00:00:00.000Z\nai: { status: done }\ncontentHash: x\n---\n# ${title}\nbody ${title}\n`;
}

test('index status exposes vector dims and memory bytes', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'dj-kb-idxstat-'));
  const fakeEmbedder = {
    modelId: 't', dims: 16,
    async embedDocuments(texts) { return texts.map(() => new Float32Array(16).fill(0.5)); },
    async embedQuery() { return new Float32Array(16).fill(0.5); },
    async dispose() {},
  };
  const coordinator = new KbIndexCoordinator({ rootDir, embedder: fakeEmbedder, watchEnabled: false });
  try {
    mkdirSync(join(rootDir, 's'), { recursive: true });
    writeFileSync(join(rootDir, 's', 'a.md'), makeMd('a'), 'utf8');
    await coordinator.start();
    await coordinator.waitForIdle();
    const st = coordinator.getStatus();
    assert.equal(st.dims, 16);
    assert.ok(st.vectorCount > 0);
    assert.equal(st.vectorBytes, st.vectorCount * st.dims);
  } finally {
    await coordinator.stop().catch(() => {});
    rmSync(rootDir, { recursive: true, force: true });
  }
});
