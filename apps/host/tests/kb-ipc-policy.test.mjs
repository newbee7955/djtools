import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import {
  permitsPluginFrame,
  requiredCapabilities,
  validatePluginArguments
} from '../src/main/ipc/plugin-policy.ts'

const KB_MANAGEMENT_CHANNELS = [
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
  'plugin:kb:ingest-file'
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

  // Empty query with filters is valid
  assert.doesNotThrow(() =>
    validatePluginArguments('plugin:kb:search', [{ query: '', filters: { space: '收件箱' } }])
  )

  // Non-string or oversized query rejected
  assert.throws(() => validatePluginArguments('plugin:kb:search', [{ query: 123 }]))
  assert.throws(() => validatePluginArguments('plugin:kb:search', [{ query: null }]))
  assert.throws(() => validatePluginArguments('plugin:kb:search', [{ query: 'a'.repeat(2001) }]))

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
  assert.throws(() => validatePluginArguments('plugin:kb:search', [{ query: 'test', filters: { type: 'invalid' } }]))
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
        maxAttachmentBytes: 20 * 1024 * 1024
      }
    ])
  )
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

test('every plugin:kb:* channel in bridge.ts and preload/plugin.ts is registered in policy', async () => {
  const [bridgeSrc, preloadSrc] = await Promise.all([
    readFile(new URL('../src/main/ipc/bridge.ts', import.meta.url), 'utf8'),
    readFile(new URL('../src/preload/plugin.ts', import.meta.url), 'utf8')
  ])

  const bridgeChannels = [...bridgeSrc.matchAll(/handle\(\s*'(plugin:kb:[^']+)'/g)].map((m) => m[1])
  assert.ok(bridgeChannels.length >= 21, `expected >= 21 kb channels in bridge.ts, got ${bridgeChannels.length}`)

  for (const ch of bridgeChannels) {
    assert.ok(requiredCapabilities(ch).length > 0, `missing capability policy for ${ch}`)
    assert.ok(preloadSrc.includes(`'${ch}'`), `missing preload invocation for ${ch}`)
  }
  assert.ok(preloadSrc.includes("'plugin:kb:progress'"), 'missing preload listener for plugin:kb:progress')
})
