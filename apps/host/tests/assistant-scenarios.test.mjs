import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import * as XLSX from 'xlsx'
import { AssistantStore } from '../src/main/assistant/store/assistant-store.ts'
import { AssistantToolRegistry } from '../src/main/assistant/tools/registry.ts'
import { createLinkageTools, ENCRYPTED_NOTE_HEADER } from '../src/main/assistant/tools/linkage-tools.ts'
import { OfficeWorkerClient, createOfficeTools } from '../src/main/assistant/tools/office-tools.ts'
import { officePlanOrganize, officeUndoOrganize } from '../src/main/assistant/worker/office-core.ts'
import { createScenarioDefinitions, findScenarioDefinition } from '../src/main/assistant/scenarios/index.ts'
import { runScenarioWorkflow } from '../src/main/assistant/workflow/scenario-runner.ts'

test('AssistantStore persists config/runs/tasks atomically and trims old runs', async (t) => {
  const baseDir = await mkdtemp(path.join(tmpdir(), 'dj-store-'))
  t.after(async () => {
    await rm(baseDir, { recursive: true, force: true })
  })

  const store = new AssistantStore(baseDir)
  await store.init()

  await store.updateConfig((c) => {
    c.authorizedDirs.push('D:\\Office')
  })
  assert.deepEqual(store.getConfig().authorizedDirs, ['D:\\Office'])

  // 写入 52 条同一 task 的已完成 Run，应该只保留最近 50 条
  const now = Date.now()
  for (let i = 0; i < 52; i++) {
    await store.saveRun(
      {
        id: `run_t_${i}`,
        source: 'schedule',
        taskId: 'task-1',
        status: 'completed',
        title: `Run ${i}`,
        mode: 'standard',
        createdAt: now - (60 - i) * 1000,
        steps: [],
        artifacts: [],
        approvals: []
      },
      now
    )
  }
  const kept = store.listRuns({ taskId: 'task-1', limit: 100 })
  assert.equal(kept.length, 50)
  assert.equal(kept[0].id, 'run_t_51')

  const reopened = new AssistantStore(baseDir)
  await reopened.init()
  assert.equal(reopened.listRuns({ taskId: 'task-1', limit: 100 }).length, 50)
  assert.deepEqual(reopened.getConfig().authorizedDirs, ['D:\\Office'])
})

test('collect_recent_sources skips encrypted notepad files and private KB entries', async () => {
  const reg = new AssistantToolRegistry()
  for (const tool of createLinkageTools({
    getAuthorizedDirs: () => [],
    recentSources: {
      listNotes: async () => [
        { path: 'secret.txt', updatedAt: Date.now(), content: `${ENCRYPTED_NOTE_HEADER}\nabc\n---END DOUJIAO ENCRYPTED NOTE v1---` },
        { path: 'work.txt', updatedAt: Date.now(), content: '完成接口联调' }
      ],
      listKbEntries: async () => [
        { path: 'private.md', title: '私密记录', updatedAt: Date.now(), snippet: '绝密', privacy: 'private' },
        { path: 'public.md', title: '项目记录', updatedAt: Date.now(), snippet: '周会纪要', privacy: 'normal' }
      ],
      listClipboard: async () => [{ id: '1', text: '修复构建脚本', timestamp: Date.now() }],
      listMarkdown: async () => [{ path: 'plan.md', updatedAt: Date.now(), content: '# 计划' }]
    }
  })) {
    reg.register(tool)
  }

  const out = await reg.executeDirect('collect_recent_sources', { days: 7 }, { runId: 'r1', stepId: 's1' })
  const data = out.output
  assert.equal(data.skippedEncryptedNotes, 1)
  assert.equal(data.skippedPrivateKb, 1)
  assert.equal(data.notepad.length, 1)
  assert.equal(data.notepad[0].path, 'work.txt')
  assert.equal(data.kb.length, 1)
  assert.equal(data.kb[0].path, 'public.md')
})

test('officeWorker executes deterministic Excel merge/diff/stats and reversible folder organize', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'dj-office-'))
  const workDir = path.join(root, 'workspace')
  await mkdir(workDir, { recursive: true })

  const workerClient = new OfficeWorkerClient()
  t.after(async () => {
    await workerClient.close()
    await rm(root, { recursive: true, force: true })
  })

  const makeXlsx = async (name, rows) => {
    const wb = XLSX.utils.book_new()
    const sheet = XLSX.utils.json_to_sheet(rows)
    XLSX.utils.book_append_sheet(wb, sheet, 'Sheet1')
    const filePath = path.join(workDir, name)
    await writeFile(filePath, XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }))
    return filePath
  }

  const f1 = await makeXlsx('sales-1.xlsx', [
    { ID: 'A1', 部门: '研发', 金额: 100 },
    { ID: 'A2', 部门: '市场', 金额: 250 }
  ])
  const f2 = await makeXlsx('sales-2.xlsx', [
    { ID: 'A1', 部门: '研发', 金额: 150 },
    { ID: 'A3', 部门: '研发', 金额: 50 }
  ])

  const store = new AssistantStore(path.join(root, 'store'))
  await store.init()

  const reg = new AssistantToolRegistry()
  for (const tool of createOfficeTools({
    workerClient,
    getAuthorizedDirs: () => [workDir],
    saveUndoBatch: (b) => store.saveUndoBatch(b)
  })) {
    reg.register(tool)
  }

  // 1. 确定性统计
  const statsRes = await reg.executeDirect(
    'office_excel_transform',
    {
      mode: 'stats',
      inputPaths: [f1, f2],
      outputPath: path.join(workDir, '统计结果.xlsx'),
      groupBy: '部门',
      valueColumns: ['金额']
    },
    { runId: 'r-excel', stepId: 's1' }
  )
  assert.equal(statsRes.output.summary.totalRows, 4)
  const statWb = XLSX.read(await readFile(statsRes.output.outputPath), { type: 'buffer' })
  const statRows = XLSX.utils.sheet_to_json(statWb.Sheets['统计汇总'])
  const rdRow = statRows.find((r) => r['部门'] === '研发')
  assert.equal(rdRow['行数'], 3)
  assert.equal(rdRow['金额_合计'], 300)
  assert.equal(rdRow['金额_均值'], 100)

  // 2. 确定性 Diff
  const diffRes = await reg.executeDirect(
    'office_excel_transform',
    {
      mode: 'diff',
      inputPaths: [f1, f2],
      outputPath: path.join(workDir, '差异结果.xlsx'),
      keyColumn: 'ID'
    },
    { runId: 'r-diff', stepId: 's2' }
  )
  assert.equal(diffRes.output.summary.addedCount, 1)
  assert.equal(diffRes.output.summary.removedCount, 1)
  assert.equal(diffRes.output.summary.changedRowCount, 1)

  // 3. 文件夹整理 + 重复隔离 + 一键撤销
  const orgDir = path.join(workDir, 'inbox')
  await mkdir(orgDir, { recursive: true })
  await writeFile(path.join(orgDir, 'note-a.txt'), 'same-content-123')
  await writeFile(path.join(orgDir, 'note-b.txt'), 'same-content-123')
  await writeFile(path.join(orgDir, 'photo.png'), 'png-bytes')

  const plan = await officePlanOrganize(
    { rootDir: orgDir, dimension: 'type', detectDuplicates: true },
    { authorizedDirs: [workDir] }
  )
  assert.equal(plan.duplicateCount, 1)
  assert.ok(plan.items.some((i) => i.action === 'duplicate-quarantine' && i.targetPath.includes('_重复待确认')))

  const applied = await reg.executeDirect(
    'office_apply_organize',
    { rootDir: orgDir, items: plan.items },
    { runId: 'r-org', stepId: 's3' }
  )
  assert.equal(applied.output.quarantinedCount, 1)
  assert.equal(applied.output.movedCount, 2)

  // 原目录下只剩子目录，文件已移动
  await assert.rejects(() => stat(path.join(orgDir, 'photo.png')))

  const batch = await store.getUndoBatch(applied.output.batchId)
  assert.ok(batch)
  const undone = await officeUndoOrganize(batch, { authorizedDirs: [workDir] })
  assert.equal(undone.restoredCount, 3)
  assert.ok(await stat(path.join(orgDir, 'photo.png')))
  assert.ok(await stat(path.join(orgDir, 'note-b.txt')))
})

test('ScenarioRunner runs weekly-report, ocr-extract JSON retry, and pc-health-check skipping agent when tools unsupported', async () => {
  const savedFiles = new Map()
  const artifactsCreated = []
  const reg = new AssistantToolRegistry()

  reg.register({
    name: 'collect_recent_sources',
    title: '收集',
    description: 'collect',
    pluginId: 'ai-assistant',
    riskClass: 'read',
    trustBoundary: 'untrusted_data',
    inputSchema: { type: 'object', properties: {} },
    execute: async () => ({ notepad: [{ path: 'a.txt', excerpt: '完成A' }], markdown: [], clipboard: [], kb: [] })
  })
  reg.register({
    name: 'markdown_list',
    title: '列出',
    description: 'list',
    pluginId: 'markdown-editor',
    riskClass: 'read',
    trustBoundary: 'trusted_meta',
    inputSchema: { type: 'object', properties: {} },
    execute: async () => ({ files: Array.from(savedFiles.keys()) })
  })
  reg.register({
    name: 'markdown_create',
    title: '创建',
    description: 'create',
    pluginId: 'markdown-editor',
    riskClass: 'write',
    trustBoundary: 'trusted_meta',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } },
    execute: async (args) => {
      savedFiles.set(args.path, args.content)
      return { path: args.path, created: true }
    }
  })
  for (const name of ['sys_overview', 'sys_processes', 'sys_event_logs', 'sys_startup_and_env', 'sys_network_diag', 'disk_space_scan']) {
    reg.register({
      name,
      title: name,
      description: name,
      pluginId: 'ai-assistant',
      riskClass: 'read',
      trustBoundary: 'trusted_meta',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => (name === 'sys_overview' ? { memoryUsedPct: 92 } : { events: [{ id: 1 }] })
    })
  }
  reg.register({
    name: 'screen_capture',
    title: '截图',
    description: 'cap',
    pluginId: 'screen-pin',
    riskClass: 'write',
    trustBoundary: 'trusted_meta',
    inputSchema: { type: 'object', properties: {} },
    execute: async () => ({ artifactId: 'img-1' })
  })
  reg.register({
    name: 'ocr_recognize',
    title: 'OCR',
    description: 'ocr',
    pluginId: 'ocr-recognizer',
    riskClass: 'read',
    trustBoundary: 'untrusted_data',
    inputSchema: { type: 'object', properties: {} },
    execute: async () => ({ text: '发票号码: 123456 金额: 99.00' })
  })
  reg.register({
    name: 'office_write_xlsx',
    title: '写表',
    description: 'write xlsx',
    pluginId: 'ai-assistant',
    riskClass: 'write',
    trustBoundary: 'trusted_meta',
    inputSchema: { type: 'object', properties: {} },
    execute: async (args) => ({ outputPath: args.outputPath, rowCount: args.rows.length })
  })

  const defs = createScenarioDefinitions({ getAuthorizedDirs: () => ['D:\\Out'] })

  const makeCtx = (scenarioId, params, driver, supportsTools = true) => {
    const run = {
      id: `run-${scenarioId}`,
      source: 'scenario',
      scenarioId,
      status: 'running',
      title: scenarioId,
      mode: 'interactive',
      createdAt: Date.now(),
      steps: [],
      artifacts: [],
      approvals: []
    }
    return {
      run,
      params,
      vars: {},
      artifacts: run.artifacts,
      driver,
      supportsTools,
      reasoningInToolLoop: false,
      registry: reg,
      signal: new AbortController().signal,
      executeToolWithApproval: async ({ stepId, toolName, args }) => {
        const out = await reg.executeDirect(toolName, args, { runId: run.id, stepId })
        return { status: 'succeeded', output: out.output }
      },
      addArtifact: (a) => {
        const rec = { ...a, id: `art-${run.artifacts.length + 1}`, createdAt: Date.now() }
        run.artifacts.push(rec)
        artifactsCreated.push(rec)
        return rec
      },
      emitTextDelta: () => {},
      emitReasoningDelta: () => {},
      emitStepUpdate: () => {},
      emitToolStart: () => {},
      emitToolFinish: () => {}
    }
  }

  // 1. 周报
  const weeklyCtx = makeCtx('weekly-report', { days: '7', outputTarget: 'markdown' }, {
    async *stream() {
      yield { type: 'text-delta', text: '# 本周周报\n- 完成A' }
      yield { type: 'finish', finishReason: 'stop' }
    }
  })
  await runScenarioWorkflow(findScenarioDefinition(defs, 'weekly-report'), weeklyCtx)
  assert.equal(weeklyCtx.run.artifacts.length, 1)
  assert.ok(weeklyCtx.run.artifacts[0].title.startsWith('周报-'))

  // 2. OCR 票据 JSON 失败重试 1 次后写 Excel
  let ocrCall = 0
  const ocrCtx = makeCtx(
    'ocr-extract',
    { sourceType: 'capture', extractMode: 'invoice-xlsx', outputDir: 'D:\\Out' },
    {
      async *stream() {
        ocrCall += 1
        if (ocrCall === 1) {
          yield { type: 'text-delta', text: '非 JSON 文本' }
        } else {
          yield {
            type: 'text-delta',
            text: JSON.stringify({
              headers: ['发票号码', '金额'],
              rows: [['123456', '99.00']],
              reviewNote: '请核对'
            })
          }
        }
        yield { type: 'finish', finishReason: 'stop' }
      }
    }
  )
  await runScenarioWorkflow(findScenarioDefinition(defs, 'ocr-extract'), ocrCtx)
  assert.equal(ocrCall, 2)
  assert.equal(ocrCtx.run.artifacts[0].kind, 'xlsx')

  // 3. pc-health-check 当模型不支持工具时，自动跳过 deep-dive agent 步骤并正常生成报告
  const healthCtx = makeCtx(
    'pc-health-check',
    { deepInspect: true, hours: 24 },
    {
      async *stream() {
        yield { type: 'text-delta', text: '# 巡检报告\n## 关注\n内存占用 92%' }
        yield { type: 'finish', finishReason: 'stop' }
      }
    },
    false
  )
  await runScenarioWorkflow(findScenarioDefinition(defs, 'pc-health-check'), healthCtx)
  assert.equal(healthCtx.run.steps[1].status, 'skipped')
  assert.equal(healthCtx.run.steps[2].status, 'completed')
  assert.equal(healthCtx.run.artifacts[0].kind, 'markdown')
})
