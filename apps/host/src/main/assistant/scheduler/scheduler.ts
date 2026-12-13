import type { RunStatus, ScheduledTask } from '../../../shared/assistant.ts'
import { computeMostRecentScheduledAt, computeNextRunAt } from './trigger-calc.ts'

export const MISSED_CATCHUP_WINDOW_MS = 24 * 60 * 60 * 1000
export const MAX_TIMER_SLICE_MS = 60_000
export const DEFAULT_STARTUP_CATCHUP_DELAY_MS = 2 * 60_000
export const DEFAULT_TRANSIENT_RETRY_DELAY_MS = 10 * 60_000
export const MAX_CONSECUTIVE_FAILURES = 3

export interface SchedulerTaskOutcome {
  runId: string
  status: RunStatus
  transientNetworkError?: boolean
  error?: string
  summary?: string
}

export interface SchedulerDeps {
  loadTasks: () => ScheduledTask[]
  saveTasks: (tasks: ScheduledTask[]) => Promise<void>
  isPaused: () => boolean
  isOnAcPower?: () => boolean
  isTaskRunningOrPending: (taskId: string) => boolean
  executeTask: (task: ScheduledTask, reason: 'scheduled' | 'catchup' | 'retry' | 'manual') => Promise<SchedulerTaskOutcome>
  onTaskUpdated?: (task: ScheduledTask) => void
  onNotify?: (input: { title: string; body: string; runId?: string; taskId: string }) => void
  now?: () => number
  startupCatchupDelayMs?: number
  transientRetryDelayMs?: number
  maxTimerSliceMs?: number
  setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimeoutFn?: (timer: ReturnType<typeof setTimeout>) => void
}

interface QueuedExecution {
  taskId: string
  reason: 'scheduled' | 'catchup' | 'retry'
  allowRetry: boolean
}

export class AssistantScheduler {
  private readonly deps: SchedulerDeps
  private tasks: ScheduledTask[] = []
  private timer: ReturnType<typeof setTimeout> | null = null
  private catchupTimers = new Set<ReturnType<typeof setTimeout>>()
  private retryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private queue: QueuedExecution[] = []
  private runningScheduled = false
  private acWaitingTaskIds = new Set<string>()
  private startupHandled = false
  private startupRanTaskIds = new Set<string>()
  private startupAtMs = 0
  private lastTickCheckAt = 0
  private stopped = false

  constructor(deps: SchedulerDeps) {
    this.deps = deps
  }

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  private setTimer(fn: () => void, ms: number): ReturnType<typeof setTimeout> {
    return (this.deps.setTimeoutFn ?? setTimeout)(fn, ms)
  }

  private clearTimer(timer: ReturnType<typeof setTimeout> | null): void {
    if (!timer) return
    ;(this.deps.clearTimeoutFn ?? clearTimeout)(timer)
  }

  public async start(): Promise<void> {
    this.stopped = false
    this.startupAtMs = this.now()
    this.lastTickCheckAt = this.startupAtMs
    this.tasks = this.deps.loadTasks()
    await this.evaluateMissedAndArm({ isStartup: true })
  }

  public async reloadFromTasks(tasks: ScheduledTask[]): Promise<void> {
    this.tasks = structuredClone(tasks)
    await this.deps.saveTasks(this.tasks)
    this.armNextTimer()
  }

  public getTasks(): ScheduledTask[] {
    return structuredClone(this.tasks)
  }

  public async onSystemResume(): Promise<void> {
    if (this.stopped) return
    await this.evaluateMissedAndArm({ isStartup: false })
  }

  public async onAcPowerRestored(): Promise<void> {
    if (this.stopped) return
    if (this.acWaitingTaskIds.size === 0) return
    const waiting = [...this.acWaitingTaskIds]
    this.acWaitingTaskIds.clear()
    for (const taskId of waiting) {
      const task = this.tasks.find((t) => t.id === taskId)
      if (task?.enabled) {
        this.enqueueExecution({ taskId, reason: 'scheduled', allowRetry: true })
      }
    }
  }

  public async onPausedChanged(paused: boolean): Promise<void> {
    if (paused) {
      this.clearTimer(this.timer)
      this.timer = null
    } else {
      await this.evaluateMissedAndArm({ isStartup: false })
    }
  }

  public async runTaskNow(taskId: string): Promise<SchedulerTaskOutcome> {
    const task = this.tasks.find((t) => t.id === taskId)
    if (!task) throw new Error('定时任务不存在')
    const outcome = await this.deps.executeTask(structuredClone(task), 'manual')
    await this.recordOutcome(task.id, outcome, false)
    return outcome
  }

  private async evaluateMissedAndArm(opts: { isStartup: boolean }): Promise<void> {
    const now = this.now()
    const catchupQueue: string[] = []
    let changed = false

    for (const task of this.tasks) {
      if (!task.enabled) continue

      if (task.trigger.kind === 'startup') {
        if (opts.isStartup && !this.startupHandled) {
          task.nextRunAt = computeNextRunAt(task.trigger, now, { startupAtMs: this.startupAtMs })
          changed = true
        }
        continue
      }

      if (task.nextRunAt !== null && task.nextRunAt <= now) {
        const missedSince = now - task.nextRunAt
        if (
          task.missedPolicy === 'run-once' &&
          task.trigger.kind !== 'interval' &&
          missedSince <= MISSED_CATCHUP_WINDOW_MS
        ) {
          catchupQueue.push(task.id)
        } else {
          task.lastRun = {
            runId: '',
            status: 'skipped',
            at: now,
            summary: '错过触发时间，按策略跳过'
          }
          this.deps.onTaskUpdated?.(structuredClone(task))
        }
        task.nextRunAt = computeNextRunAt(task.trigger, now)
        if (task.trigger.kind === 'once' && task.nextRunAt === null) {
          task.enabled = false
        }
        changed = true
      } else if (task.nextRunAt === null) {
        const mostRecent = computeMostRecentScheduledAt(task.trigger, now)
        if (
          opts.isStartup &&
          mostRecent !== null &&
          task.missedPolicy === 'run-once' &&
          now - mostRecent <= MISSED_CATCHUP_WINDOW_MS &&
          (!task.lastRun || task.lastRun.at < mostRecent)
        ) {
          catchupQueue.push(task.id)
        }
        task.nextRunAt = computeNextRunAt(task.trigger, now)
        changed = true
      }
    }

    if (opts.isStartup) this.startupHandled = true
    if (changed) await this.deps.saveTasks(this.tasks)

    if (catchupQueue.length > 0 && !this.deps.isPaused()) {
      if (opts.isStartup) {
        const delayMs = this.deps.startupCatchupDelayMs ?? DEFAULT_STARTUP_CATCHUP_DELAY_MS
        const t = this.setTimer(() => {
          this.catchupTimers.delete(t)
          if (this.stopped || this.deps.isPaused()) return
          for (const id of catchupQueue) {
            this.enqueueExecution({ taskId: id, reason: 'catchup', allowRetry: true })
          }
        }, delayMs)
        this.catchupTimers.add(t)
      } else {
        for (const id of catchupQueue) {
          this.enqueueExecution({ taskId: id, reason: 'catchup', allowRetry: true })
        }
      }
    }

    this.armNextTimer()
  }

  public armNextTimer(): void {
    this.clearTimer(this.timer)
    this.timer = null
    if (this.stopped || this.deps.isPaused()) return

    let earliest: number | null = null
    for (const task of this.tasks) {
      if (!task.enabled || task.nextRunAt === null) continue
      if (earliest === null || task.nextRunAt < earliest) {
        earliest = task.nextRunAt
      }
    }
    if (earliest === null) return

    const now = this.now()
    const rawDelay = Math.max(0, earliest - now)
    const sliceLimit = this.deps.maxTimerSliceMs ?? MAX_TIMER_SLICE_MS
    const waitMs = Math.min(rawDelay, sliceLimit)

    this.timer = this.setTimer(() => {
      void this.onTimerTick()
    }, waitMs)
  }

  public async onTimerTick(): Promise<void> {
    if (this.stopped || this.deps.isPaused()) return
    const now = this.now()

    // 检测系统时间大幅跳变（> 2 分钟向前或向后）
    if (this.lastTickCheckAt > 0 && Math.abs(now - this.lastTickCheckAt) > 120_000) {
      this.lastTickCheckAt = now
      await this.evaluateMissedAndArm({ isStartup: false })
      return
    }
    this.lastTickCheckAt = now

    let changed = false
    for (const task of this.tasks) {
      if (!task.enabled || task.nextRunAt === null) continue
      if (task.nextRunAt > now) continue

      const dueAt = task.nextRunAt
      if (task.trigger.kind === 'startup') {
        this.startupRanTaskIds.add(task.id)
        task.nextRunAt = null
      } else if (task.trigger.kind === 'once') {
        task.nextRunAt = null
        task.enabled = false
      } else {
        task.nextRunAt = computeNextRunAt(task.trigger, Math.max(now, dueAt))
      }
      changed = true

      if (this.deps.isTaskRunningOrPending(task.id)) {
        task.lastRun = {
          runId: '',
          status: 'skipped',
          at: now,
          summary: '上一次执行或待审批尚未结束，跳过本次触发'
        }
        this.deps.onTaskUpdated?.(structuredClone(task))
        continue
      }

      if (task.conditions.acPowerOnly && this.deps.isOnAcPower && !this.deps.isOnAcPower()) {
        this.acWaitingTaskIds.add(task.id)
        task.lastRun = {
          runId: '',
          status: 'skipped',
          at: now,
          summary: '当前使用电池供电，等待接通电源后执行'
        }
        this.deps.onTaskUpdated?.(structuredClone(task))
        continue
      }

      this.enqueueExecution({ taskId: task.id, reason: 'scheduled', allowRetry: true })
    }

    if (changed) {
      await this.deps.saveTasks(this.tasks)
    }
    this.armNextTimer()
  }

  private enqueueExecution(job: QueuedExecution): void {
    if (this.queue.some((q) => q.taskId === job.taskId)) return
    this.queue.push(job)
    void this.drainQueue()
  }

  private async drainQueue(): Promise<void> {
    if (this.runningScheduled || this.stopped) return
    this.runningScheduled = true
    try {
      while (!this.stopped && this.queue.length > 0) {
        if (this.deps.isPaused()) {
          this.queue = []
          break
        }
        const job = this.queue.shift()!
        const task = this.tasks.find((t) => t.id === job.taskId)
        if (!task || !task.enabled) continue
        if (this.deps.isTaskRunningOrPending(task.id)) continue

        const outcome = await this.deps.executeTask(structuredClone(task), job.reason)
        await this.recordOutcome(task.id, outcome, job.allowRetry)
      }
    } finally {
      this.runningScheduled = false
    }
  }

  private async recordOutcome(taskId: string, outcome: SchedulerTaskOutcome, allowRetry: boolean): Promise<void> {
    const task = this.tasks.find((t) => t.id === taskId)
    if (!task) return
    const now = this.now()

    task.lastRun = {
      runId: outcome.runId,
      status: outcome.status,
      at: now,
      summary: outcome.summary ?? outcome.error
    }

    if (outcome.status === 'completed') {
      task.consecutiveFailures = 0
      if (task.notify === 'always') {
        this.deps.onNotify?.({
          title: `定时任务完成：${task.name}`,
          body: outcome.summary || '任务已顺利完成，点击查看详情',
          runId: outcome.runId,
          taskId: task.id
        })
      }
    } else if (outcome.status === 'failed') {
      if (allowRetry && outcome.transientNetworkError && !this.stopped && task.enabled) {
        const retryMs = this.deps.transientRetryDelayMs ?? DEFAULT_TRANSIENT_RETRY_DELAY_MS
        const existing = this.retryTimers.get(task.id)
        if (existing) this.clearTimer(existing)
        const t = this.setTimer(() => {
          this.retryTimers.delete(task.id)
          if (!this.stopped && !this.deps.isPaused()) {
            this.enqueueExecution({ taskId: task.id, reason: 'retry', allowRetry: false })
          }
        }, retryMs)
        this.retryTimers.set(task.id, t)
      } else {
        task.consecutiveFailures += 1
        if (task.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          task.enabled = false
          task.nextRunAt = null
          this.deps.onNotify?.({
            title: `定时任务已自动暂停：${task.name}`,
            body: `连续失败 ${task.consecutiveFailures} 次（${outcome.error || '执行异常'}），请检查后重新启用`,
            runId: outcome.runId,
            taskId: task.id
          })
        } else if (task.notify !== 'never') {
          this.deps.onNotify?.({
            title: `定时任务失败：${task.name}`,
            body: outcome.error || '执行失败，点击查看详情',
            runId: outcome.runId,
            taskId: task.id
          })
        }
      }
    }

    await this.deps.saveTasks(this.tasks)
    this.deps.onTaskUpdated?.(structuredClone(task))
  }

  public shutdown(): void {
    this.stopped = true
    this.clearTimer(this.timer)
    this.timer = null
    for (const t of this.catchupTimers) this.clearTimer(t)
    this.catchupTimers.clear()
    for (const t of this.retryTimers.values()) this.clearTimer(t)
    this.retryTimers.clear()
    this.queue = []
  }
}
