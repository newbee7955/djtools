import type { AssistantToolDefinition } from './registry.ts'
import { mergeAuthorizedDirs } from '../safety/authorized-dirs.ts'
import { executeControlledShell } from '../safety/shell-executor.ts'
import type { ProtectedPathOptions } from '../../services/disk-cleaner/path-guard.ts'

export function createShellExecTool(deps: {
  getAuthorizedDirs: () => readonly string[]
  getLogsDir: () => string
  protectedPaths?: ProtectedPathOptions
  nextSeq: () => number
}): AssistantToolDefinition {
  return {
    name: 'shell_exec',
    title: '执行本机 Shell 命令',
    description:
      '在受控沙箱边界内执行 PowerShell 或 CMD 命令。普通命令需审批；高危命令强警告；严禁对系统目录或受保护路径做破坏性操作。',
    pluginId: 'ai-assistant',
    riskClass: 'exec',
    trustBoundary: 'untrusted_data',
    inputSchema: {
      type: 'object',
      properties: {
        shell: { type: 'string', enum: ['powershell', 'cmd'] },
        command: { type: 'string', minLength: 1, maxLength: 8000 },
        cwd: { type: 'string', maxLength: 500 },
        timeoutSec: { type: 'integer', minimum: 1, maximum: 120 },
        purpose: { type: 'string', minLength: 1, maxLength: 300 }
      },
      required: ['shell', 'command', 'purpose'],
      additionalProperties: false
    },
    execute: async (args, context) => {
      const shell = args.shell === 'cmd' ? 'cmd' : 'powershell'
      const command = String(args.command ?? '')
      const cwd =
        typeof args.cwd === 'string' && args.cwd.trim()
          ? args.cwd.trim()
          : context.workspaceDir?.trim() || undefined
      const timeoutSec = typeof args.timeoutSec === 'number' ? args.timeoutSec : 30

      const res = await executeControlledShell({
        shell,
        command,
        cwd,
        authorizedDirs: mergeAuthorizedDirs(deps.getAuthorizedDirs(), context.workspaceDir),
        protectedPaths: deps.protectedPaths,
        logsDir: deps.getLogsDir(),
        runId: context.runId,
        seq: deps.nextSeq(),
        timeoutSec,
        signal: context.signal,
        onOutputChunk: context.onShellOutput
      })

      return {
        output: {
          exitCode: res.exitCode,
          timedOut: res.timedOut,
          canceled: res.canceled,
          cwd: res.cwd,
          stdout: res.stdout,
          stderr: res.stderr,
          truncated: res.truncated,
          ...(res.fullLogPath ? { fullLogPath: res.fullLogPath } : {})
        },
        fullLogPath: res.fullLogPath
      }
    }
  }
}
