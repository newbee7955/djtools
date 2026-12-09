import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import {
  permitsPluginFrame,
  requiredCapabilities,
  validatePluginArguments,
  assertPluginPackageIdentity,
} from '../src/main/ipc/plugin-policy.ts'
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

test('disk-cleaner deep argument validation rejects malformed nested fields', () => {
  // 合法嵌套字段
  assert.doesNotThrow(() =>
    validatePluginArguments('plugin:disk-cleaner:clean-items', [
      { ruleIds: ['system.recycle-bin'], recycleBinDrives: ['C:', 'd:'] },
    ]),
  )
  assert.doesNotThrow(() =>
    validatePluginArguments('plugin:disk-cleaner:rollback-migration', [{ migrationId: 'mig-123-abc' }]),
  )

  // 畸形嵌套字段必须在通道层被拒（不能直达 service 抛 TypeError）
  assert.throws(() => validatePluginArguments('plugin:disk-cleaner:run-migration', [{ candidateId: 'dev.maven', targetDrive: 123 }]))
  assert.throws(() => validatePluginArguments('plugin:disk-cleaner:run-migration', [{ candidateId: 'C:\\Users\\Alice', targetDrive: 'D:' }]))
  assert.throws(() => validatePluginArguments('plugin:disk-cleaner:clean-items', [{ recycleBinDrives: 'C:' }]))
  assert.throws(() => validatePluginArguments('plugin:disk-cleaner:clean-items', [{ recycleBinDrives: ['C:\\Windows'] }]))
  assert.throws(() => validatePluginArguments('plugin:disk-cleaner:clean-items', [{ ruleIds: 'system.temp' }]))
  assert.throws(() => validatePluginArguments('plugin:disk-cleaner:clean-items', [{ indices: ['0'] }]))
  assert.throws(() => validatePluginArguments('plugin:disk-cleaner:clean-items', [{ indices: [-1] }]))
  assert.throws(() => validatePluginArguments('plugin:disk-cleaner:clean-items', [{ mode: 'rm-everything' }]))
  assert.throws(() => validatePluginArguments('plugin:disk-cleaner:clean-items', [{ path: 'C:\\Windows\\Temp' }]))
  assert.throws(() => validatePluginArguments('plugin:disk-cleaner:clean-elevated', [{ actionIds: 'windows-temp' }]))
  assert.throws(() => validatePluginArguments('plugin:disk-cleaner:clean-elevated', [{}]))
  assert.throws(() => validatePluginArguments('plugin:disk-cleaner:rollback-migration', [{ migrationId: 42 }]))
  assert.throws(() => validatePluginArguments('plugin:disk-cleaner:start-scan', [{ minFileBytes: '100MB' }]))
  assert.throws(() => validatePluginArguments('plugin:disk-cleaner:open-in-explorer', [{}]))
  assert.throws(() => validatePluginArguments('plugin:disk-cleaner:open-system-setting', [{ target: 123 }]))
})

test('local zip installs cannot claim the official publisher (H1 install-time guard)', () => {
  // 无可信来源（expected 缺省=本地 ZIP 安装）时声明官方发布者必须被拒
  assert.throws(
    () => assertPluginPackageIdentity({ id: 'disk-cleaner', version: '1.0.0', publisher: 'doujiao-official' }),
    /官方/,
  )
  assert.throws(
    () => assertPluginPackageIdentity({ id: 'anything', version: '1.0.0', publisher: 'doujiao-official' }),
    /官方/,
  )
  // 第三方本地包可正常安装
  assert.doesNotThrow(() => assertPluginPackageIdentity({ id: 'my-plugin', version: '1.0.0', publisher: 'alice' }))
  assert.doesNotThrow(() => assertPluginPackageIdentity({ id: 'my-plugin', version: '1.0.0' }))
  // 经可信渠道（registry 签名/内置 sha 校验后传入 expected）官方包可装
  assert.doesNotThrow(() =>
    assertPluginPackageIdentity(
      { id: 'disk-cleaner', version: '1.0.0', publisher: 'doujiao-official' },
      { id: 'disk-cleaner', version: '1.0.0', publisher: 'doujiao-official' },
    ),
  )
  // expected 身份不匹配必须被拒
  assert.throws(() =>
    assertPluginPackageIdentity(
      { id: 'disk-cleaner', version: '9.9.9', publisher: 'doujiao-official' },
      { id: 'disk-cleaner', version: '1.0.0', publisher: 'doujiao-official' },
    ),
  )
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
  // H2: 不得使用 Remove-Item -Recurse（会跟随子目录联接删除目标真实数据）；
  // 脚本须逐层判断 ReparsePoint 并递归自删除
  assert.doesNotMatch(script, /Remove-Item[^\n]*-Recurse/)
  assert.ok((script.match(/ReparsePoint/g) || []).length >= 2, 'script must check reparse points at every level')
  // 导出函数入口自校验：未登记 actionId 必须在拼接脚本前被拒（纵深防御）
  assert.throws(() => buildElevatedPowerShellScript(['windows-temp; calc.exe'], 'C:\\x.json'))
  assert.throws(() => buildElevatedPowerShellScript([], 'C:\\x.json'))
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
