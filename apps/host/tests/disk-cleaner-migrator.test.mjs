import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm, lstat, stat, rename, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DiskMigrator } from '../src/main/services/disk-cleaner/migrator.ts'

async function makeFixture() {
  const root = await mkdtemp(join(tmpdir(), 'dj-mig-'))
  const source = join(root, 'src-m2')
  const target = join(root, 'dst-m2')
  const dataDir = join(root, 'data')
  await mkdir(join(source, 'nested'), { recursive: true })
  await mkdir(dataDir, { recursive: true })
  await writeFile(join(source, 'a.jar'), 'artifact-a-content')
  await writeFile(join(source, 'nested', 'b.pom'), '<project>b</project>')
  return { root, source, target, dataDir }
}

const MOCK_DRIVE = {
  letter: 'D:',
  label: 'Data',
  fileSystem: 'NTFS',
  driveType: 'fixed',
  totalBytes: 500 * 1024 ** 3,
  freeBytes: 100 * 1024 ** 3,
  usedBytes: 400 * 1024 ** 3,
  isSystemDrive: false,
  eligibleForMigration: true,
}

test('full migration lifecycle: migrate -> verify junction -> rollback preserves target -> re-migrate -> cleanup backup -> rollback without backup', async () => {
  const { root, source, target, dataDir } = await makeFixture()
  try {
    const migrator = new DiskMigrator(dataDir, { minFreeBufferBytes: 1024 })
    const rec = await migrator.migrate({
      candidateId: 'dev.maven.repo',
      name: 'Maven Repo',
      sourcePath: source,
      targetPath: target,
      targetDrive: MOCK_DRIVE,
      runningProcesses: new Set(),
    })

    assert.equal(rec.status, 'pending-cleanup')
    assert.ok(rec.backupPath)
    // Source is now a real NTFS junction!
    assert.equal((await lstat(source)).isSymbolicLink(), true)
    assert.equal(await readFile(join(source, 'a.jar'), 'utf8'), 'artifact-a-content')
    assert.equal(await readFile(join(source, 'nested', 'b.pom'), 'utf8'), '<project>b</project>')

    // Rollback while backup still exists: removes junction ONLY, restores backup, preserves target data!
    const rolled = await migrator.rollback(rec.id)
    assert.equal(rolled.status, 'rolled-back')
    assert.equal((await lstat(source)).isSymbolicLink(), false)
    assert.equal(await readFile(join(source, 'a.jar'), 'utf8'), 'artifact-a-content')
    // Target data MUST still exist
    assert.equal(await readFile(join(target, 'a.jar'), 'utf8'), 'artifact-a-content')

    // Re-migrate to a fresh target, cleanup backup, then rollback WITHOUT backup
    const target2 = join(root, 'dst-m2-2')
    const rec2 = await migrator.migrate({
      candidateId: 'dev.maven.repo',
      name: 'Maven Repo',
      sourcePath: source,
      targetPath: target2,
      targetDrive: MOCK_DRIVE,
      runningProcesses: new Set(),
    })
    const doneRec = await migrator.cleanupBackup(rec2.id)
    assert.equal(doneRec.status, 'done')
    await assert.rejects(() => stat(rec2.backupPath))
    assert.equal(await readFile(join(source, 'nested', 'b.pom'), 'utf8'), '<project>b</project>')

    // Rollback after backup was already deleted: restores from target2 and keeps target2 intact
    const rolled2 = await migrator.rollback(rec2.id)
    assert.equal(rolled2.status, 'rolled-back')
    assert.equal((await lstat(source)).isSymbolicLink(), false)
    assert.equal(await readFile(join(source, 'nested', 'b.pom'), 'utf8'), '<project>b</project>')
    assert.equal(await readFile(join(target2, 'nested', 'b.pom'), 'utf8'), '<project>b</project>')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('failure injected at each step cleanly rolls back without losing source data', async () => {
  for (const failAt of ['copy', 'verify', 'rename', 'link']) {
    const { root, source, target, dataDir } = await makeFixture()
    try {
      const migrator = new DiskMigrator(dataDir, {
        minFreeBufferBytes: 1024,
        hooks: {
          beforeCopy: failAt === 'copy' ? () => { throw new Error('injected copy fail') } : undefined,
          beforeVerify: failAt === 'verify' ? () => { throw new Error('injected verify fail') } : undefined,
          beforeRename: failAt === 'rename' ? () => { throw new Error('EBUSY locked') } : undefined,
          beforeLink: failAt === 'link' ? () => { throw new Error('injected link fail') } : undefined,
        },
      })

      await assert.rejects(() =>
        migrator.migrate({
          candidateId: 'dev.maven.repo',
          name: 'Maven Repo',
          sourcePath: source,
          targetPath: target,
          targetDrive: MOCK_DRIVE,
          runningProcesses: new Set(),
        }),
      )

      // Source directory and files must remain completely intact and NOT a symlink
      const st = await lstat(source)
      assert.equal(st.isDirectory(), true, `failAt=${failAt}`)
      assert.equal(st.isSymbolicLink(), false, `failAt=${failAt}`)
      assert.equal(await readFile(join(source, 'a.jar'), 'utf8'), 'artifact-a-content', `failAt=${failAt}`)
      // Partial target should be cleaned up
      await assert.rejects(() => stat(target), `target should be cleaned on failAt=${failAt}`)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
})

test('preflight rejects system drive, non-NTFS drive, removable drive, insufficient space, and running process', async () => {
  const { root, source, target, dataDir } = await makeFixture()
  try {
    const migrator = new DiskMigrator(dataDir)
    await assert.rejects(
      () => migrator.migrate({
        candidateId: 'dev.maven.repo', name: 'M', sourcePath: source, targetPath: target,
        targetDrive: { ...MOCK_DRIVE, letter: 'C:', isSystemDrive: true },
        runningProcesses: new Set(),
      }),
      /系统盘/,
    )
    await assert.rejects(
      () => migrator.migrate({
        candidateId: 'dev.maven.repo', name: 'M', sourcePath: source, targetPath: target,
        targetDrive: { ...MOCK_DRIVE, fileSystem: 'FAT32' },
        runningProcesses: new Set(),
      }),
      /NTFS|ReFS/,
    )
    await assert.rejects(
      () => migrator.migrate({
        candidateId: 'dev.maven.repo', name: 'M', sourcePath: source, targetPath: target,
        targetDrive: { ...MOCK_DRIVE, driveType: 'removable' },
        runningProcesses: new Set(),
      }),
      /固定/,
    )
    await assert.rejects(
      () => migrator.migrate({
        candidateId: 'dev.maven.repo', name: 'M', sourcePath: source, targetPath: target,
        targetDrive: { ...MOCK_DRIVE, freeBytes: 100 },
        runningProcesses: new Set(),
      }),
      /空间不足/,
    )
    await assert.rejects(
      () => migrator.migrate({
        candidateId: 'dev.maven.repo', name: 'M', sourcePath: source, targetPath: target,
        targetDrive: MOCK_DRIVE,
        lockedBy: ['idea64.exe'],
        runningProcesses: new Set(['idea64.exe']),
      }),
      /idea64\.exe/,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('recoverIncompleteMigrations rolls back planned/copying/copied crashes and preserves source', async () => {
  for (const status of ['planned', 'copying', 'copied']) {
    const { root, source, target, dataDir } = await makeFixture()
    try {
      // 半成品目标副本（复制中途崩溃残留）
      await mkdir(target, { recursive: true })
      await writeFile(join(target, 'a.jar'), 'artifact-a-content')

      const ledgerPath = join(dataDir, 'migrations.json')
      await writeFile(
        ledgerPath,
        JSON.stringify([
          {
            id: `mig-crash-${status}`,
            candidateId: 'dev.maven.repo',
            name: 'Maven Repo',
            sourcePath: source,
            targetPath: target,
            status,
            sizeBytes: 38,
            fileCount: 2,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        ]),
      )

      const migrator = new DiskMigrator(dataDir)
      const notices = await migrator.recoverIncompleteMigrations()
      assert.equal(notices.length, 1, status)
      assert.equal((await lstat(source)).isSymbolicLink(), false, status)
      assert.equal(await readFile(join(source, 'a.jar'), 'utf8'), 'artifact-a-content', status)
      await assert.rejects(() => stat(target), `target copy should be cleaned for ${status}`)
      const records = await migrator.listRecords()
      assert.equal(records[0].status, 'rolled-back', status)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
})

test('rollback refuses to delete a regular directory standing at sourcePath and keeps backup', async () => {
  const { root, source, target, dataDir } = await makeFixture()
  try {
    const migrator = new DiskMigrator(dataDir, { minFreeBufferBytes: 1024 })
    const rec = await migrator.migrate({
      candidateId: 'dev.maven.repo',
      name: 'Maven Repo',
      sourcePath: source,
      targetPath: target,
      targetDrive: MOCK_DRIVE,
      runningProcesses: new Set(),
    })
    assert.equal(rec.status, 'pending-cleanup')

    // 模拟手动恢复：删掉联接，在源路径放回普通目录（含标记文件）
    const { rmdir } = await import('node:fs/promises')
    await rmdir(source)
    await mkdir(source, { recursive: true })
    await writeFile(join(source, 'manual-marker.txt'), 'manual-data')

    await assert.rejects(
      () => migrator.rollback(rec.id),
      /普通目录/,
    )
    // 普通目录与标记文件必须原样保留，备份不能被动，记录状态不变（可修正后重试）
    assert.equal(await readFile(join(source, 'manual-marker.txt'), 'utf8'), 'manual-data')
    assert.equal(await readFile(join(rec.backupPath, 'a.jar'), 'utf8'), 'artifact-a-content')
    const records = await migrator.listRecords()
    assert.equal(records.find((r) => r.id === rec.id)?.status, 'pending-cleanup')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('recoverIncompleteMigrations handles crashes at copied, renamed, and linked states', async () => {
  const { root, source, target, dataDir } = await makeFixture()
  try {
    // Case 1: Crash during 'renamed' (source moved to backup, junction not yet created)
    const backup = `${source}.djbak-123`
    await mkdir(target, { recursive: true })
    await writeFile(join(target, 'a.jar'), 'artifact-a-content')
    await rename(source, backup)

    const ledgerPath = join(dataDir, 'migrations.json')
    await writeFile(
      ledgerPath,
      JSON.stringify([
        {
          id: 'mig-crash-renamed',
          candidateId: 'dev.maven.repo',
          name: 'Maven Repo',
          sourcePath: source,
          targetPath: target,
          backupPath: backup,
          status: 'renamed',
          sizeBytes: 38,
          fileCount: 2,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ]),
    )

    const migrator = new DiskMigrator(dataDir)
    const notices = await migrator.recoverIncompleteMigrations()
    assert.equal(notices.length, 1)
    assert.equal((await lstat(source)).isSymbolicLink(), false)
    assert.equal(await readFile(join(source, 'a.jar'), 'utf8'), 'artifact-a-content')
    await assert.rejects(() => stat(target))

    // Case 2: Crash during 'linked' with valid junction -> promotes to pending-cleanup
    const target2 = join(root, 'dst-linked')
    await mkdir(target2, { recursive: true })
    await writeFile(join(target2, 'a.jar'), 'artifact-a-content')
    const backup2 = `${source}.djbak-456`
    await rename(source, backup2)
    await symlink(target2, source, 'junction')
    await writeFile(
      ledgerPath,
      JSON.stringify([
        {
          id: 'mig-crash-linked',
          candidateId: 'dev.maven.repo',
          name: 'Maven Repo',
          sourcePath: source,
          targetPath: target2,
          backupPath: backup2,
          status: 'linked',
          sizeBytes: 18,
          fileCount: 1,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ]),
    )

    const notices2 = await migrator.recoverIncompleteMigrations()
    assert.equal(notices2.length, 1)
    const records = await migrator.listRecords()
    assert.equal(records[0].status, 'pending-cleanup')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
