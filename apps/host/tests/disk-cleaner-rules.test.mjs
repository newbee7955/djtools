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
    await mkdir(outside, { recursive: true })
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
