// Run with node --test after building the host and knowledge-base workspaces.
// The desktop picker and model are replaced here. The plugin bundle, IPC validators,
// worker, adapters, SQLite ledger, review and Markdown writer are the production code.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { tmpdir } from 'node:os'
import { chromium } from 'playwright'
import { AgentClient } from '../src/main/kb/agents/client.ts'
import { validatePluginArguments } from '../src/main/ipc/plugin-policy.ts'

function conversation(id, limit) {
  const node = (id, parent, role, text) => ({ id, parent, message: {
    id, author: { role }, content: { content_type: 'text', parts: [text] }, create_time: 1740000000
  } })
  return { id, title: `任务 ${id}`, update_time: 1740000000 + limit, current_node: 'a', mapping: {
    u: node('u', null, 'user', `将条数上限设为 ${limit}。`),
    a: node('a', 'u', 'assistant', '未经验证的猜测。')
  } }
}

test('built plugin selects, confirms, reviews, publishes and rescans a changed export', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dj-kb-browser-'))
  const file = join(root, 'conversations.json')
  const kb = join(root, 'kb')
  const dist = resolve(import.meta.dirname, '../../../plugins/knowledge-base/dist')
  const workerPath = resolve(import.meta.dirname, '../out/main/kbAgentWorker.js')
  const calls = [], prompts = [], published = [], errors = []
  let browser, page, modelGate
  const seed = limit => writeFile(file, JSON.stringify([conversation('A', limit), conversation('B', 300)]))
  const client = new AgentClient({ rootDir: kb, storageDir: join(root, 'metadata'), workerPath,
    model: () => '测试模型', modelIdentity: () => 'fixture', authorizeModel: async () => true,
    progress: event => {
      void page?.evaluate(event => window.dispatchEvent(new CustomEvent('kb-fixture-progress', { detail: event })), event)
        .catch(() => {})
    },
    changed: path => published.push(path),
    summarize: async (prompt, _signal, received) => {
      prompts.push(prompt)
      if (prompt.startsWith('独立复核')) return JSON.stringify({reviews:[
        {candidateId:'c1',verdict:'supported',reason:'用户明确提出上限。'}
      ]})
      const proof = prompt.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line))
        .find(e => e.role === 'user' && !e.historical)
      if (modelGate) {
        received(28)
        await modelGate
      }
      return JSON.stringify({ claims: prompts.length > 4
        ? [{ kind: 'decision', text: proof.text, evidenceIds: [proof.id] }]
        : [
        { kind: 'decision', text: prompts.length > 2 ? '用户要求将条数上限设为 200。' : proof.text, evidenceIds: [proof.id] },
        { kind: 'fact', text: '虚构结论', evidenceIds: [proof.id] }
      ] })
    }
  })
  t.after(async () => {
    await browser?.close()
    await client.close()
    await rm(root, { recursive: true, force: true })
  })
  await mkdir(kb)
  await seed(200)
  browser = await chromium.launch({ headless: true, executablePath: process.env.AI_UI_CHROMIUM || process.env.CHROMIUM_PATH })
  page = await browser.newPage({ viewport: { width: 360, height: 860 } })
  page.setDefaultTimeout(6500)
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => {
    const { origin, pathname } = new URL(route.request().url())
    if (origin !== 'http://fixture.local' || !/^\/(?:index\.html|assets\/[\w-]+\.(?:css|js))$/.test(pathname)) return route.abort()
    return route.fulfill({ path: join(dist, pathname) })
  })
  await page.exposeFunction('invokeAgent', (op, args) => {
    validatePluginArguments('plugin:kb:agent-' + op, args)
    calls.push(op)
    if (op === 'choose-root') {
      assert.deepEqual(args, ['chatgpt', 'file'])
      return client.request('root', 'chatgpt', file)
    }
    return client.request(op, ...args)
  })
  await page.addInitScript(() => {
    const empty = async () => []
    const agents = { onProgress: receive => {
      const handler = event => receive(event.detail)
      window.addEventListener('kb-fixture-progress', handler)
      return () => window.removeEventListener('kb-fixture-progress', handler)
    } }
    for (const op of ['list', 'chooseRoot', 'scan', 'review', 'publish', 'parse', 'undo', 'cancel']) {
      agents[op] = (...args) => window.invokeAgent(op === 'chooseRoot' ? 'choose-root' : op, args)
    }
    window.doujiaoSDK = { lifecycle: {}, kb: {
      agents, onProgress: () => () => {}, getStatus: async () => null, getTaxonomy: async () => null,
      listSourceStatuses: empty, listPendingEntries: empty, listJobs: empty, listChats: empty,
      search: async () => ({ hits: [], total: 0, elapsedMs: 0 })
    } }
  })
  const button = name => page.getByRole('button', { name, exact: typeof name === 'string' })
  const check = name => page.getByRole('checkbox', { name })
  try {
    await page.goto('http://fixture.local/index.html')
    await button('AI 会话').click()
    await button('选择导出文件').click()
    await check('任务 A').check()
    assert.equal(await check('任务 B').isChecked(), false)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await button('使用配置模型').click()
    assert.equal(await button('确认并开始解析').isDisabled(), true)
    assert.equal(calls.includes('parse'), false)
    await page.getByLabel('处理方式').selectOption('manual')
    await check('同意为这批会话发送脱敏内容').check()
    await button('确认并开始解析').click()
    await button(/查看待审核/).click()
    await button('核对结论').click()
    const approve = check('已核实这条结论')
    await approve.waitFor()
    assert.equal(await approve.count(), 1)
    assert.equal(await page.locator('.kb-agent-claim details[open]').count(), 0)
    assert.deepEqual(await readdir(kb), [])
    assert.equal(prompts.length, 2)
    await button('用模型重新分析').click()
    await page.getByLabel('处理方式').selectOption('manual')
    await check('同意为这批会话发送脱敏内容').check()
    await button('确认并开始解析').click()
    await button('核对结论').click()
    await page.getByText('用户要求将条数上限设为 200。',{exact:true}).waitFor()
    assert.equal(prompts.length,4)
    assert.doesNotMatch(prompts[0], /300。/)
    await approve.check()
    await button('批量入库').click()
    assert.equal(await page.locator('dialog select').inputValue(), 'private')
    await button('确认入库').click()
    await page.getByText(/入库批次已结束/).waitFor()
    assert.equal(published.length, 1)
    const content = await readFile(join(kb, published[0]), 'utf8')
    assert.match(content, /privacy: private/)
    assert.match(content, /条数上限设为 200/)
    assert.doesNotMatch(content, /300。|虚构|猜测/)
    await seed(400)
    await button('重新扫描').click()
    await page.getByText('已更新会话清单。').waitFor()
    await page.getByRole('region', {name:'AI 会话'}).getByLabel('状态', {exact:true}).selectOption('updated')
    await check('任务 A').waitFor()
    assert.equal(await check('任务 B').count(), 0)
    await check('任务 A').check()
    await button('本地解析').click()
    await button(/查看待审核/).waitFor()
    assert.equal(prompts.length, 4)
    await writeFile(file, JSON.stringify([conversation('A', 400), conversation('B', 300),
      ...Array.from({ length: 21 }, (_, i) => conversation('extra-' + i, 500 + i))]))
    await button('重置筛选').click()
    await button('重新扫描').click()
    const project = page.getByRole('combobox', { name: '项目', exact: true })
    await project.selectOption('unknown')
    await check(/跨页 22/).check()
    await page.getByText('已选 22 个会话').waitFor()
    await button('下一页').click()
    assert.ok(await check('选择本页待处理').isChecked())
    await check('选择本页待处理').uncheck()
    await page.getByText('已选 20 个会话').waitFor()
    await page.getByPlaceholder('搜索标题、项目、路径或 UUID').fill('任务 B')
    await check('任务 B').waitFor()
    assert.equal(await button('本地解析').count(), 0)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))

    // Reanalysing A after the edit may have suspended its old entry. The
    // index callback also reports status changes, not just new publications.
    const beforeSummary = published.length
    const existingContent = await readFile(join(kb, published[0]), 'utf8')
    await check('任务 B').check()
    await button('使用配置模型').click()
    assert.equal(await page.getByLabel('处理方式').inputValue(), 'auto')
    await page.getByLabel('处理方式').selectOption('summary')
    await check('同意为这批会话发送脱敏内容').check()
    let releaseModel
    modelGate = new Promise(resolve => { releaseModel = resolve })
    try {
      await button('确认并开始解析').click()
      const progress = page.locator('.kb-agent-operation')
      await progress.getByText('任务 B', { exact: true }).waitFor()
      await progress.getByText(/提炼候选/).waitFor()
      await progress.getByText(/分段 1\/1/).waitFor()
      await progress.getByText(/累计 0\/1/).waitFor()
      await progress.getByText(/等待更新/).waitFor()
      await progress.getByText(/已接收 28 字符/).waitFor()
      assert.ok(await progress.evaluate(el => el.getBoundingClientRect().top >= 0 && el.getBoundingClientRect().bottom <= innerHeight))
      assert.equal(await button('取消').isEnabled(), true)
    } finally {
      modelGate = undefined
      releaseModel()
    }
    await page.getByText(/仅摘要 1 个/).waitFor()
    await button(/查看已完成/).click()
    await button('查看摘要').click()
    await page.locator('.kb-agent-excerpt').filter({ hasText: '将条数上限设为 300。' }).first().waitFor()
    assert.equal(await approve.count(), 0)
    assert.equal(published.length, beforeSummary)

    await button('重置筛选').click()
    await page.getByPlaceholder('搜索标题、项目、路径或 UUID').fill('任务 extra-20')
    await check('任务 extra-20').check()
    await button('使用配置模型').click()
    assert.equal(await page.getByLabel('处理方式').inputValue(), 'auto')
    await check('同意为这批会话发送脱敏内容').check()
    await button('确认并开始解析').click()
    await page.getByText(/自动私密入库 1 条.*已完成/).waitFor()
    await button(/查看已完成/).click()
    await button('查看摘要').click()
    await page.getByText('已自动私密入库', { exact: true }).waitFor()
    assert.equal(await approve.count(), 0)
    assert.equal(published.length, beforeSummary + 1)
    const added = join(kb, published[beforeSummary])
    assert.match(await readFile(added, 'utf8'), /privacy: private/)
    await button('撤销自动入库').click()
    await page.getByRole('dialog').getByText(/当前版本的 1 条自动入库记录/).waitFor()
    await button('确认撤销').click()
    await page.getByText('已撤销当前版本的自动入库。').waitFor()
    assert.match(await readFile(added, 'utf8'), /status: superseded/)
    assert.equal(await readFile(join(kb, published[0]), 'utf8'), existingContent)
    assert.deepEqual(errors, [])
  } catch (error) {
    t.diagnostic(JSON.stringify({ errors, calls, visible: (await page.locator('body').innerText()).slice(-900) }))
    throw error
  }
})
