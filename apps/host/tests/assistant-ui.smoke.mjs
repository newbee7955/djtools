import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { chromium } from 'playwright'
import { validatePluginArguments } from '../src/main/ipc/plugin-policy.ts'
import { createScenarioDefinitions, toScenarioDescriptors } from '../src/main/assistant/scenarios/index.ts'

function findBrowserExecutable() {
  const candidates = [
    process.env.AI_UI_CHROMIUM,
    process.env.CHROMIUM_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
  ]
  return candidates.find((p) => p && existsSync(p))
}

test('built ai-assistant plugin renders chat approval, scenarios, full-auto schedule guard, and open-run intent', async (t) => {
  const dist = resolve(import.meta.dirname, '../../../plugins/ai-assistant/dist')
  assert.ok(existsSync(join(dist, 'index.html')), '请先构建 plugins/ai-assistant')

  const scenarioDescs = toScenarioDescriptors(createScenarioDefinitions({ getAuthorizedDirs: () => ['D:\\Office'] }))
  const sessions = []
  const tasks = []
  const runs = new Map()
  const approvalsReceived = []
  const errors = []

  // 预设一条带挂起审批的定时任务 Run 用于测试 open-run Intent
  runs.set('run-intent-1', {
    id: 'run-intent-1',
    source: 'schedule',
    taskId: 't-1',
    status: 'awaiting_approval',
    title: '定时：磁盘清理检查',
    mode: 'standard',
    createdAt: Date.now(),
    steps: [{ id: 's1', index: 0, kind: 'agent', title: '执行检查', status: 'awaiting_approval', toolCalls: [] }],
    artifacts: [],
    approvals: [],
    pendingApproval: {
      id: 'app-intent-1',
      runId: 'run-intent-1',
      stepId: 's1',
      toolName: 'shell_exec',
      riskClass: 'exec',
      riskLevel: 'normal',
      title: '执行本机 Shell 命令',
      summary: 'powershell: ipconfig /flushdns',
      args: { shell: 'powershell', command: 'ipconfig /flushdns' },
      editableCommand: { shell: 'powershell', command: 'ipconfig /flushdns', cwd: 'D:\\Office' },
      reasons: [],
      triggeredAfterUntrustedData: false,
      allowSessionWriteTrust: false,
      createdAt: Date.now(),
      expiresAt: Date.now() + 3600_000
    }
  })

  const executablePath = findBrowserExecutable()
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {})
  })
  t.after(async () => {
    await browser.close()
  })

  const page = await browser.newPage({ viewport: { width: 1200, height: 820 } })
  page.setDefaultTimeout(8000)
  page.on('pageerror', (err) => errors.push(err.message))

  await page.route('**/*', (route) => {
    const { origin, pathname } = new URL(route.request().url())
    if (origin !== 'http://fixture.local' || !/^\/(?:index\.html|assets\/[\w.-]+\.(?:css|js))$/.test(pathname)) {
      return route.abort()
    }
    return route.fulfill({ path: join(dist, pathname) })
  })

  const dispatchEventToPage = async (ev) => {
    await page.evaluate((payload) => {
      window.__emitAssistantEvent?.(payload)
    }, ev)
  }

  await page.exposeFunction('invokeAssistant', (op, args) => {
    validatePluginArguments(`plugin:assistant:${op}`, args)

    switch (op) {
      case 'get-status':
        return {
          authorizedDirs: ['D:\\Office'],
          schedulerPaused: false,
          autoStartEnabled: false,
          activeProvider: { id: 'p1', name: 'Mock模型', model: 'qwen-test', supportsVision: false },
          toolCallingProbe: { status: 'supported', providerKey: 'p1', model: 'qwen-test', reasoningInToolLoop: false, checkedAt: Date.now() },
          tools: [],
          runningCount: 0,
          pendingApprovalCount: 1,
          whisperInstalled: true
        }
      case 'list-sessions':
        return sessions.map((s) => ({
          id: s.id,
          title: s.title,
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
          messageCount: s.messages.length
        }))
      case 'create-session': {
        const s = {
          id: `sess-${sessions.length + 1}`,
          title: args[0]?.title || '新对话',
          createdAt: Date.now(),
          updatedAt: Date.now(),
          sessionTrustedWriteTools: [],
          messages: [],
          runIds: []
        }
        sessions.push(s)
        return s
      }
      case 'get-session':
        return sessions.find((s) => s.id === args[0]) ?? null
      case 'list-scenarios':
        return scenarioDescs
      case 'list-tasks':
        return tasks
      case 'list-runs':
        return Array.from(runs.values()).map((r) => ({
          id: r.id,
          source: r.source,
          status: r.status,
          title: r.title,
          mode: r.mode,
          createdAt: r.createdAt,
          artifactCount: r.artifacts.length,
          hasPendingApproval: Boolean(r.pendingApproval)
        }))
      case 'get-run':
        return runs.get(args[0]) ?? null
      case 'send-message': {
        const inp = args[0]
        const sess = sessions.find((s) => s.id === inp.sessionId)
        sess.messages.push({ id: 'u1', role: 'user', content: inp.text, createdAt: Date.now() })
        const run = {
          id: 'run-chat-1',
          source: 'chat',
          sessionId: sess.id,
          status: 'awaiting_approval',
          title: sess.title,
          mode: 'interactive',
          createdAt: Date.now(),
          steps: [{ id: 'st1', index: 0, kind: 'agent', title: '对话处理', status: 'awaiting_approval', toolCalls: [] }],
          artifacts: [],
          approvals: [],
          pendingApproval: {
            id: 'app-chat-1',
            runId: 'run-chat-1',
            stepId: 'st1',
            toolName: 'shell_exec',
            riskClass: 'exec',
            riskLevel: 'normal',
            title: '执行本机 Shell 命令',
            summary: 'powershell: Get-Process',
            args: { shell: 'powershell', command: 'Get-Process' },
            editableCommand: { shell: 'powershell', command: 'Get-Process', cwd: 'D:\\Office' },
            reasons: ['常规诊断命令'],
            triggeredAfterUntrustedData: false,
            allowSessionWriteTrust: false,
            createdAt: Date.now(),
            expiresAt: Date.now() + 3600_000
          }
        }
        runs.set(run.id, run)
        setTimeout(() => void dispatchEventToPage({ type: 'approval-required', runId: run.id, approval: run.pendingApproval }), 30)
        return run
      }
      case 'approve-action': {
        const decision = args[0]
        approvalsReceived.push(decision)
        const r = runs.get(decision.runId)
        r.pendingApproval = undefined
        r.status = 'completed'
        r.outputText = '命令执行完成，已整理结果。'
        if (r.sessionId) {
          const sess = sessions.find((s) => s.id === r.sessionId)
          sess.messages.push({ id: 'a1', role: 'assistant', content: r.outputText, createdAt: Date.now() })
        }
        setTimeout(() => void dispatchEventToPage({ type: 'run-status', runId: r.id, status: 'completed', run: r }), 20)
        return { accepted: true }
      }
      case 'run-scenario': {
        const inp = args[0]
        const run = {
          id: 'run-sc-1',
          source: 'scenario',
          scenarioId: inp.scenarioId,
          status: 'completed',
          title: '周报 / 日报生成',
          mode: 'interactive',
          createdAt: Date.now(),
          steps: [
            { id: 'collect', index: 0, kind: 'tool', title: '收集近期工作记录', status: 'completed', summary: '收集完成', toolCalls: [] },
            { id: 'save', index: 1, kind: 'tool', title: '保存汇报结果', status: 'completed', summary: '已保存', toolCalls: [] }
          ],
          artifacts: [{ id: 'art-1', kind: 'markdown', title: '周报-2026-12-13.md', path: '周报-2026-12-13.md', createdAt: Date.now() }],
          outputText: '# 本周工作周报\n- 顺利完成',
          approvals: []
        }
        runs.set(run.id, run)
        setTimeout(() => void dispatchEventToPage({ type: 'run-status', runId: run.id, status: 'completed', run }), 20)
        return run
      }
      case 'save-task': {
        const inp = args[0]
        const saved = {
          id: `task-${tasks.length + 1}`,
          ...inp,
          nextRunAt: Date.now() + 3600_000,
          consecutiveFailures: 0,
          createdAt: Date.now(),
          updatedAt: Date.now()
        }
        tasks.push(saved)
        return saved
      }
      default:
        return null
    }
  })

  await page.addInitScript(() => {
    const eventListeners = new Set()
    const intentListeners = new Set()
    window.__emitAssistantEvent = (ev) => {
      for (const fn of eventListeners) fn(ev)
    }
    window.__emitIntent = (intent) => {
      for (const fn of intentListeners) fn(intent)
    }
    const call = (op, ...args) => window.invokeAssistant(op, args)
    window.doujiaoSDK = {
      version: '2.0.0',
      pluginId: 'ai-assistant',
      ui: { notify: () => {} },
      lifecycle: {
        register: () => {},
        onIntent: (cb) => {
          intentListeners.add(cb)
          return () => intentListeners.delete(cb)
        }
      },
      assistant: {
        getStatus: () => call('get-status'),
        probeToolCalling: (id) => call('probe-tool-calling', id),
        addAuthorizedDir: () => call('add-authorized-dir'),
        removeAuthorizedDir: (d) => call('remove-authorized-dir', d),
        listSessions: () => call('list-sessions'),
        createSession: (i) => call('create-session', i),
        getSession: (id) => call('get-session', id),
        deleteSession: (id) => call('delete-session', id),
        sendMessage: (i) => call('send-message', i),
        promoteRunToSession: (id) => call('promote-run-to-session', id),
        listScenarios: () => call('list-scenarios'),
        runScenario: (i) => call('run-scenario', i),
        getRun: (id) => call('get-run', id),
        listRuns: (f) => call('list-runs', f),
        approveAction: (i) => call('approve-action', i),
        cancelRun: (id) => call('cancel-run', id),
        undoOrganize: (id) => call('undo-organize', id),
        listTasks: () => call('list-tasks'),
        saveTask: (i) => call('save-task', i),
        deleteTask: (id) => call('delete-task', id),
        toggleTask: (id, en) => call('toggle-task', id, en),
        runTaskNow: (id) => call('run-task-now', id),
        setSchedulerPaused: (p) => call('set-scheduler-paused', p),
        enableAutoStart: () => call('enable-auto-start'),
        openArtifact: (i) => call('open-artifact', i),
        onEvent: (cb) => {
          eventListeners.add(cb)
          return () => eventListeners.delete(cb)
        }
      }
    }
  })

  await page.goto('http://fixture.local/index.html')
  await page.getByText('Mock模型 (qwen-test)').waitFor()

  // 1. 对话与内联审批（编辑命令后允许）
  await page.getByPlaceholder(/输入你的办公需求/).fill('检查当前进程')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  const approvalCard = page.getByTestId('approval-card')
  await approvalCard.waitFor()
  await page.getByLabel('待审批命令').fill('Get-Process | Select-Object -First 3')
  await page.getByRole('button', { name: '允许本次' }).click()
  await page.getByText('命令执行完成，已整理结果。').waitFor()
  assert.equal(approvalsReceived.length, 1)
  assert.equal(approvalsReceived[0].editedCommand, 'Get-Process | Select-Object -First 3')

  // 2. 办公场景运行周报并展示产出物
  await page.getByRole('button', { name: '办公场景' }).click()
  await page.getByRole('button', { name: '立即运行' }).click()
  await page.getByText('周报-2026-12-13.md').first().waitFor()

  // 3. 定时任务：完全自动模式必须勾选风险确认才能保存
  await page.getByRole('button', { name: '定时任务', exact: true }).click()
  await page.getByRole('button', { name: '+ 新建定时任务' }).click()
  await page.getByLabel('任务名称').fill('自动巡检')
  await page.getByLabel('无人值守权限模式').selectOption('full-auto')
  await page.getByRole('button', { name: '保存任务' }).click()
  await page.getByText('开启「完全自动」模式前必须勾选风险确认').waitFor()
  await page.getByLabel(/我已知晓上述风险/).check()
  await page.getByRole('button', { name: '保存任务' }).click()
  await page.getByText('完全自动', { exact: true }).waitFor()

  // 4. open-run Intent 跳转定位到挂起审批的定时任务 Run
  await page.evaluate(() => window.__emitIntent({ type: 'open-run', runId: 'run-intent-1' }))
  await page.getByText('定时：磁盘清理检查').first().waitFor()
  await page.getByTestId('approval-card').waitFor()

  assert.deepEqual(errors, [])
})
