import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { chromium } from 'playwright'
import { permitsPluginFrame, requiredCapabilities, validatePluginArguments } from '../src/main/ipc/plugin-policy.ts'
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

test('built ai-assistant plugin renders light theme, modal/dock approval, GFM markdown, process-above-answer order, scenarios, full-auto guard, and open-run intent', async (t) => {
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

  runs.set('run-intent-py', {
    id: 'run-intent-py',
    source: 'chat',
    status: 'awaiting_approval',
    title: 'Python 数据处理任务',
    mode: 'interactive',
    createdAt: Date.now(),
    steps: [{ id: 'sp1', index: 0, kind: 'agent', title: '执行脚本', status: 'awaiting_approval', toolCalls: [] }],
    artifacts: [],
    approvals: [],
    pendingApproval: {
      id: 'app-py-1',
      runId: 'run-intent-py',
      stepId: 'sp1',
      toolName: 'python_run',
      riskClass: 'exec',
      riskLevel: 'normal',
      title: '执行受控 Python 脚本',
      summary: 'Python (统计):\nprint(1)',
      args: { code: 'print(1)', purpose: '统计' },
      editableCommand: { shell: 'python', command: 'print(1)', cwd: 'D:\\Office' },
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

  const finalMarkdownAnswer = [
    '结论：**没有 Critical（严重）级事件**，已完成 `sys_event_logs` 与 `shell_exec` 排查。',
    '',
    '## Error 级（需关注程度低）',
    '',
    '| 时间 | 来源 / ID | 内容 | 判断 |',
    '|---|---|---|---|',
    '| 12-13 03:35 | Volsnap / 36 | 卷影存储达到上限 | **与 C 盘空间有关** |',
    '| 12-13 01:30 | SCM / 7000 | `AndrowsSvr` 启动失败 | 疑似卸载残留 |'
  ].join('\n')

  await page.exposeFunction('invokeAssistant', async (op, args) => {
    const channel = `plugin:assistant:${op}`
    assert.ok(
      requiredCapabilities(channel).includes('ai.assistant'),
      `${channel} must be authorized for ai.assistant`
    )
    const fakeFrame = { url: 'doujiao-plugin://ai-assistant/index.html' }
    const fakeWc = { mainFrame: fakeFrame }
    assert.equal(
      permitsPluginFrame(
        { sender: fakeWc, senderFrame: fakeFrame },
        fakeWc,
        {
          id: 'ai-assistant',
          enabled: true,
          manifest: {
            id: 'ai-assistant',
            publisher: 'doujiao-official',
            permissions: [{ capability: 'ai.assistant' }]
          }
        },
        channel
      ),
      true,
      `${channel} must pass permitsPluginFrame`
    )
    validatePluginArguments(channel, args)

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
      case 'pick-workspace-dir':
        return { canceled: false, dirPath: 'D:\\Projects\\DemoApp' }
      case 'list-sessions':
        return sessions.map((s) => ({
          id: s.id,
          title: s.title,
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
          ...(s.workspaceDir ? { workspaceDir: s.workspaceDir } : {}),
          ...(s.workspaceDir && s.workspaceAccessMode ? { workspaceAccessMode: s.workspaceAccessMode } : {}),
          messageCount: s.messages.length
        }))
      case 'create-session': {
        const inp = args[0] ?? {}
        const s = {
          id: `sess-${sessions.length + 1}`,
          title: inp.title || (inp.workspaceDir ? '工作区测试会话' : `普通对话 ${sessions.length + 1}`),
          createdAt: Date.now(),
          updatedAt: Date.now(),
          ...(inp.workspaceDir
            ? {
                workspaceDir: inp.workspaceDir,
                workspaceAccessMode: inp.workspaceAccessMode === 'full-access' ? 'full-access' : 'approval'
              }
            : {}),
          sessionTrustedWriteTools: [],
          messages: [],
          runIds: []
        }
        sessions.push(s)
        return s
      }
      case 'update-session': {
        const inp = args[0]
        const target = sessions.find((s) => s.id === inp.sessionId)
        if (!target) throw new Error('会话不存在')
        if (inp.workspaceAccessMode && target.workspaceDir) {
          target.workspaceAccessMode = inp.workspaceAccessMode
        }
        target.updatedAt = Date.now()
        return { ...target }
      }
      case 'delete-session': {
        const idx = sessions.findIndex((s) => s.id === args[0])
        if (idx >= 0) {
          sessions.splice(idx, 1)
          return true
        }
        return false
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
        const existingLog = {
          id: 'tc-log-1',
          stepId: 'st1',
          toolName: 'sys_event_logs',
          riskClass: 'read',
          trustBoundary: 'untrusted_data',
          argsSummary: '{"logName":"System"}',
          status: 'succeeded',
          outputSummary: '已读取 20 条日志',
          startedAt: Date.now() - 500,
          finishedAt: Date.now()
        }
        const pendingShell = {
          id: 'tc-shell-1',
          stepId: 'st1',
          toolName: 'shell_exec',
          riskClass: 'exec',
          trustBoundary: 'untrusted_data',
          argsSummary: '{"command":"Get-Process"}',
          status: 'awaiting_approval',
          startedAt: Date.now()
        }
        const run = {
          id: 'run-chat-1',
          source: 'chat',
          sessionId: sess.id,
          status: 'awaiting_approval',
          title: sess.title,
          mode: 'interactive',
          createdAt: Date.now(),
          steps: [
            {
              id: 'st1',
              index: 0,
              kind: 'agent',
              title: '对话处理',
              status: 'awaiting_approval',
              toolCalls: [existingLog, pendingShell]
            }
          ],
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
            triggeredAfterUntrustedData: true,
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
        r.steps[0].status = 'completed'
        if (r.steps[0].toolCalls[1]) {
          r.steps[0].toolCalls[1].status = 'succeeded'
          r.steps[0].toolCalls[1].finishedAt = Date.now()
          r.steps[0].toolCalls[1].outputSummary = '命令执行完成'
        }
        r.outputText = finalMarkdownAnswer
        if (r.sessionId) {
          const sess = sessions.find((s) => s.id === r.sessionId)
          sess.messages.push(
            {
              id: 'a-tool',
              role: 'assistant',
              content: '',
              reasoning: '需要同时查看系统事件日志并运行只读 PowerShell 统计。',
              toolCalls: [
                { id: 'tc-log-1', name: 'sys_event_logs', argumentsJson: '{"logName":"System"}' },
                { id: 'tc-shell-1', name: 'shell_exec', argumentsJson: JSON.stringify({ command: decision.editedCommand || 'Get-Process' }) }
              ],
              createdAt: Date.now()
            },
            { id: 't1', role: 'tool', toolCallId: 'tc-log-1', toolName: 'sys_event_logs', content: '{"count":12}', createdAt: Date.now() },
            { id: 't2', role: 'tool', toolCallId: 'tc-shell-1', toolName: 'shell_exec', content: '{"exitCode":0}', createdAt: Date.now() },
            { id: 'a1', role: 'assistant', content: finalMarkdownAnswer, createdAt: Date.now() }
          )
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
          outputText: ['# 本周工作周报', ...Array.from({ length: 30 }, (_, i) => `- 第 ${i + 1} 项重点进展与汇总数据`)].join('\n'),
          approvals: []
        }
        runs.set(run.id, run)
        setTimeout(() => void dispatchEventToPage({ type: 'run-status', runId: run.id, status: 'completed', run }), 20)
        return run
      }
      case 'save-task': {
        const inp = args[0]
        const saved = {
          ...inp,
          id: inp.id || `task-${tasks.length + 1}`,
          nextRunAt: Date.now() + 3600_000,
          consecutiveFailures: 0,
          createdAt: Date.now(),
          updatedAt: Date.now()
        }
        tasks.push(saved)
        return saved
      }
      case 'run-task-now': {
        const taskId = args[0]
        const task = tasks.find((t) => t.id === taskId)
        const runId = `run-sched-${runs.size + 1}`
        const runningRun = {
          id: runId,
          source: 'schedule',
          taskId,
          status: 'running',
          title: `定时：${task?.name ?? '任务'}`,
          mode: task?.mode ?? 'standard',
          createdAt: Date.now(),
          startedAt: Date.now(),
          steps: [{ id: 'st-sched', index: 0, kind: 'agent', title: '执行定时巡检', status: 'running', toolCalls: [] }],
          artifacts: [],
          approvals: []
        }
        runs.set(runId, runningRun)
        setTimeout(() => void dispatchEventToPage({ type: 'run-status', runId, status: 'running', run: runningRun }), 10)
        await new Promise((resolve) => setTimeout(resolve, 450))
        const completedRun = {
          ...runningRun,
          status: 'completed',
          finishedAt: Date.now(),
          steps: [{ id: 'st-sched', index: 0, kind: 'agent', title: '执行定时巡检', status: 'completed', summary: '巡检完成', toolCalls: [] }],
          outputText: ['# 定时巡检结果', ...Array.from({ length: 28 }, (_, i) => `- 巡检条目 ${i + 1}：状态正常`)].join('\n')
        }
        runs.set(runId, completedRun)
        if (task) {
          task.lastRun = { runId, status: 'completed', at: Date.now(), summary: '巡检完成' }
        }
        setTimeout(() => void dispatchEventToPage({ type: 'run-status', runId, status: 'completed', run: completedRun }), 10)
        return completedRun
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
        pickWorkspaceDir: () => call('pick-workspace-dir'),
        listSessions: () => call('list-sessions'),
        createSession: (i) => call('create-session', i),
        updateSession: (i) => call('update-session', i),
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

  // 0. 切换亮色主题并校验背景色确实切换为浅色 (#f8fafc -> rgb(248, 250, 252))
  await page.evaluate(() => {
    document.documentElement.setAttribute('data-theme', 'light')
    document.body.setAttribute('data-theme', 'light')
  })
  const lightBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor)
  assert.equal(lightBg, 'rgb(248, 250, 252)')

  // 1. 对话：审批居中弹窗 -> 收起查看上下文变为底部停靠条 -> 重新打开 -> 编辑命令并允许
  await page.getByPlaceholder(/输入你的办公需求/).fill('看看最近 24 小时系统事件日志有没有严重报错')
  await page.getByRole('button', { name: '发送', exact: true }).click()

  const approvalDialog = page.getByRole('dialog')
  await approvalDialog.waitFor()
  await page.getByTestId('approval-card').waitFor()
  await page.getByRole('button', { name: '收起查看上下文' }).click()
  await page.getByTestId('approval-dock').waitFor()
  assert.equal(await page.getByTestId('approval-card').count(), 0)

  await page.getByRole('button', { name: '打开确认弹窗' }).click()
  await page.getByTestId('approval-card').waitFor()
  await page.getByLabel('待审批命令').fill('Get-Process | Select-Object -First 3')
  await page.getByRole('button', { name: '允许本次' }).click()

  // 2. 验证 Markdown 格式化输出（GFM 表格 / 标题 / 加粗 / 行内代码）与顺序（执行过程在最终结果上方）
  const finalCard = page.getByTestId('assistant-final-answer')
  await finalCard.locator('table').waitFor()
  assert.equal(await finalCard.locator('h2').count(), 1)
  assert.equal(await finalCard.locator('thead th').count(), 4)
  assert.equal(await finalCard.locator('tbody tr').count(), 2)
  assert.ok((await finalCard.locator('strong').count()) >= 2)
  assert.ok((await finalCard.locator('code').count()) >= 2)
  assert.equal((await finalCard.innerText()).includes('|---|'), false)

  const processPanel = page.getByTestId('turn-process-panel')
  await processPanel.waitFor()
  const processBox = await processPanel.boundingBox()
  const finalBox = await finalCard.boundingBox()
  assert.ok(processBox && finalBox, 'processPanel 与 finalCard 应有布局坐标')
  assert.ok(processBox.y < finalBox.y, '执行过程折叠面板必须位于最终回答上方')

  // 完成后执行过程默认折叠，点击展开详情可见历史工具调用记录
  assert.equal(await processPanel.getByText('sys_event_logs').count(), 0)
  await processPanel.getByRole('button').first().click()
  await processPanel.getByText('sys_event_logs').waitFor()
  await processPanel.getByText('shell_exec').waitFor()

  assert.equal(approvalsReceived.length, 1)
  assert.equal(approvalsReceived[0].editedCommand, 'Get-Process | Select-Object -First 3')

  // 2.5 验证新建会话弹窗（选择工作目录 + 开启完全访问权限）、分组平铺展示与删除二次确认
  await page.getByRole('button', { name: '+ 新对话' }).click()
  const newSessionDialog = page.getByRole('dialog', { name: '新建对话' })
  await newSessionDialog.waitFor()
  await newSessionDialog.getByRole('button', { name: '选择文件夹...' }).click()
  await newSessionDialog.getByText('D:\\Projects\\DemoApp').waitFor()
  await newSessionDialog.getByRole('button', { name: /完全访问权限/ }).click()
  await newSessionDialog.getByRole('button', { name: '创建对话' }).click()

  await page.getByTestId('ws-group-d:\\projects\\demoapp').waitFor()
  await page.getByTestId('active-workspace-bar').waitFor()
  await page.getByTestId('flat-session-list').waitFor()
  await page.getByTestId('ws-group-d:\\projects\\demoapp').getByText('完全访问').waitFor()

  // 在顶部工作目录栏切换回标准确认，验证徽章与状态联动更新
  await page.getByTestId('active-workspace-bar').getByRole('button', { name: '标准确认' }).click()
  await page.getByTestId('ws-group-d:\\projects\\demoapp').getByText('完全访问').waitFor({ state: 'detached' })
  assert.equal(await page.getByTestId('ws-group-d:\\projects\\demoapp').getByText('完全访问').count(), 0)

  // 删除会话先弹出确认提示：点取消保留会话，点确认删除移除会话
  const wsSessionCard = page.getByTestId('ws-group-d:\\projects\\demoapp').locator('.aa-session-item').first()
  await wsSessionCard.hover()
  await wsSessionCard.getByRole('button', { name: '删除会话' }).click()
  const deleteDialog = page.getByRole('dialog', { name: '删除会话' })
  await deleteDialog.waitFor()
  await deleteDialog.getByRole('button', { name: '取消' }).click()
  await deleteDialog.waitFor({ state: 'detached' })
  assert.equal(await page.getByTestId('ws-group-d:\\projects\\demoapp').count(), 1)

  await wsSessionCard.hover()
  await wsSessionCard.getByRole('button', { name: '删除会话' }).click()
  await page.getByRole('dialog', { name: '删除会话' }).getByRole('button', { name: '确认删除' }).click()
  await page.getByTestId('ws-group-d:\\projects\\demoapp').waitFor({ state: 'detached' })
  assert.equal(await page.getByTestId('ws-group-d:\\projects\\demoapp').count(), 0)

  // 3. 办公场景运行周报并展示产出物与 Markdown 渲染
  await page.getByRole('button', { name: '办公场景' }).click()
  await page.getByRole('button', { name: '立即运行' }).click()
  await page.getByText('周报-2026-12-13.md').first().waitFor()
  await page.locator('h1', { hasText: '本周工作周报' }).waitFor()

  // 3.5 运行记录与权限：执行详情卡片与输出区域应铺满视口剩余高度（不再被 max-h-72 限制为 288px）
  await page.getByRole('button', { name: '运行记录与权限' }).click()
  await page.getByRole('button', { name: /周报 \/ 日报生成/ }).first().click()
  const detailCard = page.getByTestId('audit-run-detail-card')
  await detailCard.getByText('周报 / 日报生成').waitFor()
  const detailCardBox = await detailCard.boundingBox()
  assert.ok(detailCardBox && detailCardBox.height >= 650, `执行详情卡片应纵向铺满视口（实际高度 ${detailCardBox?.height}px）`)
  const auditOutput = page.getByTestId('audit-run-output')
  await auditOutput.waitFor()
  const auditOutputBox = await auditOutput.boundingBox()
  assert.ok(auditOutputBox && auditOutputBox.height > 295, `执行详情输出区域应自适应铺满（实际高度 ${auditOutputBox?.height}px）`)

  // 4. 定时任务：完全自动模式必须勾选风险确认才能保存
  await page.getByRole('button', { name: '定时任务', exact: true }).click()
  await page.getByRole('button', { name: '+ 新建定时任务' }).click()
  await page.getByLabel('任务名称').fill('自动巡检')
  await page.getByLabel('无人值守权限模式').selectOption('full-auto')
  await page.getByRole('button', { name: '保存任务' }).click()
  await page.getByText('开启「完全自动」模式前必须勾选风险确认').waitFor()
  await page.getByLabel(/我已知晓上述风险/).check()
  await page.getByRole('button', { name: '保存任务' }).click()
  await page.getByText('完全自动', { exact: true }).waitFor()

  // 4.5 立即试跑定时任务：展示试跑中状态与提示条，结束后可点击「查看本次结果 →」跳转至运行记录与权限并铺满输出区
  await page.getByRole('button', { name: '立即试跑' }).click()
  await page.getByRole('button', { name: '试跑中...' }).waitFor()
  const scheduleFeedback = page.getByTestId('schedule-run-feedback')
  await scheduleFeedback.waitFor()
  await scheduleFeedback.getByText(/试跑已完成/).waitFor()
  await scheduleFeedback.getByRole('button', { name: '查看本次结果 →' }).click()
  await page.getByTestId('audit-run-detail-card').getByText('定时：自动巡检').waitFor()
  const schedOutputBox = await page.getByTestId('audit-run-output').boundingBox()
  assert.ok(schedOutputBox && schedOutputBox.height > 320, `定时任务执行详情输出应铺满（实际高度 ${schedOutputBox?.height}px）`)

  // 5. open-run Intent 跳转定位到挂起审批的定时任务 Run 并弹出确认框
  await page.evaluate(() => window.__emitIntent({ type: 'open-run', runId: 'run-intent-1' }))
  await page.getByText('定时：磁盘清理检查').first().waitFor()
  await page.getByTestId('approval-card').waitFor()

  // 6. Python 脚本审批弹窗渲染 Python 专属标签与加高编辑框
  await page.evaluate(() => window.__emitIntent({ type: 'open-run', runId: 'run-intent-py' }))
  await page.getByText('脚本类型：').waitFor()
  const pyEditor = page.getByLabel('待审批 Python 脚本')
  await pyEditor.waitFor()
  assert.equal(await pyEditor.getAttribute('rows'), '8')
  await page.getByText('编辑脚本后允许会重新经过 Python AST 安全校验').waitFor()

  assert.deepEqual(errors, [])
})
