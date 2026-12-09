import test from 'node:test'
import assert from 'node:assert/strict'
import { adviseLargeFile } from '../src/main/services/disk-cleaner/advisor.ts'

const NOW = Date.UTC(2026, 11, 6)
const DAY = 24 * 60 * 60 * 1000
const CTX = {
  nowMs: NOW,
  downloadsDir: 'C:\\Users\\Alice\\Downloads',
  appDataDir: 'C:\\Users\\Alice\\AppData',
  userDataDir: 'C:\\Users\\Alice\\AppData\\Roaming\\doujiao',
  systemDrive: 'C:',
}

test('protected paths return protected and Program Files hints appsfeatures', () => {
  const winFile = adviseLargeFile(
    { path: 'C:\\Windows\\System32\\big.dll', sizeBytes: 200e6, mtimeMs: NOW - 100 * DAY },
    CTX,
  )
  assert.equal(winFile.risk, 'protected')
  assert.deepEqual(winFile.actions, ['open'])

  const progFile = adviseLargeFile(
    { path: 'C:\\Program Files\\SomeGame\\pak.bin', sizeBytes: 5e9, mtimeMs: NOW - 100 * DAY },
    CTX,
  )
  assert.equal(progFile.risk, 'protected')
  assert.equal(progFile.openSettingTarget, 'ms-settings:appsfeatures')
})

test('old installers in Downloads are marked caution with delete actions', () => {
  const oldInstaller = adviseLargeFile(
    { path: 'C:\\Users\\Alice\\Downloads\\node-v24.msi', sizeBytes: 150e6, mtimeMs: NOW - 45 * DAY },
    CTX,
  )
  assert.equal(oldInstaller.risk, 'caution')
  assert.ok(oldInstaller.actions.includes('trash'))
  assert.match(oldInstaller.reason, /安装包|镜像/)

  // Recent installer (<30d) should not trigger old-installer rule
  const newInstaller = adviseLargeFile(
    { path: 'C:\\Users\\Alice\\Downloads\\fresh.exe', sizeBytes: 150e6, mtimeMs: NOW - 5 * DAY },
    CTX,
  )
  assert.equal(newInstaller.risk, 'caution')
  assert.deepEqual(newInstaller.actions, ['open'])
})

test('archive with sibling extracted folder is marked caution', () => {
  const res = adviseLargeFile(
    {
      path: 'C:\\Users\\Alice\\Downloads\\dataset.zip',
      sizeBytes: 500e6,
      mtimeMs: NOW - 3 * DAY,
      hasSiblingExtractedDir: true,
    },
    CTX,
  )
  assert.equal(res.risk, 'caution')
  assert.ok(res.actions.includes('trash'))
  assert.match(res.reason, /解压/)
})

test('logs, dumps, tmp files are marked caution with trash action', () => {
  for (const ext of ['.log', '.dmp', '.etl', '.tmp']) {
    const res = adviseLargeFile(
      { path: `C:\\Users\\Alice\\Work\\app${ext}`, sizeBytes: 200e6, mtimeMs: NOW - 2 * DAY },
      CTX,
    )
    assert.equal(res.risk, 'caution', ext)
    assert.ok(res.actions.includes('trash'), ext)
  }
})

test('.bak/.old in personal folders get open-only advice; in cache/system locations they may be trashed', () => {
  for (const ext of ['.bak', '.old']) {
    const personal = adviseLargeFile(
      { path: `C:\\Users\\Alice\\Documents\\manual-backup${ext}`, sizeBytes: 200e6, mtimeMs: NOW - 2 * DAY },
      CTX,
    )
    assert.equal(personal.risk, 'caution', ext)
    assert.deepEqual(personal.actions, ['open'], ext)

    const cached = adviseLargeFile(
      { path: `C:\\Users\\Alice\\AppData\\Local\\Temp\\scratch${ext}`, sizeBytes: 200e6, mtimeMs: NOW - 2 * DAY },
      CTX,
    )
    assert.equal(cached.risk, 'caution', ext)
    assert.ok(cached.actions.includes('trash'), ext)
  }
})

test('personal media and documents NEVER get delete actions and always suggest migrate', () => {
  for (const file of [
    'C:\\Users\\Alice\\Videos\\trip.mp4',
    'C:\\Users\\Alice\\Pictures\\raw.cr2',
    'C:\\Users\\Alice\\Documents\\report.pdf',
    'C:\\Users\\Alice\\Music\\album.flac',
  ]) {
    const res = adviseLargeFile({ path: file, sizeBytes: 300e6, mtimeMs: NOW - 365 * DAY }, CTX)
    assert.equal(res.risk, 'migrate', file)
    assert.equal(res.actions.includes('trash'), false, `Must never suggest trash for ${file}`)
    assert.equal(res.actions.includes('permanent'), false, `Must never suggest permanent delete for ${file}`)
    assert.ok(res.actions.includes('migrate'), file)
  }
})

test('virtual disks suggest migrate and never delete', () => {
  for (const ext of ['.vhdx', '.vmdk', '.qcow2']) {
    const res = adviseLargeFile(
      { path: `C:\\Users\\Alice\\VMs\\ubuntu${ext}`, sizeBytes: 10e9, mtimeMs: NOW - 20 * DAY },
      CTX,
    )
    assert.equal(res.risk, 'migrate', ext)
    assert.equal(res.actions.includes('trash'), false)
    assert.equal(res.actions.includes('permanent'), false)
  }
})

test('unknown AppData file reports vendor folder and never returns safe from heuristics', () => {
  const res = adviseLargeFile(
    { path: 'C:\\Users\\Alice\\AppData\\Local\\AcmeCorp\\bigdata.dat', sizeBytes: 400e6, mtimeMs: NOW - 60 * DAY },
    CTX,
  )
  assert.equal(res.risk, 'caution')
  assert.match(res.reason, /AcmeCorp/)
  assert.deepEqual(res.actions, ['open'])
})

test('unknown non-AppData file falls back to caution with open only', () => {
  const res = adviseLargeFile(
    { path: 'C:\\Users\\Alice\\CustomFolder\\mystery.bin', sizeBytes: 400e6, mtimeMs: NOW - 60 * DAY },
    CTX,
  )
  assert.equal(res.risk, 'caution')
  assert.deepEqual(res.actions, ['open'])
})

test('matched rule takes priority over heuristics and can return safe', () => {
  const res = adviseLargeFile(
    {
      path: 'C:\\Users\\Alice\\AppData\\Local\\Temp\\huge.bin',
      sizeBytes: 500e6,
      mtimeMs: NOW - 10 * DAY,
      matchedRule: { id: 'system.user-temp', risk: 'safe', reason: '用户临时目录缓存' },
    },
    CTX,
  )
  assert.equal(res.risk, 'safe')
  assert.equal(res.matchedRuleId, 'system.user-temp')
})
