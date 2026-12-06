import { spawnSync } from 'node:child_process'
import { existsSync, writeFileSync, rmSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

function resolveElectronBinary() {
  const candidates =
    process.platform === 'win32'
      ? [
          resolve('node_modules/electron/dist/electron.exe'),
          resolve('apps/host/node_modules/electron/dist/electron.exe'),
          resolve('node_modules/.bin/electron.cmd'),
          resolve('apps/host/node_modules/.bin/electron.cmd')
        ]
      : [
          resolve('node_modules/.bin/electron'),
          resolve('apps/host/node_modules/.bin/electron')
        ]

  const match = candidates.find((candidate) => existsSync(candidate))
  if (!match) {
    throw new Error(`Electron binary not found. Checked: ${candidates.join(', ')}`)
  }
  return match
}

const electronBin = resolveElectronBinary()
const ortEntryUrl = (() => {
  try {
    return import.meta.resolve('onnxruntime-web')
  } catch {
    return 'onnxruntime-web'
  }
})()

const tempDir = mkdtempSync(join(tmpdir(), 'dj-kb-m0-'))
const mainScript = join(tempDir, 'main.mjs')
const workerScript = join(tempDir, 'worker.mjs')

writeFileSync(
  workerScript,
  `
import { DatabaseSync } from 'node:sqlite'
const db = new DatabaseSync(':memory:')
db.exec("CREATE VIRTUAL TABLE t USING fts5(body, tokenize='unicode61')")
db.prepare('INSERT INTO t(body) VALUES (?)').run('并发 渲染 知识 库')
const rows = db.prepare('SELECT body FROM t WHERE t MATCH ?').all('"知识" "库"')
db.close()
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })
const words = [...segmenter.segment('豆角知识库支持本地向量检索')].filter(s => s.isWordLike).map(s => s.segment)
let ortLoaded = false
let ortError = null
try {
  await import(${JSON.stringify(ortEntryUrl)})
  ortLoaded = true
} catch (err) {
  ortLoaded = false
  ortError = err instanceof Error ? err.message : String(err)
}
process.parentPort.postMessage({
  ok: rows.length === 1 && words.includes('知识') && words.includes('向量') && ortLoaded,
  nodeVersion: process.versions.node,
  ftsRows: rows.length,
  words,
  ortLoaded,
  ...(ortError ? { ortError } : {})
})
`,
  'utf8'
)

writeFileSync(
  mainScript,
  `
import { app, utilityProcess } from 'electron'

app.whenReady().then(() => {
  const child = utilityProcess.fork(${JSON.stringify(workerScript)})
  const timer = setTimeout(() => {
    console.error('M0_RESULT:' + JSON.stringify({ ok: false, error: 'worker-timeout' }))
    app.exit(1)
  }, 15000)
  child.on('message', (msg) => {
    clearTimeout(timer)
    console.log('M0_RESULT:' + JSON.stringify({ ...msg, electronVersion: process.versions.electron }))
    child.kill()
    app.exit(msg.ok ? 0 : 1)
  })
  child.on('exit', (code) => {
    if (code !== 0) {
      clearTimeout(timer)
      console.error('M0_RESULT:' + JSON.stringify({ ok: false, error: 'worker-exit-' + code }))
      app.exit(1)
    }
  })
})
`,
  'utf8'
)

try {
  const needsShell = process.platform === 'win32' && electronBin.toLowerCase().endsWith('.cmd')
  const res = spawnSync(electronBin, [mainScript], {
    encoding: 'utf8',
    shell: needsShell,
    timeout: 25000
  })
  if (res.stdout) console.log(res.stdout.trimEnd())
  if (res.stderr) console.error(res.stderr.trimEnd())
  if (res.status !== 0) {
    process.exitCode = res.status ?? 1
  }
} finally {
  rmSync(tempDir, { recursive: true, force: true })
}
