import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type {
  ApprovalAuditRecord,
  ApprovalDecisionInput,
  CommandAnalysisResult,
  CommandRiskLevel,
  PendingApprovalRequest,
  PreApprovalRule,
  RiskClass,
  RunRecord,
  SessionWorkspaceAccessMode
} from '../../../shared/assistant.ts'
import type { ProtectedPathOptions } from '../../services/disk-cleaner/path-guard.ts'
import { assertPathInsideAuthorizedDirs } from './authorized-dirs.ts'
import { analyzeCommand, type PowerShellAstParserFn } from './command-guard.ts'
import { analyzePythonScript, type PythonAnalysisResult, type PythonAstAnalyzerFn } from './python-guard.ts'

export const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000
export const FULL_AUTO_MAX_STEPS = 20
export const FULL_AUTO_MAX_COMMANDS = 10
export const FULL_AUTO_MAX_DURATION_MS = 15 * 60 * 1000
export const FULL_AUTO_MAX_SINGLE_COMMAND_SEC = 120

export interface ApprovalGateContext {
  run: RunRecord
  stepId: string
  toolName: string
  title: string
  riskClass: RiskClass
  args: Record<string, unknown>
  triggeredAfterUntrustedData: boolean
  sessionTrustedWriteTools?: Set<string>
  preApproved?: readonly PreApprovalRule[]
  authorizedDirs?: readonly string[]
  workspaceDir?: string
  workspaceAccessMode?: SessionWorkspaceAccessMode
  defaultCwd: string
  fullAutoCommandsUsed: number
  signal: AbortSignal
  astParser?: PowerShellAstParserFn
  pythonAstAnalyzer?: PythonAstAnalyzerFn
  protectedPaths?: ProtectedPathOptions
  now?: () => number
  onPendingApproval: (request: PendingApprovalRequest) => Promise<void> | void
  onResolved?: (audit: ApprovalAuditRecord) => Promise<void> | void
}

export interface ApprovalGateOutcome {
  approved: boolean
  reason?: string
  effectiveArgs: Record<string, unknown>
  riskLevel: CommandRiskLevel
}

interface Waiter {
  request: PendingApprovalRequest
  resolve: (decision: ApprovalDecisionInput | { decision: 'expired' }) => void
  timer: ReturnType<typeof setTimeout>
}

export function matchPreApproval(
  rule: PreApprovalRule,
  toolName: string,
  args: Record<string, unknown>,
  defaultCwd: string
): boolean {
  if (rule.kind === 'write') {
    if (rule.tool !== toolName) return false
    const targetDir = typeof args.targetDir === 'string' ? args.targetDir : typeof args.rootDir === 'string' ? args.rootDir : ''
    if (rule.targetDir && targetDir && rule.targetDir.toLowerCase() !== targetDir.toLowerCase()) {
      return false
    }
    if (rule.filenameTemplate && typeof args.path === 'string') {
      const prefix = rule.filenameTemplate.split('{')[0]
      if (prefix && !args.path.startsWith(prefix)) return false
    }
    return true
  }
  if (toolName !== 'shell_exec') return false
  const shell = args.shell === 'cmd' ? 'cmd' : 'powershell'
  const cmd = typeof args.command === 'string' ? args.command : ''
  const cwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : defaultCwd
  return (
    rule.shell === shell &&
    rule.exactCommand === cmd &&
    rule.cwd.toLowerCase() === cwd.toLowerCase()
  )
}

function formatSafeUrlHost(rawUrl: string): string {
  try {
    const u = new URL(rawUrl)
    return `${u.hostname} (${rawUrl})`
  } catch {
    return rawUrl
  }
}

function summarizeWriteArgs(toolName: string, args: Record<string, unknown>, workspaceDir?: string): string {
  const defaultSaveDirLabel = workspaceDir?.trim() ? workspaceDir.trim() : '（豆角默认下载目录）'
  if (toolName === 'fs_write') {
    const lines = [
      `操作：${String(args.action ?? '')}`,
      `目标路径：${String(args.path ?? '')}`
    ]
    if (typeof args.content === 'string') {
      const preview = args.content.length > 500 ? `${args.content.slice(0, 500)}\n...(共 ${args.content.length} 字符)` : args.content
      lines.push(`内容预览（${args.content.length} 字符）：\n${preview}`)
    }
    return lines.join('\n')
  }
  if (toolName === 'fs_manage') {
    const action = String(args.action ?? '')
    const lines = [`操作：${action}`, `源路径：${String(args.sourcePath ?? '')}`]
    if (action === 'trash') {
      lines.push('动作说明：将目标移入系统回收站（可从回收站恢复）')
    } else if (typeof args.destPath === 'string') {
      lines.push(`目标路径：${args.destPath}`)
    }
    return lines.join('\n')
  }
  if (toolName === 'archive_write') {
    const action = String(args.action ?? '')
    const lines = [`操作：${action}`]
    if (action === 'pack') {
      const sources = Array.isArray(args.sourcePaths) ? args.sourcePaths.map(String) : []
      lines.push(`输出压缩包：${String(args.outputPath ?? '')}`)
      lines.push(`源文件 (${sources.length} 项)：${sources.slice(0, 10).join(', ')}`)
    } else {
      lines.push(`压缩包：${String(args.archivePath ?? '')}`)
      lines.push(`解压目录：${String(args.destDir ?? '')}`)
    }
    return lines.join('\n')
  }
  if (toolName === 'net_download') {
    const saveDir = typeof args.saveDir === 'string' && args.saveDir.trim() ? args.saveDir : defaultSaveDirLabel
    const items = Array.isArray(args.items)
      ? args.items
          .map((i) => (i && typeof i === 'object' ? String((i as { url?: unknown }).url ?? '') : ''))
          .filter(Boolean)
      : typeof args.url === 'string'
        ? [args.url]
        : []
    const lines = [
      `保存目录：${saveDir}`,
      `下载项 (${items.length} 个)：`,
      ...items.slice(0, 20).map((u, i) => `${i + 1}. ${formatSafeUrlHost(u)}`)
    ]
    return lines.join('\n')
  }
  if (toolName === 'video_download') {
    const saveDir = typeof args.saveDir === 'string' && args.saveDir.trim() ? args.saveDir : defaultSaveDirLabel
    return [
      `视频链接：${String(args.url ?? '')}`,
      `画质偏好：${String(args.quality ?? 'best')}`,
      `保存目录：${saveDir}`
    ].join('\n')
  }
  if (typeof args.path === 'string') return `${toolName} -> ${args.path}`
  if (typeof args.outputPath === 'string') return `${toolName} -> ${args.outputPath}`
  if (typeof args.rootDir === 'string') return `${toolName} -> ${args.rootDir}`
  if (typeof args.text === 'string') return `${toolName} (${args.text.length} 字符)`
  return toolName
}

const SHELL_UNSAFE_FULL_ACCESS_REASON_RE =
  /注册表|系统服务|防火墙|账号|计划任务|Invoke-Expression|-EncodedCommand|scriptblock|动态命令调用|网络下载与脚本执行/i

const PYTHON_HIGH_SYSTEM_IMPORTS = new Set([
  'subprocess',
  'ctypes',
  'winreg',
  'msvcrt',
  'socket',
  'pty',
  'webbrowser'
])

const PYTHON_HIGH_SYSTEM_CALLS = new Set([
  'eval',
  'exec',
  'compile',
  '__import__',
  'builtins.eval',
  'builtins.exec',
  'builtins.__import__',
  'importlib.import_module',
  'os.system',
  'os.popen',
  'os.startfile',
  'os.spawnl',
  'os.spawnv',
  'os.execl',
  'os.execv'
])

const PROTECTED_ENV_OR_REG_RE =
  /%windir%|%systemdrive%|%userprofile%|\$env:(?:windir|systemroot|systemdrive|userprofile)|\b(?:hklm|hkcu|hkey_local_machine|registry):/i

async function areAllPathsInsideWorkspace(
  paths: string[],
  workspaceDir: string,
  protectedPaths?: ProtectedPathOptions
): Promise<boolean> {
  if (paths.length === 0) return false
  for (const rawPath of paths) {
    const trimmed = rawPath.trim()
    if (!trimmed) return false
    try {
      await assertPathInsideAuthorizedDirs(trimmed, [workspaceDir], protectedPaths)
    } catch {
      return false
    }
  }
  return true
}

async function hasPathOutsideWorkspaceInText(
  text: string,
  cwd: string,
  workspaceDir: string,
  protectedPaths?: ProtectedPathOptions
): Promise<boolean> {
  if (PROTECTED_ENV_OR_REG_RE.test(text)) return true

  const candidates: string[] = []
  const unquotedRemainder = text.replace(/"([^"\r\n]+)"|'([^'\r\n]+)'/g, (_full, dq?: string, sq?: string) => {
    let seg = (dq ?? sq ?? '').trim()
    if (!seg) return ' '
    if (/^[a-zA-Z]:\\\\/.test(seg)) {
      seg = seg.replace(/\\\\/g, '\\')
    }
    if (/^[a-zA-Z]:[\\/]/.test(seg) || /^\\\\[^\\]+\\/.test(seg)) {
      candidates.push(seg)
    } else if (/^\.\.(?:[\\/]|$)/.test(seg)) {
      candidates.push(path.win32.resolve(cwd, seg))
    }
    return ' '
  })

  const driveRe = /(?:^|[\s"'`(=,;])([a-zA-Z]:[\\/][^\s"'`<>|;,)]*)/g
  let m: RegExpExecArray | null
  while ((m = driveRe.exec(unquotedRemainder)) !== null) {
    if (m[1]) candidates.push(m[1])
  }

  const uncRe = /(?:^|[\s"'`(=,;])(\\\\[^\\\s"'`<>|;,)]+\\[^\s"'`<>|;,)]*)/g
  while ((m = uncRe.exec(unquotedRemainder)) !== null) {
    if (m[1]) candidates.push(m[1])
  }

  const parentRelRe = /(?:^|[\s"'`(=,;])(\.\.(?:[\\/][^\s"'`<>|;,)]*)?)/g
  while ((m = parentRelRe.exec(unquotedRemainder)) !== null) {
    if (m[1]) candidates.push(path.win32.resolve(cwd, m[1]))
  }

  for (const candidate of candidates) {
    try {
      await assertPathInsideAuthorizedDirs(candidate, [workspaceDir], protectedPaths)
    } catch {
      return true
    }
  }
  return false
}

async function isShellAutoApprovableInWorkspace(
  command: string,
  cwd: string,
  analysis: CommandAnalysisResult,
  workspaceDir: string,
  protectedPaths?: ProtectedPathOptions
): Promise<boolean> {
  if (analysis.riskLevel === 'blocked' || analysis.parseErrors.length > 0) return false
  if (!(await areAllPathsInsideWorkspace([cwd], workspaceDir, protectedPaths))) return false
  if (analysis.reasons.some((r) => SHELL_UNSAFE_FULL_ACCESS_REASON_RE.test(r))) return false
  if (await hasPathOutsideWorkspaceInText(command, cwd, workspaceDir, protectedPaths)) return false
  return true
}

async function isPythonAutoApprovableInWorkspace(
  code: string,
  cwd: string,
  analysis: PythonAnalysisResult,
  workspaceDir: string,
  protectedPaths?: ProtectedPathOptions
): Promise<boolean> {
  if (analysis.riskLevel === 'blocked' || analysis.parseErrors.length > 0) return false
  if (!(await areAllPathsInsideWorkspace([cwd], workspaceDir, protectedPaths))) return false
  if (analysis.imports.some((imp) => PYTHON_HIGH_SYSTEM_IMPORTS.has(imp.split('.')[0].toLowerCase()))) {
    return false
  }
  if (
    analysis.calls.some((c) => {
      const lc = c.toLowerCase()
      return PYTHON_HIGH_SYSTEM_CALLS.has(lc) || lc.startsWith('subprocess.')
    })
  ) {
    return false
  }
  if (analysis.reasons.some((r) => r.includes('内网/本机回环'))) return false
  if (await hasPathOutsideWorkspaceInText(code, cwd, workspaceDir, protectedPaths)) return false
  return true
}

async function isWriteToolScopedToWorkspace(
  toolName: string,
  args: Record<string, unknown>,
  workspaceDir: string,
  protectedPaths?: ProtectedPathOptions
): Promise<boolean> {
  let targetPaths: string[] | null = null

  if (toolName === 'fs_write') {
    targetPaths = [String(args.path ?? '')]
  } else if (toolName === 'fs_manage') {
    const action = String(args.action ?? '')
    targetPaths =
      action === 'trash'
        ? [String(args.sourcePath ?? '')]
        : [String(args.sourcePath ?? ''), String(args.destPath ?? '')]
  } else if (toolName === 'archive_write') {
    const action = String(args.action ?? '')
    targetPaths =
      action === 'pack'
        ? [...(Array.isArray(args.sourcePaths) ? args.sourcePaths.map(String) : []), String(args.outputPath ?? '')]
        : [String(args.archivePath ?? ''), String(args.destDir ?? '')]
  } else if (toolName === 'office_excel_transform') {
    targetPaths = [
      ...(Array.isArray(args.inputPaths) ? args.inputPaths.map(String) : []),
      String(args.outputPath ?? '')
    ]
  } else if (toolName === 'office_write_xlsx') {
    targetPaths = [String(args.outputPath ?? '')]
  } else if (toolName === 'office_apply_organize') {
    targetPaths = [String(args.rootDir ?? '')]
  } else if (toolName === 'net_download' || toolName === 'video_download') {
    const saveDir = typeof args.saveDir === 'string' && args.saveDir.trim() ? args.saveDir.trim() : workspaceDir
    targetPaths = [saveDir]
  }

  if (!targetPaths) return false
  return await areAllPathsInsideWorkspace(targetPaths, workspaceDir, protectedPaths)
}

export class ApprovalGate {
  private readonly waiters = new Map<string, Waiter>()
  private readonly approvalTtlMs: number

  constructor(options?: { approvalTtlMs?: number }) {
    this.approvalTtlMs = options?.approvalTtlMs ?? APPROVAL_TTL_MS
  }

  public async evaluateAndAwait(ctx: ApprovalGateContext): Promise<ApprovalGateOutcome> {
    const nowFn = ctx.now ?? Date.now
    let effectiveArgs = { ...ctx.args }
    let riskLevel: CommandRiskLevel = 'normal'
    let reasons: string[] = []
    let editableCommand: PendingApprovalRequest['editableCommand'] | undefined
    let shellAnalysis: CommandAnalysisResult | undefined
    let pythonAnalysis: PythonAnalysisResult | undefined
    let resolvedShellCwd = ctx.defaultCwd

    if (ctx.riskClass === 'read') {
      return { approved: true, effectiveArgs, riskLevel }
    }

    if (ctx.toolName === 'shell_exec') {
      const shell = effectiveArgs.shell === 'cmd' ? 'cmd' : 'powershell'
      const rawCommand = typeof effectiveArgs.command === 'string' ? effectiveArgs.command : ''
      const cwd =
        typeof effectiveArgs.cwd === 'string' && effectiveArgs.cwd.trim()
          ? effectiveArgs.cwd.trim()
          : ctx.defaultCwd
      resolvedShellCwd = cwd

      const analysis = await analyzeCommand(shell, rawCommand, {
        astParser: ctx.astParser,
        protectedPaths: ctx.protectedPaths
      })
      shellAnalysis = analysis
      riskLevel = analysis.riskLevel
      reasons = analysis.reasons
      editableCommand = { shell, command: rawCommand, cwd }

      if (riskLevel === 'blocked') {
        return {
          approved: false,
          reason: reasons.join('；') || '命令命中硬拒绝安全规则',
          effectiveArgs,
          riskLevel: 'blocked'
        }
      }
    } else if (ctx.toolName === 'python_run') {
      const code = typeof effectiveArgs.code === 'string' ? effectiveArgs.code : ''
      const cwd =
        typeof effectiveArgs.cwd === 'string' && effectiveArgs.cwd.trim()
          ? effectiveArgs.cwd.trim()
          : ctx.defaultCwd
      resolvedShellCwd = cwd

      const analysis = await analyzePythonScript(code, {
        protectedPaths: ctx.protectedPaths,
        pythonAstAnalyzer: ctx.pythonAstAnalyzer
      })
      pythonAnalysis = analysis
      riskLevel = analysis.riskLevel
      reasons = analysis.reasons
      editableCommand = { shell: 'python', command: code, cwd }

      if (riskLevel === 'blocked') {
        return {
          approved: false,
          reason: reasons.join('；') || 'Python 脚本命中硬拒绝安全规则',
          effectiveArgs,
          riskLevel: 'blocked'
        }
      }
    } else if (ctx.toolName === 'fs_manage' && effectiveArgs.action === 'trash') {
      riskLevel = 'high'
      reasons = ['将目标移入系统回收站，请仔细确认路径是否正确']
    }

    // 检查模式放行条件（高危操作永不自动放行；开启工作目录完全访问时仅自动放行工作目录范围内的非高系统风险操作）
    if (ctx.run.mode === 'interactive') {
      if (ctx.workspaceDir && ctx.workspaceAccessMode === 'full-access') {
        if (
          ctx.toolName === 'shell_exec' &&
          shellAnalysis &&
          (await isShellAutoApprovableInWorkspace(
            String(effectiveArgs.command ?? ''),
            resolvedShellCwd,
            shellAnalysis,
            ctx.workspaceDir,
            ctx.protectedPaths
          ))
        ) {
          return { approved: true, effectiveArgs, riskLevel }
        }
        if (
          ctx.toolName === 'python_run' &&
          pythonAnalysis &&
          (await isPythonAutoApprovableInWorkspace(
            String(effectiveArgs.code ?? ''),
            resolvedShellCwd,
            pythonAnalysis,
            ctx.workspaceDir,
            ctx.protectedPaths
          ))
        ) {
          return { approved: true, effectiveArgs, riskLevel }
        }
        if (
          ctx.riskClass === 'write' &&
          (await isWriteToolScopedToWorkspace(
            ctx.toolName,
            effectiveArgs,
            ctx.workspaceDir,
            ctx.protectedPaths
          ))
        ) {
          return { approved: true, effectiveArgs, riskLevel }
        }
      }
      if (ctx.riskClass === 'write' && riskLevel === 'normal' && ctx.sessionTrustedWriteTools?.has(ctx.toolName)) {
        return { approved: true, effectiveArgs, riskLevel }
      }
    } else if (ctx.run.mode === 'standard') {
      const preHit = (ctx.preApproved ?? []).some((rule) =>
        matchPreApproval(rule, ctx.toolName, effectiveArgs, ctx.defaultCwd)
      )
      if (preHit && riskLevel === 'normal') {
        return { approved: true, effectiveArgs, riskLevel }
      }
    } else if (ctx.run.mode === 'full-auto') {
      if (ctx.riskClass === 'write' && riskLevel === 'normal') {
        return { approved: true, effectiveArgs, riskLevel }
      }
      if (ctx.toolName === 'shell_exec' || ctx.toolName === 'python_run') {
        if (ctx.fullAutoCommandsUsed >= FULL_AUTO_MAX_COMMANDS) {
          return {
            approved: false,
            reason: `已达到完全自动单次命令/脚本上限（${FULL_AUTO_MAX_COMMANDS} 条）`,
            effectiveArgs,
            riskLevel
          }
        }
        if (riskLevel === 'normal') {
          return { approved: true, effectiveArgs, riskLevel }
        }
        // full-auto 下高危命令/脚本依然必须挂起等待人工审批
      }
    }

    // 需要挂起等待人工审批（可能因用户编辑命令后重新校验并再次确认而循环）
    while (true) {
      if (ctx.signal.aborted) {
        return { approved: false, reason: '运行已取消', effectiveArgs, riskLevel }
      }

      const createdAt = nowFn()
      const request: PendingApprovalRequest = {
        id: randomUUID(),
        runId: ctx.run.id,
        stepId: ctx.stepId,
        toolName: ctx.toolName,
        riskClass: ctx.riskClass,
        riskLevel,
        title: ctx.title,
        summary:
          ctx.toolName === 'shell_exec'
            ? `${editableCommand?.shell ?? 'powershell'}: ${editableCommand?.command ?? ''}`
            : ctx.toolName === 'python_run'
              ? `Python (${String(effectiveArgs.purpose ?? '脚本执行')}):\n${editableCommand?.command ?? ''}`
              : summarizeWriteArgs(ctx.toolName, effectiveArgs, ctx.workspaceDir),
        args: effectiveArgs,
        editableCommand,
        reasons,
        triggeredAfterUntrustedData: ctx.triggeredAfterUntrustedData,
        allowSessionWriteTrust: ctx.run.mode === 'interactive' && ctx.riskClass === 'write' && riskLevel === 'normal',
        createdAt,
        expiresAt: createdAt + this.approvalTtlMs
      }

      let resolveWaiter!: (decision: ApprovalDecisionInput | { decision: 'expired' }) => void
      const responsePromise = new Promise<ApprovalDecisionInput | { decision: 'expired' }>((resolve) => {
        resolveWaiter = resolve
      })

      const onAbort = () => {
        const entry = this.waiters.get(request.id)
        if (entry) {
          clearTimeout(entry.timer)
          this.waiters.delete(request.id)
        }
        resolveWaiter({
          runId: ctx.run.id,
          approvalId: request.id,
          decision: 'deny',
          reason: '运行已取消'
        })
      }
      ctx.signal.addEventListener('abort', onAbort, { once: true })

      const timer = setTimeout(() => {
        ctx.signal.removeEventListener('abort', onAbort)
        this.waiters.delete(request.id)
        resolveWaiter({ decision: 'expired' })
      }, this.approvalTtlMs)

      this.waiters.set(request.id, {
        request,
        timer,
        resolve: (res) => {
          ctx.signal.removeEventListener('abort', onAbort)
          resolveWaiter(res)
        }
      })

      try {
        await ctx.onPendingApproval(request)
      } catch (err) {
        const entry = this.waiters.get(request.id)
        if (entry) {
          clearTimeout(entry.timer)
          this.waiters.delete(request.id)
        }
        ctx.signal.removeEventListener('abort', onAbort)
        throw err
      }

      const response = await responsePromise

      if (response.decision === 'expired') {
        const audit: ApprovalAuditRecord = {
          approvalId: request.id,
          toolName: ctx.toolName,
          riskLevel,
          decision: 'expired',
          reason: '审批超过 24 小时未处理已自动取消',
          decidedAt: nowFn()
        }
        await ctx.onResolved?.(audit)
        return {
          approved: false,
          reason: audit.reason,
          effectiveArgs,
          riskLevel
        }
      }

      if (response.decision === 'deny') {
        const audit: ApprovalAuditRecord = {
          approvalId: request.id,
          toolName: ctx.toolName,
          riskLevel,
          decision: 'denied',
          reason: response.reason || '用户拒绝执行',
          decidedAt: nowFn()
        }
        await ctx.onResolved?.(audit)
        return {
          approved: false,
          reason: audit.reason,
          effectiveArgs,
          riskLevel
        }
      }

      // 用户批准：如编辑了 shell 命令或 Python 脚本，必须重新过安全校验
      if (
        ctx.toolName === 'shell_exec' &&
        typeof response.editedCommand === 'string' &&
        response.editedCommand.trim() !== String(effectiveArgs.command ?? '').trim()
      ) {
        const nextCommand = response.editedCommand.trim()
        const shell = effectiveArgs.shell === 'cmd' ? 'cmd' : 'powershell'
        const recheck = await analyzeCommand(shell, nextCommand, {
          astParser: ctx.astParser,
          protectedPaths: ctx.protectedPaths
        })
        effectiveArgs = { ...effectiveArgs, command: nextCommand }
        editableCommand = editableCommand ? { ...editableCommand, command: nextCommand } : undefined
        reasons = recheck.reasons

        if (recheck.riskLevel === 'blocked') {
          const audit: ApprovalAuditRecord = {
            approvalId: request.id,
            toolName: ctx.toolName,
            riskLevel: 'blocked',
            decision: 'denied',
            editedCommand: nextCommand,
            reason: recheck.reasons.join('；') || '编辑后的命令命中硬拒绝安全规则',
            decidedAt: nowFn()
          }
          await ctx.onResolved?.(audit)
          return {
            approved: false,
            reason: audit.reason,
            effectiveArgs,
            riskLevel: 'blocked'
          }
        }
        if (recheck.riskLevel === 'high' && riskLevel !== 'high') {
          // 编辑后升为高危，切换红框再次确认
          riskLevel = 'high'
          continue
        }
        riskLevel = recheck.riskLevel
      } else if (
        ctx.toolName === 'python_run' &&
        typeof response.editedCommand === 'string' &&
        response.editedCommand.trim() !== String(effectiveArgs.code ?? '').trim()
      ) {
        const nextCode = response.editedCommand
        const recheck = await analyzePythonScript(nextCode, {
          protectedPaths: ctx.protectedPaths,
          pythonAstAnalyzer: ctx.pythonAstAnalyzer
        })
        effectiveArgs = { ...effectiveArgs, code: nextCode }
        editableCommand = editableCommand ? { ...editableCommand, command: nextCode } : undefined
        reasons = recheck.reasons

        if (recheck.riskLevel === 'blocked') {
          const audit: ApprovalAuditRecord = {
            approvalId: request.id,
            toolName: ctx.toolName,
            riskLevel: 'blocked',
            decision: 'denied',
            editedCommand: nextCode,
            reason: recheck.reasons.join('；') || '编辑后的 Python 脚本命中硬拒绝安全规则',
            decidedAt: nowFn()
          }
          await ctx.onResolved?.(audit)
          return {
            approved: false,
            reason: audit.reason,
            effectiveArgs,
            riskLevel: 'blocked'
          }
        }
        if (recheck.riskLevel === 'high' && riskLevel !== 'high') {
          riskLevel = 'high'
          continue
        }
        riskLevel = recheck.riskLevel
      }

      if (ctx.run.mode === 'interactive' && ctx.riskClass === 'write' && riskLevel === 'normal' && response.trustWriteInSession) {
        ctx.sessionTrustedWriteTools?.add(ctx.toolName)
      }

      const audit: ApprovalAuditRecord = {
        approvalId: request.id,
        toolName: ctx.toolName,
        riskLevel,
        decision: 'approved',
        editedCommand: response.editedCommand,
        decidedAt: nowFn()
      }
      await ctx.onResolved?.(audit)
      return {
        approved: true,
        effectiveArgs,
        riskLevel
      }
    }
  }

  public submitDecision(input: ApprovalDecisionInput): boolean {
    const waiter = this.waiters.get(input.approvalId)
    if (!waiter || waiter.request.runId !== input.runId) {
      return false
    }
    clearTimeout(waiter.timer)
    this.waiters.delete(input.approvalId)
    waiter.resolve(input)
    return true
  }

  public rejectAllForRun(runId: string, reason: string): number {
    let count = 0
    for (const [id, waiter] of this.waiters.entries()) {
      if (waiter.request.runId === runId) {
        clearTimeout(waiter.timer)
        this.waiters.delete(id)
        waiter.resolve({ runId, approvalId: id, decision: 'deny', reason })
        count += 1
      }
    }
    return count
  }

  public pendingCount(): number {
    return this.waiters.size
  }
}
