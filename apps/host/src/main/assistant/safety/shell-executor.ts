import { spawn, type ChildProcess } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { assertPathInsideAuthorizedDirs } from './authorized-dirs.ts'
import { redactSensitiveText } from './redact.ts'
import type { ProtectedPathOptions } from '../../services/disk-cleaner/path-guard.ts'

export const DEFAULT_SHELL_TIMEOUT_SEC = 30
export const MAX_SHELL_TIMEOUT_SEC = 120
export const MAX_INLINE_OUTPUT_BYTES = 16 * 1024

const ENV_ALLOWLIST = [
  'SystemRoot',
  'WINDIR',
  'COMSPEC',
  'PATH',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'LOCALAPPDATA',
  'APPDATA',
  'PATHEXT',
  'SystemDrive',
  'NUMBER_OF_PROCESSORS'
]

export function buildSanitizedChildEnv(sourceEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {}
  for (const key of ENV_ALLOWLIST) {
    const val = sourceEnv[key]
    if (typeof val === 'string' && val.length > 0) {
      out[key] = val
    }
  }
  return out
}

/**
 * 双编码字节解码：优先严格 UTF-8，若系统工具仍按本地代码页输出 GBK 字节则自动回退 GBK。
 */
export function decodeOutputBytes(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return ''
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    try {
      return new TextDecoder('gbk').decode(bytes)
    } catch {
      return new TextDecoder('utf-8').decode(bytes)
    }
  }
}

export function killWindowsProcessTree(pid: number | undefined): void {
  if (!pid || pid <= 0) return
  if (process.platform === 'win32') {
    try {
      spawn('taskkill.exe', ['/pid', String(pid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore'
      })
    } catch {
      // Ignore fallback
    }
  } else {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // Ignore
    }
  }
}

export interface ShellExecutionOptions {
  shell: 'powershell' | 'cmd'
  command: string
  cwd?: string
  authorizedDirs: readonly string[]
  protectedPaths?: ProtectedPathOptions
  logsDir: string
  runId: string
  seq: number
  timeoutSec?: number
  signal?: AbortSignal
  onOutputChunk?: (stream: 'stdout' | 'stderr', chunk: string) => void
}

export interface ShellExecutionResult {
  exitCode: number | null
  timedOut: boolean
  canceled: boolean
  cwd: string
  stdout: string
  stderr: string
  truncated: boolean
  fullLogPath?: string
}

async function resolveSafeCwd(
  cwd: string | undefined,
  authorizedDirs: readonly string[],
  protectedPaths?: ProtectedPathOptions
): Promise<string> {
  if (cwd && cwd.trim()) {
    const res = await assertPathInsideAuthorizedDirs(cwd, authorizedDirs, protectedPaths)
    return res.canonical
  }
  const fallback = path.join(tmpdir(), 'doujiao-assistant')
  await mkdir(fallback, { recursive: true })
  return fallback
}

export function truncateBytePreview(text: string, fullLogPath?: string): { text: string; truncated: boolean } {
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes <= MAX_INLINE_OUTPUT_BYTES) {
    return { text, truncated: false }
  }
  const headChars = 3600
  const tailChars = 9600
  const head = text.slice(0, headChars)
  const tail = text.slice(Math.max(headChars, text.length - tailChars))
  const notice = fullLogPath
    ? `\n\n...[输出超过 16KB（共 ${bytes} 字节），已保留头尾，完整日志已写入 ${fullLogPath}]...\n\n`
    : `\n\n...[输出超过 16KB（共 ${bytes} 字节），已保留头尾]...\n\n`
  return { text: head + notice + tail, truncated: true }
}

export async function executeControlledShell(options: ShellExecutionOptions): Promise<ShellExecutionResult> {
  if (options.signal?.aborted) {
    return {
      exitCode: null,
      timedOut: false,
      canceled: true,
      cwd: '',
      stdout: '',
      stderr: '',
      truncated: false
    }
  }

  const cwd = await resolveSafeCwd(options.cwd, options.authorizedDirs, options.protectedPaths)
  const timeoutSec = Math.min(MAX_SHELL_TIMEOUT_SEC, Math.max(1, Math.round(options.timeoutSec ?? DEFAULT_SHELL_TIMEOUT_SEC)))
  const env = buildSanitizedChildEnv()

  let exe: string
  let args: string[]
  let stdinScript: string | null = null

  const PS_EXEC_BOOTSTRAP =
    "$ProgressPreference='SilentlyContinue';" +
    '[Console]::InputEncoding=[System.Text.Encoding]::UTF8;' +
    '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;' +
    '$OutputEncoding=[System.Text.Encoding]::UTF8;' +
    '$c=[Console]::In.ReadToEnd();' +
    '& ([scriptblock]::Create($c));' +
    'if($null -ne $LASTEXITCODE){exit $LASTEXITCODE}'

  if (options.shell === 'powershell') {
    exe = 'powershell.exe'
    args = ['-NoProfile', '-NonInteractive', '-Command', PS_EXEC_BOOTSTRAP]
    stdinScript = `${options.command}\n`
  } else {
    exe = 'cmd.exe'
    args = ['/d', '/s', '/c', `chcp 65001 >nul & ${options.command}`]
  }

  const child: ChildProcess = spawn(exe, args, {
    cwd,
    env,
    shell: false,
    windowsHide: true,
    stdio: [stdinScript !== null ? 'pipe' : 'ignore', 'pipe', 'pipe']
  })

  const stdoutChunks: Buffer[] = []
  const stderrChunks: Buffer[] = []
  let timedOut = false
  let canceled = false

  child.stdout?.on('data', (chunk: Buffer) => {
    stdoutChunks.push(chunk)
    options.onOutputChunk?.('stdout', redactSensitiveText(decodeOutputBytes(chunk)))
  })
  child.stderr?.on('data', (chunk: Buffer) => {
    stderrChunks.push(chunk)
    options.onOutputChunk?.('stderr', redactSensitiveText(decodeOutputBytes(chunk)))
  })

  const onAbort = () => {
    canceled = true
    killWindowsProcessTree(child.pid)
  }
  options.signal?.addEventListener('abort', onAbort, { once: true })

  const timer = setTimeout(() => {
    timedOut = true
    killWindowsProcessTree(child.pid)
  }, timeoutSec * 1000)

  if (stdinScript !== null && child.stdin) {
    child.stdin.write(stdinScript, 'utf8')
    child.stdin.end()
  }

  const exitCode = await new Promise<number | null>((resolve, reject) => {
    child.on('error', (err) => {
      reject(err)
    })
    child.on('close', (code) => {
      resolve(code)
    })
  }).finally(() => {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
  })

  const rawStdout = redactSensitiveText(decodeOutputBytes(Buffer.concat(stdoutChunks)))
  const rawStderr = redactSensitiveText(decodeOutputBytes(Buffer.concat(stderrChunks)))
  const combinedBytes = Buffer.byteLength(rawStdout, 'utf8') + Buffer.byteLength(rawStderr, 'utf8')

  let fullLogPath: string | undefined
  if (combinedBytes > MAX_INLINE_OUTPUT_BYTES) {
    await mkdir(options.logsDir, { recursive: true })
    fullLogPath = path.join(options.logsDir, `${options.runId}-${options.seq}.log`)
    await writeFile(
      fullLogPath,
      `# Shell: ${options.shell}\n# CWD: ${cwd}\n# ExitCode: ${exitCode}\n\n=== STDOUT ===\n${rawStdout}\n\n=== STDERR ===\n${rawStderr}\n`,
      'utf8'
    )
  }

  const outView = truncateBytePreview(rawStdout, fullLogPath)
  const errView = truncateBytePreview(rawStderr, fullLogPath)

  return {
    exitCode,
    timedOut,
    canceled,
    cwd,
    stdout: outView.text,
    stderr: errView.text,
    truncated: outView.truncated || errView.truncated,
    fullLogPath
  }
}
