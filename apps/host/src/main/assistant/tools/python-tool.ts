import { spawn, type ChildProcess } from 'node:child_process'
import { lstat, mkdir, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { ProtectedPathOptions } from '../../services/disk-cleaner/path-guard.ts'
import { assertPathInsideAuthorizedDirs, mergeAuthorizedDirs } from '../safety/authorized-dirs.ts'
import {
  resolvePythonExecutable,
  type PythonExecutableInfo
} from '../safety/python-guard.ts'
import { redactSensitiveText } from '../safety/redact.ts'
import {
  buildSanitizedChildEnv,
  decodeOutputBytes,
  DEFAULT_SHELL_TIMEOUT_SEC,
  killWindowsProcessTree,
  MAX_INLINE_OUTPUT_BYTES,
  MAX_SHELL_TIMEOUT_SEC,
  truncateBytePreview
} from '../safety/shell-executor.ts'
import { inferArtifactKindFromPath } from './fs-tools.ts'
import { AssistantToolError, type AssistantToolDefinition } from './registry.ts'

async function resolvePythonCwd(
  rawCwd: string | undefined,
  authorizedDirs: readonly string[],
  protectedPaths?: ProtectedPathOptions
): Promise<string> {
  if (rawCwd && rawCwd.trim()) {
    const auth = await assertPathInsideAuthorizedDirs(rawCwd.trim(), authorizedDirs, protectedPaths)
    await mkdir(auth.canonical, { recursive: true })
    return auth.canonical
  }
  if (authorizedDirs.length > 0) {
    const auth = await assertPathInsideAuthorizedDirs(authorizedDirs[0], authorizedDirs, protectedPaths)
    await mkdir(auth.canonical, { recursive: true })
    return auth.canonical
  }
  const fallback = path.join(tmpdir(), 'doujiao-assistant')
  await mkdir(fallback, { recursive: true })
  return fallback
}

async function snapshotDirEntries(dir: string): Promise<Map<string, number>> {
  const map = new Map<string, number>()
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries.slice(0, 500)) {
    const full = path.join(dir, entry.name)
    const st = await lstat(full).catch(() => null)
    if (!st || st.isSymbolicLink() || !st.isFile()) continue
    map.set(full, st.mtimeMs)
  }
  return map
}

export function createPythonRunTool(deps: {
  getAuthorizedDirs: () => readonly string[]
  getLogsDir: () => string
  protectedPaths?: ProtectedPathOptions
  nextSeq: () => number
  resolvePython?: () => Promise<PythonExecutableInfo | null>
}): AssistantToolDefinition {
  return {
    name: 'python_run',
    title: '执行受控 Python 脚本',
    description:
      '在受控沙箱与工作目录中执行 Python 3 脚本（适合复杂表格统计、批量格式转换、定制网页抓取或自动化处理）。执行前必经 Python AST 安全检查并弹窗展示完整源码供用户确认或编辑。',
    pluginId: 'ai-assistant',
    riskClass: 'exec',
    trustBoundary: 'untrusted_data',
    inputSchema: {
      type: 'object',
      properties: {
        code: { type: 'string', minLength: 1, maxLength: 20000 },
        purpose: { type: 'string', minLength: 1, maxLength: 300 },
        cwd: { type: 'string', maxLength: 500 },
        args: { type: 'array', items: { type: 'string', maxLength: 500 }, maxItems: 20 },
        timeoutSec: { type: 'integer', minimum: 1, maximum: 120 }
      },
      required: ['code', 'purpose'],
      additionalProperties: false
    },
    execute: async (args, context) => {
      if (context.signal?.aborted) {
        return {
          output: {
            exitCode: null,
            timedOut: false,
            canceled: true,
            cwd: '',
            stdout: '',
            stderr: '',
            truncated: false,
            createdFiles: []
          }
        }
      }

      const py = await (deps.resolvePython ?? resolvePythonExecutable)()
      if (!py) {
        throw new AssistantToolError(
          'PYTHON_NOT_FOUND',
          '未在本机检测到可用的 Python 3 环境，请安装 Python 3 并确保已加入系统 PATH（支持 py -3 / python / python3）'
        )
      }

      const code = String(args.code ?? '')
      const rawCwd =
        typeof args.cwd === 'string' && args.cwd.trim()
          ? args.cwd.trim()
          : context.workspaceDir?.trim() || undefined
      const scriptArgs = Array.isArray(args.args) ? args.args.map((a) => String(a)) : []
      const timeoutSec = Math.min(
        MAX_SHELL_TIMEOUT_SEC,
        Math.max(1, Math.round(typeof args.timeoutSec === 'number' ? args.timeoutSec : DEFAULT_SHELL_TIMEOUT_SEC))
      )

      const cwd = await resolvePythonCwd(
        rawCwd,
        mergeAuthorizedDirs(deps.getAuthorizedDirs(), context.workspaceDir),
        deps.protectedPaths
      )
      const seq = deps.nextSeq()
      const scriptsDir = path.join(deps.getLogsDir(), 'scripts')
      await mkdir(scriptsDir, { recursive: true })
      const scriptPath = path.join(scriptsDir, `${context.runId}-py-${seq}.py`)
      await writeFile(scriptPath, code, 'utf8')

      const beforeSnapshot = await snapshotDirEntries(cwd)

      const child: ChildProcess = spawn(
        py.command,
        [...py.prefixArgs, '-X', 'utf8', scriptPath, ...scriptArgs],
        {
          cwd,
          shell: false,
          windowsHide: true,
          env: {
            ...buildSanitizedChildEnv(),
            PYTHONUTF8: '1',
            PYTHONIOENCODING: 'utf-8'
          },
          stdio: ['ignore', 'pipe', 'pipe']
        }
      )

      const stdoutChunks: Buffer[] = []
      const stderrChunks: Buffer[] = []
      let timedOut = false
      let canceled = false

      child.stdout?.on('data', (chunk: Buffer) => {
        stdoutChunks.push(chunk)
        context.onShellOutput?.('stdout', redactSensitiveText(decodeOutputBytes(chunk)))
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        stderrChunks.push(chunk)
        context.onShellOutput?.('stderr', redactSensitiveText(decodeOutputBytes(chunk)))
      })

      const onAbort = () => {
        canceled = true
        killWindowsProcessTree(child.pid)
      }
      context.signal?.addEventListener('abort', onAbort, { once: true })

      const timer = setTimeout(() => {
        timedOut = true
        killWindowsProcessTree(child.pid)
      }, timeoutSec * 1000)

      const exitCode = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject)
        child.once('close', resolve)
      }).finally(() => {
        clearTimeout(timer)
        context.signal?.removeEventListener('abort', onAbort)
      })

      const rawStdout = redactSensitiveText(decodeOutputBytes(Buffer.concat(stdoutChunks)))
      const rawStderr = redactSensitiveText(decodeOutputBytes(Buffer.concat(stderrChunks)))
      const combinedBytes = Buffer.byteLength(rawStdout, 'utf8') + Buffer.byteLength(rawStderr, 'utf8')

      let fullLogPath: string | undefined
      if (combinedBytes > MAX_INLINE_OUTPUT_BYTES) {
        await mkdir(deps.getLogsDir(), { recursive: true })
        fullLogPath = path.join(deps.getLogsDir(), `${context.runId}-py-${seq}.log`)
        await writeFile(
          fullLogPath,
          `# Python: ${py.version} (${py.executablePath})\n# Script: ${scriptPath}\n# CWD: ${cwd}\n# ExitCode: ${exitCode}\n\n=== STDOUT ===\n${rawStdout}\n\n=== STDERR ===\n${rawStderr}\n`,
          'utf8'
        )
      }

      const outView = truncateBytePreview(rawStdout, fullLogPath)
      const errView = truncateBytePreview(rawStderr, fullLogPath)

      const afterSnapshot = await snapshotDirEntries(cwd)
      const createdFiles: string[] = []
      const artifacts: Array<{ kind: ReturnType<typeof inferArtifactKindFromPath>; title: string; path: string }> = []
      for (const [filePath, mtime] of afterSnapshot.entries()) {
        const prevMtime = beforeSnapshot.get(filePath)
        if (prevMtime === undefined || mtime > prevMtime) {
          createdFiles.push(filePath)
          if (artifacts.length < 10) {
            artifacts.push({
              kind: inferArtifactKindFromPath(filePath),
              title: path.basename(filePath),
              path: filePath
            })
          }
        }
      }

      return {
        output: {
          exitCode,
          timedOut,
          canceled,
          pythonVersion: py.version,
          cwd,
          stdout: outView.text,
          stderr: errView.text,
          truncated: outView.truncated || errView.truncated,
          createdFiles: createdFiles.slice(0, 20),
          ...(fullLogPath ? { fullLogPath } : {})
        },
        fullLogPath,
        artifacts
      }
    }
  }
}
