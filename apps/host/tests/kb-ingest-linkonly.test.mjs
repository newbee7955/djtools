import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync, rmSync, statSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename, sep } from 'node:path';
import { KbConfigStore, initKbDirectory } from '../src/main/kb/kb-config.ts';
import { KbJobManager } from '../src/main/kb/jobs.ts';
import { KbIngestPipeline } from '../src/main/kb/kb-ingest-pipeline.ts';
import { parseEntryMarkdown } from '../src/main/kb/entry-writer.ts';

function makePipeline(cfg, jobs, cardsSeen) {
  return new KbIngestPipeline({
    configStore: cfg,
    jobManager: jobs,
    ai: {
      chat: async () => {
        throw new Error('AI should not be called for link-only fallback');
      },
      hasVisionProvider: () => false,
      ensureCloudConsent: async () => true,
    },
    confirmCard: async (payload) => {
      cardsSeen.push(payload);
      return { jobId: payload.jobId, action: 'save' };
    },
    onEntryWritten: () => {},
  });
}

test('ingestFile falls back to link-only entry for unsupported format instead of throwing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-linkonly-'));
  try {
    const root = join(dir, 'kb');
    const cfg = new KbConfigStore({ configPath: join(dir, 'cfg.json'), defaultRootDir: root });
    await cfg.init();
    await initKbDirectory(root, cfg.getConfig().spaces);

    const jobs = new KbJobManager(root, { trashItem: async () => {} });
    const cardsSeen = [];
    const pipeline = makePipeline(cfg, jobs, cardsSeen);

    // Old .ppt is unsupported (only .pptx), small file triggers same fallback branch as >100MB
    const pptPath = join(dir, 'deck.ppt');
    writeFileSync(pptPath, Buffer.alloc(1024, 7));

    const job = await pipeline.ingestFile(pptPath);
    assert.equal(job.state, 'written');
    assert.ok(job.writtenPath);
    assert.equal(cardsSeen.length, 1);

    const entryAbs = join(root, job.writtenPath.replace(/\//g, sep));
    assert.ok(existsSync(entryAbs));
    const md = readFileSync(entryAbs, 'utf8');
    const { frontMatter, body } = parseEntryMarkdown(md);
    assert.equal(frontMatter.source.type, 'file');
    assert.equal(frontMatter.source.mode, 'link');
    assert.equal(frontMatter.source.name, 'deck.ppt');
    // No attachment copied for link-only
    assert.ok(!frontMatter.attachment);
    // Placeholder note preserved in body
    assert.ok(body.includes('未解析') || body.includes('仅记录引用'));
    void basename;
    void statSync;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
