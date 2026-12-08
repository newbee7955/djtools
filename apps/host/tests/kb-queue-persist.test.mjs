import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KbIndexCoordinator } from '../src/main/kb/worker/watcher.ts';

function makeMd(title) {
  return `---\ntitle: ${title}\nspace: s\ncategory: ''\ntype: knowledge\ntags: []\nprivacy: normal\nstatus: active\nsupersedes: []\nsupersededBy: null\nrelated: []\nsource: { type: file }\ncapturedAt: 2026-01-01T00:00:00.000Z\nupdatedAt: 2026-01-01T00:00:00.000Z\nai: { status: done }\ncontentHash: x\n---\n# ${title}\nbody ${title}\n`;
}

test('queue persists across restart', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'dj-kb-queue-'));
  mkdirSync(join(rootDir, '.kb'), { recursive: true });
  const fakeEmbedder = {
    modelId: 't', dims: 4,
    async embedDocuments(texts) { return texts.map(() => new Float32Array(4).fill(0.5)); },
    async embedQuery() { return new Float32Array(4).fill(0.5); },
    async dispose() {},
  };
  const c1 = new KbIndexCoordinator({ rootDir, embedder: fakeEmbedder, watchEnabled: false });
  mkdirSync(join(rootDir, 's'), { recursive: true });
  writeFileSync(join(rootDir, 's', 'a.md'), makeMd('a'), 'utf8');
  await c1.start({ backgroundScan: false });
  c1.pause();
  // enqueue paused edit task (stays queued) without wait
  void c1.enqueue('s/a.md', 'edit', { wait: false }).catch(() => {});
  await new Promise((r) => setTimeout(r, 700));
  await c1.stop().catch(() => {});
  assert.ok(existsSync(join(rootDir, '.kb', 'index-queue.json')));
  const c2 = new KbIndexCoordinator({ rootDir, embedder: fakeEmbedder, watchEnabled: false });
  await c2.start({ backgroundScan: true });
  await c2.waitForIdle();
  const docs = c2.listDocuments();
  assert.ok(docs.some((d) => d.path === 's/a.md'));
  await c2.stop();
});
