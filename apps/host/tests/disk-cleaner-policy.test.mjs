import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { permitsPluginFrame, requiredCapabilities, validatePluginArguments } from '../src/main/ipc/plugin-policy.ts'
import { validateElevatedActionIds, buildElevatedPowerShellScript } from '../src/main/services/disk-cleaner/elevated.ts'
import { ScanSessionStore, SCAN_SESSION_TTL_MS } from '../src/main/services/disk-cleaner/session-store.ts'

const DISK_CHANNELS = [
  'plugin:disk-cleaner:get-drive-overview',
  'plugin:disk-cleaner:start-scan',
  'plugin:disk-cleaner:cancel-scan',
  'plugin:disk-cleaner:clean-items',
  'plugin:disk-cleaner:clean-elevated',
  'plugin:disk-cleaner:list-migration-candidates',
  'plugin:disk-cleaner:run-migration',
  'plugin:disk-cleaner:rollback-migration',
  'plugin:disk-cleaner:cleanup-migration-backup',
  'plugin:disk-cleaner:open-in-explorer',
  'plugin:disk-cleaner:open-system-setting',
  'plugin:disk-cleaner:get-history',
  'plugin:disk-cleaner:get-recovery-notices',
]

function makeFrame(pluginId, publisher = 'doujiao-official', capabilities = ['disk.clean']) {
  const frame = { url: `doujiao-plugin://${pluginId}/index.html` }
  const contents = { mainFrame: frame }
  const plugin = {
    id: pluginId,
    enabled: true,
    manifest: {
      id: pluginId,
      publisher,
      permissions: capabilities.map((capability) => ({ capability })),
    },
  }
  return { event: { sender: contents, senderFrame: frame }, contents, plugin }
}

test('all disk-cleaner channels require disk.clean capability', () => {
  for (const channel of DISK_CHANNELS) {
    assert.deepEqual(requiredCapabilities(channel), ['disk.clean'], channel)
  }
})

test('only official disk-cleaner plugin is permitted to invoke disk-cleaner IPC', () => {
  const official = makeFrame('disk-cleaner', 'doujiao-official', ['disk.clean'])
  for (const channel of DISK_CHANNELS) {
    assert.equal(
      permitsPluginFrame(official.event, official.contents, official.plugin, channel),
      true,
      `official should be allowed on ${channel}`,
    )
  }

  // Another plugin declaring disk.clean must be rejected
  const other = makeFrame('notepad', 'doujiao-official', ['disk.clean'])
  assert.equal(
    permitsPluginFrame(other.event, other.contents, other.plugin, 'plugin:disk-cleaner:clean-items'),
    false,
  )

  // Unofficial publisher claiming id disk-cleaner must be rejected
  const spoofed = makeFrame('disk-cleaner', 'third-party', ['disk.clean'])
  assert.equal(
    permitsPluginFrame(spoofed.event, spoofed.contents, spoofed.plugin, 'plugin:disk-cleaner:clean-items'),
    false,
  )

  // Missing publisher must be rejected
  const missingPub = makeFrame('disk-cleaner', '', ['disk.clean'])
  delete missingPub.plugin.manifest.publisher
  assert.equal(
    permitsPluginFrame(missingPub.event, missingPub.contents, missingPub.plugin, 'plugin:disk-cleaner:clean-items'),
    false,
  )
})

test('disk-cleaner IPC argument shapes reject invalid payloads', () => {
  // Valid calls
  assert.doesNotThrow(() => validatePluginArguments('plugin:disk-cleaner:get-drive-overview', []))
  assert.doesNotThrow(() => validatePluginArguments('plugin:disk-cleaner:start-scan', [{ minFileBytes: 100 * 1024 * 1024 }]))
  assert.doesNotThrow(() => validatePluginArguments('plugin:disk-cleaner:start-scan', []))
  assert.doesNotThrow(() => validatePluginArguments('plugin:disk-cleaner:clean-items', [{ ruleIds: ['system.temp'] }]))
  assert.doesNotThrow(() => validatePluginArguments('plugin:disk-cleaner:clean-elevated', [{ actionIds: ['windows-temp'] }]))
  assert.doesNotThrow(() => validatePluginArguments('plugin:disk-cleaner:run-migration', [{ candidateId: 'dev.maven', targetDrive: 'D:' }]))
  assert.doesNotThrow(() => validatePluginArguments('plugin:disk-cleaner:open-in-explorer', [{ ruleId: 'system.temp' }]))
  assert.doesNotThrow(() => validatePluginArguments('plugin:disk-cleaner:open-system-setting', [{ target: 'ms-settings:storagesense' }]))

  // Raw path strings instead of structured objects must be rejected
  assert.throws(() => validatePluginArguments('plugin:disk-cleaner:clean-items', ['C:\\Windows\\System32']))
  assert.throws(() => validatePluginArguments('plugin:disk-cleaner:open-in-explorer', ['C:\\Users']))
  assert.throws(() => validatePluginArguments('plugin:disk-cleaner:clean-elevated', ['rm -rf /']))
  assert.throws(() => validatePluginArguments('plugin:disk-cleaner:get-drive-overview', ['extra']))
})

test('every channel registered in disk-cleaner/ipc.ts is covered by plugin-policy', async () => {
  const src = await readFile(new URL('../src/main/services/disk-cleaner/ipc.ts', import.meta.url), 'utf8')
  const channels = [...src.matchAll(/pluginHandler\(\s*'(plugin:disk-cleaner:[^']+)'/g)].map((m) => m[1])
  assert.ok(channels.length >= 13)
  for (const ch of channels) {
    assert.deepEqual(requiredCapabilities(ch), ['disk.clean'], ch)
  }
})

test('elevated action whitelist rejects unknown or empty actions and builds hardcoded script', () => {
  assert.deepEqual(validateElevatedActionIds(['windows-temp', 'windows-temp', 'hibernate-off']), [
    'windows-temp',
    'hibernate-off',
  ])
  assert.throws(() => validateElevatedActionIds([]))
  assert.throws(() => validateElevatedActionIds(['format-c']))
  assert.throws(() => validateElevatedActionIds(['windows-temp; calc.exe']))

  const script = buildElevatedPowerShellScript(['windows-temp'], 'C:\\Users\\Alice\\AppData\\Roaming\\doujiao\\res.json')
  assert.match(script, /Remove-OldContent/)
  assert.match(script, /'windows-temp'/)
})

test('ScanSessionStore expires scan snapshots after 10 minutes', () => {
  const store = new ScanSessionStore()
  const t0 = 1_700_000_000_000
  store.save(
    {
      scanId: 'scan-1',
      result: { scanId: 'scan-1', startedAt: t0, expiresAt: t0 + SCAN_SESSION_TTL_MS, phase: 'done', rules: [], largeFiles: [], dirTree: [], summary: { safeCleanBytes: 0, cautionBytes: 0, migrateBytes: 0, inaccessibleDirs: 0, scannedFiles: 0, phase1DurationMs: 1 }, distribution: { systemBytes: 0, appsBytes: 0, cacheBytes: 0, userBytes: 0, otherBytes: 0 } },
      largeFileRecords: [],
      ruleHitMap: new Map(),
    },
    t0,
  )

  assert.equal(store.get('scan-1', t0 + 5 * 60 * 1000).scanId, 'scan-1')
  assert.throws(() => store.get('scan-1', t0 + SCAN_SESSION_TTL_MS + 1), /过期/)
  assert.equal(store.getLatest(t0 + SCAN_SESSION_TTL_MS + 1), null)
})
