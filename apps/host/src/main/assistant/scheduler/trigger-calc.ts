import type { PreApprovalRule, TriggerConfig } from '../../../shared/assistant.ts'
import { analyzeCommand, type PowerShellAstParserFn } from '../safety/command-guard.ts'
import type { ProtectedPathOptions } from '../../services/disk-cleaner/path-guard.ts'

export function daysInLocalMonth(year: number, monthIndex: number): number {
  return new Date(year, monthIndex + 1, 0).getDate()
}

function toJsWeekday(day1To7: number): number {
  // 支持 1..7 (1=周一 .. 7=周日) 以及 0=周日
  const mod = ((Math.trunc(day1To7) % 7) + 7) % 7
  return mod
}

export function computeNextRunAt(
  trigger: TriggerConfig,
  afterMs: number,
  options?: { startupAtMs?: number; alreadyRanInSession?: boolean }
): number | null {
  if (trigger.kind === 'once') {
    return trigger.at > afterMs ? trigger.at : null
  }

  if (trigger.kind === 'interval') {
    const mins = Math.max(15, Math.round(trigger.everyMinutes))
    return afterMs + mins * 60_000
  }

  if (trigger.kind === 'startup') {
    if (options?.alreadyRanInSession) return null
    const base = options?.startupAtMs ?? afterMs
    const delayMins = Math.min(30, Math.max(1, Math.round(trigger.delayMinutes)))
    const target = base + delayMins * 60_000
    return target > afterMs ? target : afterMs + 1000
  }

  const baseDate = new Date(afterMs)

  if (trigger.kind === 'daily') {
    for (let offset = 0; offset <= 10; offset++) {
      const candidate = new Date(
        baseDate.getFullYear(),
        baseDate.getMonth(),
        baseDate.getDate() + offset,
        trigger.hour,
        trigger.minute,
        0,
        0
      )
      const ts = candidate.getTime()
      if (ts <= afterMs) continue
      if (trigger.weekdaysOnly) {
        const dow = candidate.getDay()
        if (dow === 0 || dow === 6) continue
      }
      return ts
    }
    return null
  }

  if (trigger.kind === 'weekly') {
    const allowedDays = new Set(
      (trigger.days.length > 0 ? trigger.days : [1]).map(toJsWeekday)
    )
    for (let offset = 0; offset <= 14; offset++) {
      const candidate = new Date(
        baseDate.getFullYear(),
        baseDate.getMonth(),
        baseDate.getDate() + offset,
        trigger.hour,
        trigger.minute,
        0,
        0
      )
      const ts = candidate.getTime()
      if (ts <= afterMs) continue
      if (!allowedDays.has(candidate.getDay())) continue
      return ts
    }
    return null
  }

  // monthly: 若当月无 29/30/31 日，自动落在该月最后一天
  const desiredDay = Math.min(31, Math.max(1, Math.round(trigger.dayOfMonth)))
  for (let monthOffset = 0; monthOffset <= 24; monthOffset++) {
    const probe = new Date(baseDate.getFullYear(), baseDate.getMonth() + monthOffset, 1)
    const y = probe.getFullYear()
    const m = probe.getMonth()
    const actualDay = Math.min(desiredDay, daysInLocalMonth(y, m))
    const candidate = new Date(y, m, actualDay, trigger.hour, trigger.minute, 0, 0)
    const ts = candidate.getTime()
    if (ts > afterMs) return ts
  }
  return null
}

/**
 * 计算在 beforeMs（包含）之前最近一次本应触发的时间点，用于判断 24h 内错过补跑。
 */
export function computeMostRecentScheduledAt(trigger: TriggerConfig, beforeMs: number): number | null {
  if (trigger.kind === 'once') {
    return trigger.at <= beforeMs ? trigger.at : null
  }
  if (trigger.kind === 'interval' || trigger.kind === 'startup') {
    return null
  }

  const baseDate = new Date(beforeMs)

  if (trigger.kind === 'daily') {
    for (let offset = 0; offset <= 10; offset++) {
      const candidate = new Date(
        baseDate.getFullYear(),
        baseDate.getMonth(),
        baseDate.getDate() - offset,
        trigger.hour,
        trigger.minute,
        0,
        0
      )
      const ts = candidate.getTime()
      if (ts > beforeMs) continue
      if (trigger.weekdaysOnly) {
        const dow = candidate.getDay()
        if (dow === 0 || dow === 6) continue
      }
      return ts
    }
    return null
  }

  if (trigger.kind === 'weekly') {
    const allowedDays = new Set((trigger.days.length > 0 ? trigger.days : [1]).map(toJsWeekday))
    for (let offset = 0; offset <= 14; offset++) {
      const candidate = new Date(
        baseDate.getFullYear(),
        baseDate.getMonth(),
        baseDate.getDate() - offset,
        trigger.hour,
        trigger.minute,
        0,
        0
      )
      const ts = candidate.getTime()
      if (ts > beforeMs) continue
      if (!allowedDays.has(candidate.getDay())) continue
      return ts
    }
    return null
  }

  const desiredDay = Math.min(31, Math.max(1, Math.round(trigger.dayOfMonth)))
  for (let monthOffset = 0; monthOffset <= 12; monthOffset++) {
    const probe = new Date(baseDate.getFullYear(), baseDate.getMonth() - monthOffset, 1)
    const y = probe.getFullYear()
    const m = probe.getMonth()
    const actualDay = Math.min(desiredDay, daysInLocalMonth(y, m))
    const candidate = new Date(y, m, actualDay, trigger.hour, trigger.minute, 0, 0)
    const ts = candidate.getTime()
    if (ts <= beforeMs) return ts
  }
  return null
}

/**
 * 校验标准模式预批准条目：严禁高危或硬拒绝命令进入 preApproved。
 */
export async function sanitizePreApprovalRules(
  rules: readonly PreApprovalRule[],
  options?: { astParser?: PowerShellAstParserFn; protectedPaths?: ProtectedPathOptions }
): Promise<PreApprovalRule[]> {
  const safe: PreApprovalRule[] = []
  for (const rule of rules) {
    if (rule.kind === 'write') {
      if (rule.tool && typeof rule.tool === 'string') {
        safe.push({
          kind: 'write',
          tool: rule.tool,
          targetDir: typeof rule.targetDir === 'string' ? rule.targetDir : '',
          ...(rule.filenameTemplate ? { filenameTemplate: rule.filenameTemplate } : {})
        })
      }
      continue
    }
    if (rule.kind === 'exec') {
      const analysis = await analyzeCommand(rule.shell, rule.exactCommand, options)
      if (analysis.riskLevel !== 'normal') {
        throw new Error(`高危或禁止的命令不允许加入定时预批准清单：${analysis.reasons.join('；')}`)
      }
      safe.push({
        kind: 'exec',
        shell: rule.shell,
        exactCommand: rule.exactCommand,
        cwd: rule.cwd
      })
    }
  }
  return safe
}
