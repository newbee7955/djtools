import { randomUUID } from 'node:crypto'
import type {
  ApprovalAuditRecord,
  ApprovalDecisionInput,
  CommandRiskLevel,
  PendingApprovalRequest,
  PreApprovalRule,
  RiskClass,
  RunRecord
} from '../../../shared/assistant.ts'
import type { ProtectedPathOptions } from '../../services/disk-cleaner/path-guard.ts'
import { analyzeCommand, type PowerShellAstParserFn } from './command-guard.ts'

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
  defaultCwd: string
  fullAutoCommandsUsed: number
  signal: AbortSignal
  astParser?: PowerShellAstParserFn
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

function summarizeWriteArgs(toolName: string, args: Record<string, unknown>): string {
  if (typeof args.path === 'string') return `${toolName} -> ${args.path}`
  if (typeof args.outputPath === 'string') return `${toolName} -> ${args.outputPath}`
  if (typeof args.rootDir === 'string') return `${toolName} -> ${args.rootDir}`
  if (typeof args.text === 'string') return `${toolName} (${args.text.length} 字符)`
  return toolName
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

      const analysis = await analyzeCommand(shell, rawCommand, {
        astParser: ctx.astParser,
        protectedPaths: ctx.protectedPaths
      })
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
    }

    // 检查模式放行条件
    if (ctx.run.mode === 'interactive') {
      if (ctx.riskClass === 'write' && ctx.sessionTrustedWriteTools?.has(ctx.toolName)) {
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
      if (ctx.riskClass === 'write') {
        return { approved: true, effectiveArgs, riskLevel }
      }
      if (ctx.toolName === 'shell_exec') {
        if (ctx.fullAutoCommandsUsed >= FULL_AUTO_MAX_COMMANDS) {
          return {
            approved: false,
            reason: `已达到完全自动单次命令上限（${FULL_AUTO_MAX_COMMANDS} 条）`,
            effectiveArgs,
            riskLevel
          }
        }
        if (riskLevel === 'normal') {
          return { approved: true, effectiveArgs, riskLevel }
        }
        // full-auto 下高危命令依然必须挂起等待人工审批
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
            : summarizeWriteArgs(ctx.toolName, effectiveArgs),
        args: effectiveArgs,
        editableCommand,
        reasons,
        triggeredAfterUntrustedData: ctx.triggeredAfterUntrustedData,
        allowSessionWriteTrust: ctx.run.mode === 'interactive' && ctx.riskClass === 'write',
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

      // 用户批准：如编辑了 shell 命令，必须重新过 CommandGuard 校验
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
      }

      if (ctx.run.mode === 'interactive' && ctx.riskClass === 'write' && response.trustWriteInSession) {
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
