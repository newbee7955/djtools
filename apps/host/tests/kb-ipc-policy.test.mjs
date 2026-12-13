import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import {
  permitsPluginFrame,
  requiredCapabilities,
  validatePluginArguments
} from '../src/main/ipc/plugin-policy.ts'

const KB_MANAGEMENT_CHANNELS = [
  'plugin:kb:agent-list',
  'plugin:kb:agent-settings',
  'plugin:kb:agent-choose-root',
  'plugin:kb:agent-scan',
  'plugin:kb:agent-parse',
  'plugin:kb:agent-review',
  'plugin:kb:agent-undo',
  'plugin:kb:agent-publish',
  'plugin:kb:agent-ignore',
  'plugin:kb:agent-cancel',
  'plugin:kb:search',
  'plugin:kb:get-status',
  'plugin:kb:update-config',
  'plugin:kb:select-directory',
  'plugin:kb:open-existing-directory',
  'plugin:kb:list-jobs',
  'plugin:kb:list-pending-entries',
  'plugin:kb:reprocess-entry',
  'plugin:kb:undo-job',
  'plugin:kb:open-entry',
  'plugin:kb:capture-clipboard',
  'plugin:kb:capture-screenshot',
  'plugin:kb:rebuild-index',
  'plugin:kb:pause-index',
  'plugin:kb:resume-index',
  'plugin:kb:download-model',
  'plugin:kb:cancel-model-download',
  'plugin:kb:import-model',
  'plugin:kb:ingest-file',
  'plugin:kb:ask',
  'plugin:kb:cancel-ask',
  'plugin:kb:summarize-search',
  'plugin:kb:list-chats',
  'plugin:kb:get-chat',
  'plugin:kb:rename-chat',
  'plugin:kb:delete-chat',
  'plugin:kb:promote-summary-chat',
  'plugin:kb:mark-superseded',
  'plugin:kb:timeline',
  'plugin:kb:topic-evolution',
  'plugin:kb:list-source-statuses',
  'plugin:kb:sync-source',
  'plugin:kb:sync-sources-batch',
  'plugin:kb:open-source-file',
  'plugin:kb:reveal-source-file',
  'plugin:kb:preview-source-remap',
  'plugin:kb:apply-source-remap',
  'plugin:kb:select-directory-ingest',
  'plugin:kb:scan-directory-ingest',
  'plugin:kb:ingest-directory-batch',
  'plugin:kb:get-taxonomy',
  'plugin:kb:rename-category',
  'plugin:kb:rename-tag',
  'plugin:kb:connector-list',
  'plugin:kb:connector-save',
  'plugin:kb:connector-delete',
  'plugin:kb:connector-test',
  'plugin:kb:connector-remote-spaces',
  'plugin:kb:connector-remote-projects',
  'plugin:kb:connector-import-preview',
  'plugin:kb:connector-import-selected',
  'plugin:kb:connector-import-url',
  'plugin:kb:connector-sync',
  'plugin:kb:connector-sync-entry',
  'plugin:kb:connector-cancel',
  'plugin:kb:connector-status',
  'plugin:kb:connector-full-reconcile',
  'plugin:kb:connector-plan',
  'plugin:kb:connector-execute-plan'
]

const KB_INGEST_CHANNELS = ['plugin:kb:ingest-text', 'plugin:kb:ingest-image']

function makeFrame(pluginId, publisher = 'doujiao-official', capabilities = ['knowledge.base']) {
  const frame = { url: `doujiao-plugin://${pluginId}/index.html` }
  const contents = { mainFrame: frame }
  const plugin = {
    id: pluginId,
    enabled: true,
    manifest: {
      id: pluginId,
      publisher,
      permissions: capabilities.map((capability) => ({ capability }))
    }
  }
  return { event: { sender: contents, senderFrame: frame }, contents, plugin }
}

test('kb management and search channels require knowledge.base only; text/image ingest allow knowledge.base.ingest', () => {
  for (const channel of KB_MANAGEMENT_CHANNELS) {
    assert.deepEqual(requiredCapabilities(channel), ['knowledge.base'], channel)
  }
  for (const channel of KB_INGEST_CHANNELS) {
    assert.deepEqual(requiredCapabilities(channel), ['knowledge.base', 'knowledge.base.ingest'], channel)
  }
})

test('only official knowledge-base plugin is permitted on management/search/file-ingest channels', () => {
  const officialKb = makeFrame('knowledge-base', 'doujiao-official', ['knowledge.base'])
  for (const channel of [...KB_MANAGEMENT_CHANNELS, ...KB_INGEST_CHANNELS]) {
    assert.equal(
      permitsPluginFrame(officialKb.event, officialKb.contents, officialKb.plugin, channel),
      true,
      `official knowledge-base should be allowed on ${channel}`
    )
  }

  // clipboard-history and screen-pin with knowledge.base.ingest are allowed ONLY on ingest-text / ingest-image
  for (const ingestPluginId of ['clipboard-history', 'screen-pin']) {
    const ingestPlugin = makeFrame(ingestPluginId, 'doujiao-official', ['knowledge.base.ingest'])
    for (const channel of KB_INGEST_CHANNELS) {
      assert.equal(
        permitsPluginFrame(ingestPlugin.event, ingestPlugin.contents, ingestPlugin.plugin, channel),
        true,
        `${ingestPluginId} should be allowed on ${channel}`
      )
    }
    for (const channel of KB_MANAGEMENT_CHANNELS) {
      assert.equal(
        permitsPluginFrame(ingestPlugin.event, ingestPlugin.contents, ingestPlugin.plugin, channel),
        false,
        `${ingestPluginId} must be denied on ${channel}`
      )
    }
  }

  // Another official plugin declaring knowledge.base must be rejected
  const otherOfficial = makeFrame('notepad', 'doujiao-official', ['knowledge.base'])
  for (const channel of KB_MANAGEMENT_CHANNELS) {
    assert.equal(
      permitsPluginFrame(otherOfficial.event, otherOfficial.contents, otherOfficial.plugin, channel),
      false,
      `notepad must be denied on ${channel}`
    )
  }

  // Third-party plugin claiming id knowledge-base must be rejected
  const spoofed = makeFrame('knowledge-base', 'third-party', ['knowledge.base'])
  for (const channel of KB_MANAGEMENT_CHANNELS) {
    assert.equal(
      permitsPluginFrame(spoofed.event, spoofed.contents, spoofed.plugin, channel),
      false,
      `spoofed publisher must be denied on ${channel}`
    )
  }

  // Missing publisher claiming id knowledge-base must be rejected
  const missingPub = makeFrame('knowledge-base', '', ['knowledge.base'])
  delete missingPub.plugin.manifest.publisher
  assert.equal(
    permitsPluginFrame(missingPub.event, missingPub.contents, missingPub.plugin, 'plugin:kb:search'),
    false
  )
})

test('plugin:kb:search validates query, limit, and metadata filters strictly', () => {
  assert.doesNotThrow(() =>
    validatePluginArguments('plugin:kb:search', [
      {
        query: 'React 并发渲染',
        limit: 20,
        filters: {
          space: '开发',
          categoryPrefix: '前端/React',
          type: 'knowledge',
          tags: ['React', 'Hooks'],
          dateFrom: '2026-01-01',
          dateTo: '2026-12-31',
          sourceType: 'file',
          privacy: 'normal',
          excludePrivate: true
        }
      }
    ])
  )

  // Empty query (browse mode) with or without filters is valid
  assert.doesNotThrow(() => validatePluginArguments('plugin:kb:search', [{ query: '' }]))
  assert.doesNotThrow(() =>
    validatePluginArguments('plugin:kb:search', [{ query: '', filters: { space: '收件箱' } }])
  )
  assert.doesNotThrow(() =>
    validatePluginArguments('plugin:kb:search', [{ query: 'a'.repeat(500), filters: { type: 'meeting_notes' } }])
  )
  assert.doesNotThrow(() =>
    validatePluginArguments('plugin:kb:search', [{ query: '', filters: { type: 'book-review-2' } }])
  )

  // Non-string, oversized (>500), or NUL-byte query rejected
  assert.throws(() => validatePluginArguments('plugin:kb:search', [{ query: 123 }]))
  assert.throws(() => validatePluginArguments('plugin:kb:search', [{ query: null }]))
  assert.throws(() => validatePluginArguments('plugin:kb:search', [{ query: 'a'.repeat(501) }]))
  assert.throws(() => validatePluginArguments('plugin:kb:search', [{ query: 'bad\0query' }]))

  // Invalid limit rejected
  assert.throws(() => validatePluginArguments('plugin:kb:search', [{ query: 'test', limit: 0 }]))
  assert.throws(() => validatePluginArguments('plugin:kb:search', [{ query: 'test', limit: -1 }]))
  assert.throws(() => validatePluginArguments('plugin:kb:search', [{ query: 'test', limit: 1.5 }]))
  assert.throws(() => validatePluginArguments('plugin:kb:search', [{ query: 'test', limit: 201 }]))
  assert.throws(() => validatePluginArguments('plugin:kb:search', [{ query: 'test', limit: Infinity }]))

  // Malformed filters rejected
  assert.throws(() => validatePluginArguments('plugin:kb:search', [{ query: 'test', filters: 'bad' }]))
  assert.throws(() => validatePluginArguments('plugin:kb:search', [{ query: 'test', filters: [] }]))
  assert.throws(() => validatePluginArguments('plugin:kb:search', [{ query: 'test', filters: { unknownKey: 'x' } }]))
  assert.throws(() => validatePluginArguments('plugin:kb:search', [{ query: 'test', filters: { space: 42 } }]))
  assert.throws(() => validatePluginArguments('plugin:kb:search', [{ query: 'test', filters: { type: 'BadUpper' } }]))
  assert.throws(() => validatePluginArguments('plugin:kb:search', [{ query: 'test', filters: { type: '1bad' } }]))
  assert.throws(() => validatePluginArguments('plugin:kb:search', [{ query: 'test', filters: { type: 'a' } }]))
  assert.throws(() => validatePluginArguments('plugin:kb:search', [{ query: 'test', filters: { type: 'bad/type' } }]))
  assert.throws(() => validatePluginArguments('plugin:kb:search', [{ query: 'test', filters: { type: 'a'.repeat(33) } }]))
  assert.throws(() => validatePluginArguments('plugin:kb:search', [{ query: 'test', filters: { sourceType: 'web' } }]))
  assert.throws(() => validatePluginArguments('plugin:kb:search', [{ query: 'test', filters: { privacy: 'secret' } }]))
  assert.throws(() => validatePluginArguments('plugin:kb:search', [{ query: 'test', filters: { excludePrivate: 'yes' } }]))
  assert.throws(() => validatePluginArguments('plugin:kb:search', [{ query: 'test', filters: { tags: 'react' } }]))
  assert.throws(() => validatePluginArguments('plugin:kb:search', [{ query: 'test', filters: { tags: [123] } }]))
  assert.throws(() => validatePluginArguments('plugin:kb:search', [{ query: 'test', filters: { dateFrom: 'not-a-date' } }]))
  assert.throws(() => validatePluginArguments('plugin:kb:search', [{ query: 'test', filters: { dateFrom: '' } }]))
  assert.throws(() => validatePluginArguments('plugin:kb:search', [{ query: 'test', filters: { dateFrom: '   ' } }]))
  assert.throws(() => validatePluginArguments('plugin:kb:search', [{ query: 'test', filters: { dateTo: '   ' } }]))
  assert.throws(() => validatePluginArguments('plugin:kb:search', [{ query: 'test', filters: { dateTo: 12345 } }]))
})

test('management and entry channels reject malformed arguments, non-string paths, and rootDir overrides', () => {
  // Zero-arg channels
  for (const ch of [
    'plugin:kb:get-status',
    'plugin:kb:select-directory',
    'plugin:kb:open-existing-directory',
    'plugin:kb:list-pending-entries',
    'plugin:kb:capture-clipboard',
    'plugin:kb:capture-screenshot',
    'plugin:kb:rebuild-index',
    'plugin:kb:pause-index',
    'plugin:kb:resume-index',
    'plugin:kb:download-model',
    'plugin:kb:cancel-model-download'
  ]) {
    assert.doesNotThrow(() => validatePluginArguments(ch, []), ch)
    assert.throws(() => validatePluginArguments(ch, ['unexpected']), ch)
  }

  // list-jobs
  assert.doesNotThrow(() => validatePluginArguments('plugin:kb:list-jobs', []))
  assert.doesNotThrow(() => validatePluginArguments('plugin:kb:list-jobs', [50]))
  assert.throws(() => validatePluginArguments('plugin:kb:list-jobs', [0]))
  assert.throws(() => validatePluginArguments('plugin:kb:list-jobs', [501]))
  assert.throws(() => validatePluginArguments('plugin:kb:list-jobs', ['50']))

  // reprocess-entry & open-entry
  assert.doesNotThrow(() => validatePluginArguments('plugin:kb:reprocess-entry', ['收件箱/2026-12-07-test.md']))
  assert.throws(() => validatePluginArguments('plugin:kb:reprocess-entry', [123]))
  assert.throws(() => validatePluginArguments('plugin:kb:reprocess-entry', ['   ']))
  assert.throws(() => validatePluginArguments('plugin:kb:reprocess-entry', ['a'.repeat(1025)]))

  assert.doesNotThrow(() => validatePluginArguments('plugin:kb:open-entry', ['开发/note.md']))
  assert.doesNotThrow(() => validatePluginArguments('plugin:kb:open-entry', ['开发/note.md', '核心结论']))
  assert.throws(() => validatePluginArguments('plugin:kb:open-entry', [null]))
  assert.throws(() => validatePluginArguments('plugin:kb:open-entry', ['']))
  assert.throws(() => validatePluginArguments('plugin:kb:open-entry', ['开发/note.md', 42]))

  // undo-job
  assert.doesNotThrow(() => validatePluginArguments('plugin:kb:undo-job', ['job-abc12345']))
  assert.throws(() => validatePluginArguments('plugin:kb:undo-job', ['../etc/passwd']))
  assert.throws(() => validatePluginArguments('plugin:kb:undo-job', [123]))

  // update-config rejects rootDir, consentedCloudModels, unknown keys, and invalid values
  assert.doesNotThrow(() =>
    validatePluginArguments('plugin:kb:update-config', [
      {
        spaces: [{ name: '开发', defaultPrivacy: 'normal' }],
        aiEnabled: true,
        contextMenuEnabled: false,
        maxAttachmentBytes: 20 * 1024 * 1024,
        fileIngestMode: 'link'
      }
    ])
  )
  assert.doesNotThrow(() => validatePluginArguments('plugin:kb:update-config', [{ fileIngestMode: 'copy' }]))
  assert.throws(() => validatePluginArguments('plugin:kb:update-config', [{ fileIngestMode: 'symlink' }]))
  assert.throws(() => validatePluginArguments('plugin:kb:update-config', [{ fileIngestMode: 123 }]))
  assert.throws(() => validatePluginArguments('plugin:kb:update-config', [{ rootDir: 'C:\\hijack' }]))
  assert.throws(() => validatePluginArguments('plugin:kb:update-config', [{ consentedCloudModels: ['evil'] }]))
  assert.throws(() => validatePluginArguments('plugin:kb:update-config', [{ unknownField: true }]))
  assert.throws(() => validatePluginArguments('plugin:kb:update-config', [{ spaces: [] }]))
  assert.throws(() => validatePluginArguments('plugin:kb:update-config', [{ maxAttachmentBytes: -1 }]))

  // import-model
  assert.doesNotThrow(() => validatePluginArguments('plugin:kb:import-model', []))
  assert.doesNotThrow(() => validatePluginArguments('plugin:kb:import-model', [{ mode: 'zip' }]))
  assert.doesNotThrow(() => validatePluginArguments('plugin:kb:import-model', [{ mode: 'directory' }]))
  assert.throws(() => validatePluginArguments('plugin:kb:import-model', ['C:\\arbitrary\\model.zip']))
  assert.throws(() => validatePluginArguments('plugin:kb:import-model', [{ mode: 'tarball' }]))
})

test('M5 RAG, chat, relations, timeline, and source-sync channels validate arguments strictly', () => {
  const validUuid = '123e4567-e89b-12d3-a456-426614174000'

  // Zero-arg M5 channels
  for (const ch of ['plugin:kb:list-chats', 'plugin:kb:list-source-statuses']) {
    assert.doesNotThrow(() => validatePluginArguments(ch, []), ch)
    assert.throws(() => validatePluginArguments(ch, ['extra']), ch)
  }

  // plugin:kb:ask
  assert.doesNotThrow(() =>
    validatePluginArguments('plugin:kb:ask', [
      {
        requestId: 'req_abc-1234',
        sessionId: validUuid,
        question: 'React 并发更新如何取消？',
        scope: { space: '开发', categoryPrefix: '前端/React' }
      }
    ])
  )
  assert.doesNotThrow(() => validatePluginArguments('plugin:kb:ask', [{ question: '简单提问' }]))
  assert.throws(() => validatePluginArguments('plugin:kb:ask', [{ question: '   ' }]))
  assert.throws(() => validatePluginArguments('plugin:kb:ask', [{ question: 123 }]))
  assert.throws(() => validatePluginArguments('plugin:kb:ask', [{ question: 'ok', requestId: '../bad' }]))
  assert.throws(() => validatePluginArguments('plugin:kb:ask', [{ question: 'ok', requestId: 'ab' }]))
  assert.throws(() => validatePluginArguments('plugin:kb:ask', [{ question: 'ok', sessionId: 'not-a-uuid' }]))
  assert.throws(() => validatePluginArguments('plugin:kb:ask', [{ question: 'ok', scope: { unknown: 'x' } }]))
  assert.throws(() => validatePluginArguments('plugin:kb:ask', [{ question: 'ok', extraField: true }]))

  // plugin:kb:cancel-ask
  assert.doesNotThrow(() => validatePluginArguments('plugin:kb:cancel-ask', ['req_abc-1234']))
  assert.throws(() => validatePluginArguments('plugin:kb:cancel-ask', ['']))
  assert.throws(() => validatePluginArguments('plugin:kb:cancel-ask', ['../bad']))
  assert.throws(() => validatePluginArguments('plugin:kb:cancel-ask', [1234]))

  // plugin:kb:summarize-search
  assert.doesNotThrow(() =>
    validatePluginArguments('plugin:kb:summarize-search', [
      {
        requestId: 'sum_001',
        query: 'SQLite FTS5',
        hitPaths: ['开发/sqlite.md'],
        filters: { space: '开发', excludePrivate: true }
      }
    ])
  )
  assert.throws(() => validatePluginArguments('plugin:kb:summarize-search', [{ query: '' }]))
  assert.throws(() => validatePluginArguments('plugin:kb:summarize-search', [{ query: 'ok', requestId: '!!bad!!' }]))
  assert.throws(() => validatePluginArguments('plugin:kb:summarize-search', [{ query: 'ok', hitPaths: [123] }]))
  assert.throws(() => validatePluginArguments('plugin:kb:summarize-search', [{ query: 'ok', filters: { bad: 1 } }]))

  // plugin:kb:get-chat, delete-chat, rename-chat
  assert.doesNotThrow(() => validatePluginArguments('plugin:kb:get-chat', [validUuid]))
  assert.throws(() => validatePluginArguments('plugin:kb:get-chat', ['../secret']))
  assert.throws(() => validatePluginArguments('plugin:kb:get-chat', [123]))

  assert.doesNotThrow(() => validatePluginArguments('plugin:kb:delete-chat', [validUuid]))
  assert.throws(() => validatePluginArguments('plugin:kb:delete-chat', ['invalid-id']))

  assert.doesNotThrow(() => validatePluginArguments('plugin:kb:rename-chat', [validUuid, '新的对话标题']))
  assert.throws(() => validatePluginArguments('plugin:kb:rename-chat', ['bad-id', '标题']))
  assert.throws(() => validatePluginArguments('plugin:kb:rename-chat', [validUuid, '   ']))
  assert.throws(() => validatePluginArguments('plugin:kb:rename-chat', [validUuid, 123]))

  // plugin:kb:promote-summary-chat
  assert.doesNotThrow(() =>
    validatePluginArguments('plugin:kb:promote-summary-chat', [
      {
        query: 'RAG 架构',
        answer: '基于本地 SQLite 混合检索 [1]。',
        citations: [
          {
            index: 1,
            path: '开发/rag.md',
            title: 'RAG 设计',
            space: '开发',
            category: 'AI',
            status: 'active',
            capturedAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-02T00:00:00.000Z'
          }
        ],
        usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
        model: 'gpt-4o-mini',
        scope: { space: '开发' }
      }
    ])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:promote-summary-chat', [{ query: '', answer: 'a', citations: [] }])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:promote-summary-chat', [{ query: 'q', answer: 'a', citations: 'bad' }])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:promote-summary-chat', [
      { query: 'q', answer: 'a', citations: [{ index: 0, path: 'a.md' }] }
    ])
  )

  // plugin:kb:mark-superseded
  assert.doesNotThrow(() => validatePluginArguments('plugin:kb:mark-superseded', ['开发/old.md', '开发/new.md']))
  assert.throws(() => validatePluginArguments('plugin:kb:mark-superseded', ['', '开发/new.md']))
  assert.throws(() => validatePluginArguments('plugin:kb:mark-superseded', ['开发/old.md', 42]))
  assert.throws(() => validatePluginArguments('plugin:kb:mark-superseded', ['开发/old.md']))

  // plugin:kb:timeline
  assert.doesNotThrow(() => validatePluginArguments('plugin:kb:timeline', []))
  assert.doesNotThrow(() =>
    validatePluginArguments('plugin:kb:timeline', [
      { space: '开发', type: 'knowledge', dateFrom: '2026-01-01', dateTo: '2026-12-31', excludePrivate: true, limit: 50, offset: 0 }
    ])
  )
  assert.doesNotThrow(() => validatePluginArguments('plugin:kb:timeline', [{ type: 'meeting_notes' }]))
  assert.throws(() => validatePluginArguments('plugin:kb:timeline', [{ limit: 0 }]))
  assert.throws(() => validatePluginArguments('plugin:kb:timeline', [{ offset: -1 }]))
  assert.throws(() => validatePluginArguments('plugin:kb:timeline', [{ type: 'Invalid Type!' }]))
  assert.throws(() => validatePluginArguments('plugin:kb:timeline', [{ type: '1bad' }]))
  assert.throws(() => validatePluginArguments('plugin:kb:timeline', [{ type: 'x' }]))
  assert.throws(() => validatePluginArguments('plugin:kb:timeline', [{ extra: true }]))

  // plugin:kb:topic-evolution, open-source-file, reveal-source-file
  for (const ch of ['plugin:kb:topic-evolution', 'plugin:kb:open-source-file', 'plugin:kb:reveal-source-file']) {
    assert.doesNotThrow(() => validatePluginArguments(ch, ['开发/note.md']), ch)
    assert.throws(() => validatePluginArguments(ch, ['']), ch)
    assert.throws(() => validatePluginArguments(ch, ['   ']), ch)
    assert.throws(() => validatePluginArguments(ch, [123]), ch)
    assert.throws(() => validatePluginArguments(ch, ['a\0b.md']), ch)
  }

  // plugin:kb:sync-source & sync-sources-batch
  assert.doesNotThrow(() => validatePluginArguments('plugin:kb:sync-source', ['开发/file.md']))
  assert.doesNotThrow(() => validatePluginArguments('plugin:kb:sync-source', ['开发/file.md', { reprocessAi: true }]))
  assert.throws(() => validatePluginArguments('plugin:kb:sync-source', [123]))
  assert.throws(() => validatePluginArguments('plugin:kb:sync-source', ['开发/file.md', { reprocessAi: 'yes' }]))
  assert.throws(() => validatePluginArguments('plugin:kb:sync-source', ['开发/file.md', { badKey: true }]))

  assert.doesNotThrow(() => validatePluginArguments('plugin:kb:sync-sources-batch', [['开发/a.md', '开发/b.md']]))
  assert.doesNotThrow(() =>
    validatePluginArguments('plugin:kb:sync-sources-batch', [['开发/a.md'], { reprocessAi: false }])
  )
  assert.throws(() => validatePluginArguments('plugin:kb:sync-sources-batch', [[]]))
  assert.throws(() => validatePluginArguments('plugin:kb:sync-sources-batch', [['   ']]))
  assert.throws(() => validatePluginArguments('plugin:kb:sync-sources-batch', ['开发/a.md']))
  assert.throws(() =>
    validatePluginArguments('plugin:kb:sync-sources-batch', [['开发/a.md'], { reprocessAi: 1 }])
  )
})

test('M6 source remap channels validate arguments strictly', () => {
  // preview-source-remap takes zero arguments (always driven by native folder dialog)
  assert.doesNotThrow(() => validatePluginArguments('plugin:kb:preview-source-remap', []))
  assert.throws(() => validatePluginArguments('plugin:kb:preview-source-remap', ['C:\\Users\\Admin']))
  assert.throws(() => validatePluginArguments('plugin:kb:preview-source-remap', [{ searchRoot: 'C:\\' }]))

  // apply-source-remap validates mappings array strictly
  assert.doesNotThrow(() =>
    validatePluginArguments('plugin:kb:apply-source-remap', [
      [{ relativePath: '工作/项目/a.md', newSourcePath: 'D:\\docs\\moved\\a.txt' }]
    ])
  )
  assert.throws(() => validatePluginArguments('plugin:kb:apply-source-remap', [[]]))
  assert.throws(() => validatePluginArguments('plugin:kb:apply-source-remap', ['not-array']))
  assert.throws(() => validatePluginArguments('plugin:kb:apply-source-remap', [[null]]))
  assert.throws(() => validatePluginArguments('plugin:kb:apply-source-remap', [[['a', 'b']]]))
  assert.throws(() =>
    validatePluginArguments('plugin:kb:apply-source-remap', [
      [{ relativePath: '工作/a.md', newSourcePath: 'D:\\a.txt', extra: 1 }]
    ])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:apply-source-remap', [
      [{ relativePath: '   ', newSourcePath: 'D:\\a.txt' }]
    ])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:apply-source-remap', [
      [{ relativePath: 'a'.repeat(301), newSourcePath: 'D:\\a.txt' }]
    ])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:apply-source-remap', [
      [{ relativePath: '工作/a\0.md', newSourcePath: 'D:\\a.txt' }]
    ])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:apply-source-remap', [
      [{ relativePath: '工作/a.md', newSourcePath: '' }]
    ])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:apply-source-remap', [
      [{ relativePath: '工作/a.md', newSourcePath: 'D:\\' + 'x'.repeat(498) }]
    ])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:apply-source-remap', [
      [{ relativePath: '工作/a.md', newSourcePath: 'D:\\bad\0.txt' }]
    ])
  )
  const oversized = Array.from({ length: 501 }, (_, i) => ({
    relativePath: `工作/doc-${i}.md`,
    newSourcePath: `D:\\docs\\doc-${i}.txt`
  }))
  assert.throws(() => validatePluginArguments('plugin:kb:apply-source-remap', [oversized]))
})

test('M6.1 directory ingest channels validate arguments strictly', () => {
  // select-directory-ingest takes 0 arguments
  assert.doesNotThrow(() => validatePluginArguments('plugin:kb:select-directory-ingest', []))
  assert.throws(() => validatePluginArguments('plugin:kb:select-directory-ingest', ['D:\\docs']))
  assert.throws(() => validatePluginArguments('plugin:kb:select-directory-ingest', [{}]))

  // scan-directory-ingest takes 1 non-empty string dirPath (1..500, no NUL/control chars)
  assert.doesNotThrow(() => validatePluginArguments('plugin:kb:scan-directory-ingest', ['D:\\docs\\notes']))
  assert.doesNotThrow(() => validatePluginArguments('plugin:kb:scan-directory-ingest', ['D:\\' + 'a'.repeat(497)]))
  assert.throws(() => validatePluginArguments('plugin:kb:scan-directory-ingest', []))
  assert.throws(() => validatePluginArguments('plugin:kb:scan-directory-ingest', [123]))
  assert.throws(() => validatePluginArguments('plugin:kb:scan-directory-ingest', [null]))
  assert.throws(() => validatePluginArguments('plugin:kb:scan-directory-ingest', ['']))
  assert.throws(() => validatePluginArguments('plugin:kb:scan-directory-ingest', ['   ']))
  assert.throws(() => validatePluginArguments('plugin:kb:scan-directory-ingest', ['D:\\' + 'a'.repeat(498)]))
  assert.throws(() => validatePluginArguments('plugin:kb:scan-directory-ingest', ['D:\\docs\0bad']))
  assert.throws(() => validatePluginArguments('plugin:kb:scan-directory-ingest', ['D:\\docs\nbad']))
  assert.throws(() => validatePluginArguments('plugin:kb:scan-directory-ingest', ['D:\\docs\x1fbad']))
  assert.throws(() => validatePluginArguments('plugin:kb:scan-directory-ingest', ['D:\\docs', 'extra']))

  // ingest-directory-batch validates object fields, array length 1..200, path lengths, mode, extra keys
  assert.doesNotThrow(() =>
    validatePluginArguments('plugin:kb:ingest-directory-batch', [
      {
        dirPath: 'D:\\docs\\notes',
        filePaths: ['D:\\docs\\notes\\a.md', 'D:\\docs\\notes\\b.png'],
        preferredSpace: '工作',
        fileIngestMode: 'link',
        skipDuplicates: true
      }
    ])
  )
  assert.doesNotThrow(() =>
    validatePluginArguments('plugin:kb:ingest-directory-batch', [
      {
        dirPath: 'D:\\docs\\notes',
        filePaths: ['D:\\docs\\notes\\a.md'],
        fileIngestMode: 'copy',
        skipDuplicates: false
      }
    ])
  )

  // Invalid dirPath
  assert.throws(() =>
    validatePluginArguments('plugin:kb:ingest-directory-batch', [{ dirPath: 123, filePaths: ['D:\\a.md'] }])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:ingest-directory-batch', [{ dirPath: '   ', filePaths: ['D:\\a.md'] }])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:ingest-directory-batch', [
      { dirPath: 'D:\\' + 'x'.repeat(498), filePaths: ['D:\\a.md'] }
    ])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:ingest-directory-batch', [{ dirPath: 'D:\\bad\0dir', filePaths: ['D:\\a.md'] }])
  )

  // Invalid filePaths (empty, > 200, non-array, invalid element)
  assert.throws(() =>
    validatePluginArguments('plugin:kb:ingest-directory-batch', [{ dirPath: 'D:\\docs', filePaths: [] }])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:ingest-directory-batch', [{ dirPath: 'D:\\docs', filePaths: 'D:\\docs\\a.md' }])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:ingest-directory-batch', [{ dirPath: 'D:\\docs', filePaths: [123] }])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:ingest-directory-batch', [{ dirPath: 'D:\\docs', filePaths: ['   '] }])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:ingest-directory-batch', [
      { dirPath: 'D:\\docs', filePaths: ['D:\\docs\\' + 'x'.repeat(493)] }
    ])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:ingest-directory-batch', [
      { dirPath: 'D:\\docs', filePaths: ['D:\\docs\\bad\r\n.md'] }
    ])
  )
  const tooManyFiles = Array.from({ length: 201 }, (_, i) => `D:\\docs\\file-${i}.md`)
  assert.throws(() =>
    validatePluginArguments('plugin:kb:ingest-directory-batch', [{ dirPath: 'D:\\docs', filePaths: tooManyFiles }])
  )

  // Invalid optional fields & extra keys
  assert.throws(() =>
    validatePluginArguments('plugin:kb:ingest-directory-batch', [
      { dirPath: 'D:\\docs', filePaths: ['D:\\docs\\a.md'], preferredSpace: '' }
    ])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:ingest-directory-batch', [
      { dirPath: 'D:\\docs', filePaths: ['D:\\docs\\a.md'], preferredSpace: 'a'.repeat(41) }
    ])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:ingest-directory-batch', [
      { dirPath: 'D:\\docs', filePaths: ['D:\\docs\\a.md'], preferredSpace: '工作\x00' }
    ])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:ingest-directory-batch', [
      { dirPath: 'D:\\docs', filePaths: ['D:\\docs\\a.md'], fileIngestMode: 'symlink' }
    ])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:ingest-directory-batch', [
      { dirPath: 'D:\\docs', filePaths: ['D:\\docs\\a.md'], skipDuplicates: 'true' }
    ])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:ingest-directory-batch', [
      { dirPath: 'D:\\docs', filePaths: ['D:\\docs\\a.md'], extraKey: true }
    ])
  )
})

test('taxonomy, organize, and update-config.entryTypes validate arguments strictly', () => {
  // get-taxonomy takes 0 arguments
  assert.doesNotThrow(() => validatePluginArguments('plugin:kb:get-taxonomy', []))
  assert.throws(() => validatePluginArguments('plugin:kb:get-taxonomy', ['unexpected']))
  assert.throws(() => validatePluginArguments('plugin:kb:get-taxonomy', [{}]))

  // rename-category
  assert.doesNotThrow(() =>
    validatePluginArguments('plugin:kb:rename-category', [
      { space: '开发', fromCategory: '前端/React', toCategory: '前端/React19' }
    ])
  )
  assert.doesNotThrow(() =>
    validatePluginArguments('plugin:kb:rename-category', [
      { space: '开发', fromCategory: '旧分类', toCategory: '' }
    ])
  )
  assert.throws(() => validatePluginArguments('plugin:kb:rename-category', []))
  assert.throws(() => validatePluginArguments('plugin:kb:rename-category', ['开发']))
  assert.throws(() =>
    validatePluginArguments('plugin:kb:rename-category', [
      { space: '', fromCategory: 'a', toCategory: 'b' }
    ])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:rename-category', [
      { space: 'a'.repeat(41), fromCategory: 'a', toCategory: 'b' }
    ])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:rename-category', [
      { space: '开发\x00', fromCategory: 'a', toCategory: 'b' }
    ])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:rename-category', [
      { space: '开发', fromCategory: '   ', toCategory: 'b' }
    ])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:rename-category', [
      { space: '开发', fromCategory: 'a'.repeat(161), toCategory: 'b' }
    ])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:rename-category', [
      { space: '开发', fromCategory: 'a\nb', toCategory: 'b' }
    ])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:rename-category', [
      { space: '开发', fromCategory: 'a', toCategory: 'b'.repeat(161) }
    ])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:rename-category', [
      { space: '开发', fromCategory: 'a', toCategory: 'b\x1f' }
    ])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:rename-category', [
      { space: '开发', fromCategory: 'a', toCategory: 123 }
    ])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:rename-category', [
      { space: '开发', fromCategory: 'a', toCategory: 'b', extra: true }
    ])
  )

  // rename-tag
  assert.doesNotThrow(() =>
    validatePluginArguments('plugin:kb:rename-tag', [{ fromTag: 'react', toTag: 'React' }])
  )
  assert.doesNotThrow(() =>
    validatePluginArguments('plugin:kb:rename-tag', [{ fromTag: 'obsolete', toTag: '' }])
  )
  assert.throws(() => validatePluginArguments('plugin:kb:rename-tag', []))
  assert.throws(() =>
    validatePluginArguments('plugin:kb:rename-tag', [{ fromTag: '', toTag: 'new' }])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:rename-tag', [{ fromTag: 'a'.repeat(51), toTag: 'new' }])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:rename-tag', [{ fromTag: 'bad\0tag', toTag: 'new' }])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:rename-tag', [{ fromTag: 'old', toTag: 'b'.repeat(51) }])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:rename-tag', [{ fromTag: 'old', toTag: 'bad\ntag' }])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:rename-tag', [{ fromTag: 'old', toTag: null }])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:rename-tag', [{ fromTag: 'old', toTag: 'new', extra: 1 }])
  )

  // update-config entryTypes
  const validEntryType = {
    id: 'meeting_notes',
    label: '会议纪要',
    description: '记录参会人、结论与待办',
    builtin: false,
    fields: [
      { key: 'attendees', label: '参会人', kind: 'list' },
      { key: 'summary', label: '会议结论', kind: 'text' }
    ]
  }
  assert.doesNotThrow(() =>
    validatePluginArguments('plugin:kb:update-config', [
      {
        entryTypes: [
          {
            id: 'knowledge',
            label: '知识笔记',
            builtin: true,
            fields: [{ key: 'keyPoints', label: '要点', kind: 'list' }]
          },
          validEntryType
        ]
      }
    ])
  )
  assert.throws(() => validatePluginArguments('plugin:kb:update-config', [{ entryTypes: [] }]))
  assert.throws(() => validatePluginArguments('plugin:kb:update-config', [{ entryTypes: 'bad' }]))
  const tooManyTypes = Array.from({ length: 31 }, (_, i) => ({
    id: `custom_${i}`,
    label: `类型${i}`,
    fields: [{ key: 'body', label: '内容', kind: 'text' }]
  }))
  assert.throws(() => validatePluginArguments('plugin:kb:update-config', [{ entryTypes: tooManyTypes }]))
  assert.throws(() =>
    validatePluginArguments('plugin:kb:update-config', [
      { entryTypes: [{ ...validEntryType, id: 'BadUpper' }] }
    ])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:update-config', [
      { entryTypes: [validEntryType, validEntryType] }
    ])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:update-config', [
      { entryTypes: [{ ...validEntryType, label: '' }] }
    ])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:update-config', [
      { entryTypes: [{ ...validEntryType, label: 'a'.repeat(25) }] }
    ])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:update-config', [
      { entryTypes: [{ ...validEntryType, description: 'a'.repeat(121) }] }
    ])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:update-config', [
      { entryTypes: [{ ...validEntryType, builtin: 'yes' }] }
    ])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:update-config', [
      { entryTypes: [{ ...validEntryType, unknownKey: 1 }] }
    ])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:update-config', [
      { entryTypes: [{ ...validEntryType, fields: [] }] }
    ])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:update-config', [
      {
        entryTypes: [
          {
            ...validEntryType,
            fields: Array.from({ length: 9 }, (_, i) => ({ key: `f${i}`, label: `字段${i}`, kind: 'text' }))
          }
        ]
      }
    ])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:update-config', [
      {
        entryTypes: [
          { ...validEntryType, fields: [{ key: '1invalid', label: '字段', kind: 'text' }] }
        ]
      }
    ])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:update-config', [
      {
        entryTypes: [
          {
            ...validEntryType,
            fields: [
              { key: 'dup', label: '字段1', kind: 'text' },
              { key: 'dup', label: '字段2', kind: 'list' }
            ]
          }
        ]
      }
    ])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:update-config', [
      {
        entryTypes: [
          { ...validEntryType, fields: [{ key: 'ok', label: '字段', kind: 'number' }] }
        ]
      }
    ])
  )
  assert.throws(() =>
    validatePluginArguments('plugin:kb:update-config', [
      {
        entryTypes: [
          { ...validEntryType, fields: [{ key: 'ok', label: '字段', kind: 'text', extra: true }] }
        ]
      }
    ])
  )
})

test('every plugin:kb:* channel in bridge.ts and preload/plugin.ts is registered in policy', async () => {
  const [bridgeSrc, preloadSrc] = await Promise.all([
    readFile(new URL('../src/main/ipc/bridge.ts', import.meta.url), 'utf8'),
    readFile(new URL('../src/preload/plugin.ts', import.meta.url), 'utf8')
  ])

  const bridgeChannels = [...bridgeSrc.matchAll(/handle\(\s*'(plugin:kb:[^']+)'/g)].map((m) => m[1])
  assert.ok(bridgeChannels.length >= 45, `expected >= 45 kb channels in bridge.ts, got ${bridgeChannels.length}`)

  const allKnown = new Set([...KB_MANAGEMENT_CHANNELS, ...KB_INGEST_CHANNELS])
  for (const ch of bridgeChannels) {
    assert.ok(allKnown.has(ch), `bridge channel ${ch} must be listed in KB_MANAGEMENT_CHANNELS or KB_INGEST_CHANNELS`)
    assert.ok(requiredCapabilities(ch).length > 0, `missing capability policy for ${ch}`)
    assert.ok(preloadSrc.includes(`'${ch}'`), `missing preload invocation for ${ch}`)
  }
  assert.ok(preloadSrc.includes("'plugin:kb:progress'"), 'missing preload listener for plugin:kb:progress')
})
