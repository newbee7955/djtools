import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CLEAN_RULES,
  MIGRATION_TEMPLATES,
  validateRuleCatalog,
  expandEnvAndWildcards,
  executeCommandClean,
  buildCommandSpawn,
} from '../src/main/services/disk-cleaner/rules.ts'

test('all built-in rules pass static integrity checks (unique IDs, Chinese reason, valid risk)', () => {
  const errors = validateRuleCatalog(CLEAN_RULES)
  assert.deepEqual(errors, [])
  assert.ok(CLEAN_RULES.length >= 25, `Expected comprehensive rule catalog, got ${CLEAN_RULES.length}`)
  assert.ok(MIGRATION_TEMPLATES.length >= 10)

  // Verify specific safety invariants from spec
  const installer = CLEAN_RULES.find((r) => r.id === 'system.windows-installer')
  assert.equal(installer?.risk, 'protected')

  const mavenRepo = CLEAN_RULES.find((r) => r.id === 'dev.maven.repo')
  assert.equal(mavenRepo?.risk, 'caution')

  const wechatFiles = CLEAN_RULES.find((r) => r.id === 'im.wechat.files')
  assert.equal(wechatFiles?.clean.kind, 'guide')
})

test('expandEnvAndWildcards expands %VAR% and * wildcards without following symlinks', async () => {
  const base = await mkdtemp(join(tmpdir(), 'dj-rules-'))
  try {
    const profile1 = join(base, 'UserData', 'Default', 'Cache')
    const profile2 = join(base, 'UserData', 'Profile 1', 'Cache')
    const outside = join(base, 'OutsideSecret')
    await mkdir(profile1, { recursive: true })
    await mkdir(profile2, { recursive: true })
    // 联接目标内也放 Cache 子目录：若展开逻辑漏掉符号链接判断跟随联接，
    // 断言能抓到 OutsideSecret\Cache 被错误展开（OCR 测试缺口修复）
    await mkdir(join(outside, 'Cache'), { recursive: true })
    await writeFile(join(outside, 'Cache', 'secret.txt'), 'secret')
    await symlink(outside, join(base, 'UserData', 'LinkedProfile'), 'junction')

    const expanded = await expandEnvAndWildcards(
      ['%MOCK_LOCAL%\\UserData\\*\\Cache', '%MOCK_LOCAL%\\UserData\\LinkedProfile'],
      { MOCK_LOCAL: base },
    )
    assert.equal(expanded.includes(profile1), true)
    assert.equal(expanded.includes(profile2), true)
    // LinkedProfile is a junction so must not be expanded as a clean target
    assert.equal(expanded.some((p) => p.includes('LinkedProfile') || p.includes('OutsideSecret')), false)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('executeCommandClean falls back to contents when executable is missing and fallback is configured', async () => {
  const base = await mkdtemp(join(tmpdir(), 'dj-cmd-'))
  try {
    await writeFile(join(base, 'cached.tgz'), '12345')
    let fallbackCalled = false
    const result = await executeCommandClean(
      { kind: 'command', exe: 'nonexistent-tool-xyz', args: ['cache', 'clean'], fallback: 'contents' },
      {
        resolvedPaths: [base],
        which: async () => null,
        fallbackClean: async (paths) => {
          fallbackCalled = true
          assert.deepEqual(paths, [base])
          return { deletedFiles: 1, skipped: [], errors: [] }
        },
      },
    )
    assert.equal(fallbackCalled, true)
    assert.equal(result.deletedFiles, 1)

    // Without fallback, missing tool reports unavailable cleanly
    const noFallback = await executeCommandClean(
      { kind: 'command', exe: 'pnpm', args: ['store', 'prune'] },
      { resolvedPaths: [base], which: async () => null },
    )
    assert.equal(noFallback.usedFallback, false)
    assert.equal(noFallback.unavailable, true)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
})

test('specialDetector rules carry no executable paths (detector-only targets)', () => {
  for (const rule of CLEAN_RULES) {
    if (rule.specialDetector) {
      assert.deepEqual(rule.paths, [], `${rule.id} paths must be empty so stale scans can never fall back to raw paths`)
    }
  }
})

test('buildCommandSpawn wraps .cmd/.bat via cmd.exe and leaves .exe direct', () => {
  const cmd = buildCommandSpawn('C:\\Program Files\\nodejs\\npm.cmd', ['cache', 'clean', '--force'])
  assert.equal(cmd.command, 'cmd.exe')
  assert.deepEqual(cmd.args, ['/c', 'C:\\Program Files\\nodejs\\npm.cmd', 'cache', 'clean', '--force'])

  const bat = buildCommandSpawn('C:\\tools\\yarn.bat', ['cache', 'clean'])
  assert.equal(bat.command, 'cmd.exe')
  assert.match(bat.args[1], /yarn\.bat$/)

  const exe = buildCommandSpawn('C:\\Program Files\\dotnet\\dotnet.exe', ['nuget', 'locals', 'all', '--clear'])
  assert.equal(exe.command, 'C:\\Program Files\\dotnet\\dotnet.exe')
  assert.deepEqual(exe.args, ['nuget', 'locals', 'all', '--clear'])

  // 无扩展名 where 结果（npm/yarn 的 unix shim 与 .cmd 并存时）按 .cmd 处理
  const noExt = buildCommandSpawn('C:\\Program Files\\nodejs\\npm', ['cache', 'clean'])
  assert.equal(noExt.command, 'cmd.exe')
  assert.match(noExt.args[1], /npm\.cmd$/)
})
