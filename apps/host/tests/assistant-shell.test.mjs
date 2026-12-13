import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  buildSanitizedChildEnv,
  decodeOutputBytes,
  executeControlledShell
} from '../src/main/assistant/safety/shell-executor.ts'
import { redactSensitiveText } from '../src/main/assistant/safety/redact.ts'

test('decodeOutputBytes supports UTF-8 and falls back to GBK when bytes are non-UTF8', () => {
  const utf8 = Buffer.from('豆角工具箱 UTF-8 测试', 'utf8')
  assert.equal(decodeOutputBytes(utf8), '豆角工具箱 UTF-8 测试')

  // GBK 编码的 "中文" = D6 D0 CE C4
  const gbkBytes = Uint8Array.from([0xd6, 0xd0, 0xce, 0xc4])
  assert.equal(decodeOutputBytes(gbkBytes), '中文')
})

test('buildSanitizedChildEnv strips secrets and redactSensitiveText masks tokens while keeping paths', () => {
  const env = buildSanitizedChildEnv({
    SystemRoot: 'C:\\Windows',
    PATH: 'C:\\Windows\\System32',
    OPENAI_API_KEY: 'sk-super-secret-value',
    DOUJIAO_TOKEN: 'secret-token'
  })
  assert.equal(env.SystemRoot, 'C:\\Windows')
  assert.equal(env.OPENAI_API_KEY, undefined)
  assert.equal(env.DOUJIAO_TOKEN, undefined)

  const redacted = redactSensitiveText('file=D:\\work\\a.txt ip=192.168.1.10 api_key=sk-proj-1234567890abcdef')
  assert.ok(redacted.includes('D:\\work\\a.txt'))
  assert.ok(redacted.includes('192.168.1.10'))
  assert.ok(!redacted.includes('sk-proj-1234567890abcdef'))
  assert.ok(redacted.includes('[已脱敏]'))
})

test('executeControlledShell runs PowerShell UTF-8 output, truncates >16KB to log file, and kills process tree on timeout', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'dj-shell-'))
  const logsDir = path.join(root, 'logs')
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })

  const small = await executeControlledShell({
    shell: 'powershell',
    command: 'Write-Output "你好豆角"',
    authorizedDirs: [],
    logsDir,
    runId: 'r-small',
    seq: 1,
    timeoutSec: 10
  })
  assert.equal(small.exitCode, 0)
  assert.equal(small.timedOut, false)
  assert.ok(small.stdout.includes('你好豆角'))
  assert.equal(small.truncated, false)

  const large = await executeControlledShell({
    shell: 'powershell',
    command: '1..600 | ForEach-Object { "LINE-$_-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ" }',
    authorizedDirs: [],
    logsDir,
    runId: 'r-large',
    seq: 2,
    timeoutSec: 15
  })
  assert.equal(large.exitCode, 0)
  assert.equal(large.truncated, true)
  assert.ok(large.fullLogPath)
  const fullLog = await readFile(large.fullLogPath, 'utf8')
  assert.ok(fullLog.includes('LINE-1-'))
  assert.ok(fullLog.includes('LINE-600-'))

  const timedOut = await executeControlledShell({
    shell: 'powershell',
    command: 'Start-Sleep -Seconds 15',
    authorizedDirs: [],
    logsDir,
    runId: 'r-timeout',
    seq: 3,
    timeoutSec: 1
  })
  assert.equal(timedOut.timedOut, true)
})
