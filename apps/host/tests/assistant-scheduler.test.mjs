import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { computeNextRunAt, sanitizePreApprovalRules } from '../src/main/assistant/scheduler/trigger-calc.ts'
import { AssistantScheduler } from '../src/main/assistant/scheduler/scheduler.ts'
import { AssistantStore } from '../src/main/assistant/store/assistant-store.ts'
import { AssistantRuntime } from '../src/main/assistant/runtime/assistant-runtime.ts'
import { AssistantToolRegistry } from '../src/main/assistant/tools/registry.ts'

test('computeNextRunAt handles all 6 trigger kinds including Feb 28/29 monthly clamping and weekdaysOnly', () => {
  // 1. once
  const t0 = new Date(2026, 11, 13, 10, 0, 0).getTime()
  assert.equal(computeNextRunAt({ kind: 'once', at: t0 + 60_000 }, t0), t0 + 60_000)
  assert.equal(computeNextRunAt({ kind: 'once', at: t0 - 1000 }, t0), null)

  // 2. daily weekdaysOnly (2026-12-12 is Saturday)
  const satMorning = new Date(2026, 11, 12, 8, 0, 0).getTime()
  const nextWeekday = computeNextRunAt({ kind: 'daily', hour: 9, minute: 0, weekdaysOnly: true }, satMorning)
  const nextWeekdayDate = new Date(nextWeekday)
  assert.equal(nextWeekdayDate.getDay(), 1) // Monday 2026-12-14
  assert.equal(nextWeekdayDate.getDate(), 14)

  // 3. weekly (pick Wednesday = 3)
  const nextWed = computeNextRunAt({ kind: 'weekly', days: [3], hour: 14, minute: 30 }, satMorning)
  assert.equal(new Date(nextWed).getDay(), 3)

  // 4. monthly day 31 -> Feb 28 (non-leap 2026) and Feb 29 (leap 2028)
  const jan31After = new Date(2026, 0, 31, 12, 0, 0).getTime()
  const feb2026 = new Date(computeNextRunAt({ kind: 'monthly', dayOfMonth: 31, hour: 9, minute: 0 }, jan31After))
  assert.equal(feb2026.getFullYear(), 2026)
  assert.equal(feb2026.getMonth(), 1)
  assert.equal(feb2026.getDate(), 28)

  const jan31LeapAfter = new Date(2028, 0, 31, 12, 0, 0).getTime()
  const feb2028 = new Date(computeNextRunAt({ kind: 'monthly', dayOfMonth: 31, hour: 9, minute: 0 }, jan31LeapAfter))
  assert.equal(feb2028.getFullYear(), 2028)
  assert.equal(feb2028.getMonth(), 1)
  assert.equal(feb2028.getDate(), 29)

  // 5. interval >= 15 mins
  assert.equal(computeNextRunAt({ kind: 'interval', everyMinutes: 5 }, t0), t0 + 15 * 60_000)

  // 6. startup
  assert.equal(computeNextRunAt({ kind: 'startup', delayMinutes: 3 }, t0, { startupAtMs: t0 }), t0 + 3 * 60_000)
})

test('sanitizePreApprovalRules blocks high-risk and blocked commands', async () => {
  const ok = await sanitizePreApprovalRules([
    { kind: 'write', tool: 'markdown_create', targetDir: 'D:\\Notes' },
    { kind: 'exec', shell: 'cmd', exactCommand: 'ipconfig /all', cwd: 'D:\\Notes' }
  ])
  assert.equal(ok.length, 2)

  await assert.rejects(() =>
    sanitizePreApprovalRules([{ kind: 'exec', shell: 'cmd', exactCommand: 'ipconfig && whoami', cwd: 'D:\\Notes' }])
  )
})

test('AssistantScheduler supports catchup, acPowerOnly, overlap skip, transient retry, and 3-failure auto-pause', async (t) => {
  let now = new Date(2026, 11, 13, 10, 0, 0).getTime()
  const executed = []
  const notifications = []
  let onAcPower = false
  let runningTaskId = null
  let savedTasks = [
    {
      id: 't-catchup',
      name: '补跑任务',
      enabled: true,
      trigger: { kind: 'daily', hour: 9, minute: 0, weekdaysOnly: false },
      target: { type: 'prompt', prompt: 'p1' },
      mode: 'standard',
      preApproved: [],
      missedPolicy: 'run-once',
      conditions: { acPowerOnly: false },
      notify: 'always',
      nextRunAt: now - 30 * 60_000, // 30 分钟前错过
      consecutiveFailures: 0,
      createdAt: now - 100_000,
      updatedAt: now - 100_000
    },
    {
      id: 't-ac',
      name: '插电任务',
      enabled: true,
      trigger: { kind: 'daily', hour: 10, minute: 1, weekdaysOnly: false },
      target: { type: 'prompt', prompt: 'p2' },
      mode: 'standard',
      preApproved: [],
      missedPolicy: 'skip',
      conditions: { acPowerOnly: true },
      notify: 'on-failure',
      nextRunAt: now + 60_000,
      consecutiveFailures: 0,
      createdAt: now - 100_000,
      updatedAt: now - 100_000
    }
  ]

  let mode = 'succeed' // 'succeed' | 'transient' | 'fail'
  const scheduler = new AssistantScheduler({
    loadTasks: () => structuredClone(savedTasks),
    saveTasks: async (tasks) => {
      savedTasks = structuredClone(tasks)
    },
    isPaused: () => false,
    isOnAcPower: () => onAcPower,
    isTaskRunningOrPending: (id) => runningTaskId === id,
    executeTask: async (task, reason) => {
      executed.push({ id: task.id, reason })
      if (mode === 'transient') {
        return { runId: `r-${executed.length}`, status: 'failed', transientNetworkError: true, error: 'timeout' }
      }
      if (mode === 'fail') {
        return { runId: `r-${executed.length}`, status: 'failed', transientNetworkError: false, error: 'bad' }
      }
      return { runId: `r-${executed.length}`, status: 'completed', summary: 'ok' }
    },
    onNotify: (n) => notifications.push(n),
    now: () => now,
    startupCatchupDelayMs: 5,
    transientRetryDelayMs: 15,
    maxTimerSliceMs: 60_000
  })
  t.after(() => scheduler.shutdown())

  await scheduler.start()
  // 等启动补跑触发
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(executed.length, 1)
  assert.deepEqual(executed[0], { id: 't-catchup', reason: 'catchup' })
  assert.equal(notifications.length, 1)

  // 推进 61 秒到 t-ac 正常到点（<120s 时钟跳变阈值），此时电池供电应延后
  now += 61_000
  await scheduler.onTimerTick()
  assert.equal(executed.length, 1)

  // 接通电源后补执行 t-ac
  onAcPower = true
  await scheduler.onAcPowerRestored()
  await new Promise((r) => setTimeout(r, 25))
  assert.equal(executed.length, 2)
  assert.equal(executed[1].id, 't-ac')

  // 睡眠 10 分钟唤醒后通过 onSystemResume() 触发 24h 内补跑
  const tSleep = savedTasks.find((t) => t.id === 't-catchup')
  tSleep.nextRunAt = now + 60_000
  await scheduler.reloadFromTasks(savedTasks)
  now += 10 * 60_000
  await scheduler.onSystemResume()
  await new Promise((r) => setTimeout(r, 25))
  assert.equal(executed.length, 3)
  assert.deepEqual(executed[2], { id: 't-catchup', reason: 'catchup' })

  // 重叠保护：若上一次仍在运行则跳过
  runningTaskId = 't-ac'
  const acTask = savedTasks.find((t) => t.id === 't-ac')
  acTask.nextRunAt = now - 1000
  await scheduler.reloadFromTasks(savedTasks)
  await scheduler.onTimerTick()
  assert.equal(executed.length, 3)
  assert.equal(savedTasks.find((t) => t.id === 't-ac').lastRun.status, 'skipped')
  runningTaskId = null

  // 定时触发遇瞬态网络错误 -> 在 transientRetryDelayMs 后自动补重试 1 次
  mode = 'transient'
  const tRetry = savedTasks.find((t) => t.id === 't-catchup')
  tRetry.nextRunAt = now - 500
  await scheduler.reloadFromTasks(savedTasks)
  await scheduler.onTimerTick()
  await new Promise((r) => setTimeout(r, 60))
  assert.ok(executed.some((e) => e.id === 't-catchup' && e.reason === 'retry'))

  // 连续失败 3 次自动暂停
  mode = 'fail'
  await scheduler.runTaskNow('t-ac')
  await scheduler.runTaskNow('t-ac')
  await scheduler.runTaskNow('t-ac')
  const finalAc = savedTasks.find((t) => t.id === 't-ac')
  assert.equal(finalAc.consecutiveFailures, 3)
  assert.equal(finalAc.enabled, false)
  assert.ok(notifications.some((n) => n.title.includes('已自动暂停')))
})

test('AssistantRuntime persists tasks/runs and supports promoteRunToSession', async (t) => {
  const baseDir = await mkdtemp(path.join(tmpdir(), 'dj-rt-'))
  t.after(async () => {
    await rm(baseDir, { recursive: true, force: true })
  })

  const store = new AssistantStore(baseDir)
  const reg = new AssistantToolRegistry()
  const runtime = new AssistantRuntime({
    store,
    registry: reg,
    getDriver: () => ({
      async *stream() {
        yield { type: 'text-delta', text: '测试回复' }
        yield { type: 'finish', finishReason: 'stop' }
      }
    }),
    getActiveProvider: () => ({ id: 'p1', name: 'Mock', baseUrl: 'https://mock/v1', model: 'm1', supportsVision: false }),
    pickAuthorizedDirectory: async () => null,
    getAutoStartEnabled: () => false,
    setAutoStartEnabled: () => true,
    isWhisperInstalled: () => false,
    openArtifactTarget: async () => ({ opened: true })
  })

  await runtime.init()
  const saved = await runtime.saveTask({
    name: '每日简报',
    enabled: true,
    trigger: { kind: 'daily', hour: 9, minute: 30, weekdaysOnly: true },
    target: { type: 'scenario', scenarioId: 'weekly-report', params: { days: '1' } },
    mode: 'standard',
    preApproved: [{ kind: 'write', tool: 'markdown_create', targetDir: '' }],
    missedPolicy: 'run-once',
    conditions: { acPowerOnly: false },
    notify: 'always'
  })
  assert.ok(saved.id.startsWith('task_'))
  assert.equal(runtime.listTasks().length, 1)

  await store.saveRun({
    id: 'run_promote_1',
    source: 'scenario',
    scenarioId: 'weekly-report',
    status: 'completed',
    title: '周报',
    mode: 'interactive',
    createdAt: Date.now(),
    steps: [],
    artifacts: [],
    approvals: [],
    outputText: '# 本周工作总结'
  })

  const sess = await runtime.promoteRunToSession('run_promote_1')
  assert.ok(sess.title.includes('追问'))
  assert.ok(sess.messages[0].content.includes('本周工作总结'))
  await runtime.shutdown()
})
