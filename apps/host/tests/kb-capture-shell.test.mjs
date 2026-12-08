import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import {
  buildContextMenuRegCommands,
  syncContextMenuRegistry,
  KB_SHELL_REG_KEY,
  KB_SHELL_CMD_KEY,
  KB_SHELL_DIR_REG_KEY,
  KB_SHELL_DIR_CMD_KEY,
  KB_SHELL_BG_REG_KEY,
  KB_SHELL_BG_CMD_KEY
} from '../src/main/kb/shell-menu-core.ts'
import { extractKbIngestArgs, IngestArgBatcher } from '../src/main/kb/capture-core.ts'
import { sanitizeDecision, computeBounds, resolveUnexpectedCloseAction } from '../src/main/kb/card-logic.ts'
import { MAX_INGEST_BATCH_FILES, KB_ENTRY_TYPES } from '../src/shared/kb.ts'

test('buildContextMenuRegCommands constructs HKCU reg.exe args safely without shell interpolation', async () => {
  const cmds = buildContextMenuRegCommands('C:\\Program Files\\Doujiao\\doujiao.exe')
  assert.equal(cmds.addLabel[0], 'add')
  assert.equal(cmds.addLabel[1], KB_SHELL_REG_KEY)
  assert.equal(cmds.addCommand[1], KB_SHELL_CMD_KEY)
  assert.equal(
    cmds.addCommand[cmds.addCommand.indexOf('/d') + 1],
    '"C:\\Program Files\\Doujiao\\doujiao.exe" --kb-ingest="%1"'
  )
  assert.equal(cmds.addIcon[cmds.addIcon.indexOf('/v') + 1], 'Icon')
  assert.equal(
    cmds.addIcon[cmds.addIcon.indexOf('/d') + 1],
    '"C:\\Program Files\\Doujiao\\doujiao.exe",0'
  )

  // Directory & directory background registry commands
  assert.equal(cmds.addDirLabel[1], KB_SHELL_DIR_REG_KEY)
  assert.equal(cmds.addDirCommand[1], KB_SHELL_DIR_CMD_KEY)
  assert.equal(
    cmds.addDirCommand[cmds.addDirCommand.indexOf('/d') + 1],
    '"C:\\Program Files\\Doujiao\\doujiao.exe" --kb-ingest="%1"'
  )
  assert.equal(cmds.addBgLabel[1], KB_SHELL_BG_REG_KEY)
  assert.equal(cmds.addBgCommand[1], KB_SHELL_BG_CMD_KEY)
  assert.equal(
    cmds.addBgCommand[cmds.addBgCommand.indexOf('/d') + 1],
    '"C:\\Program Files\\Doujiao\\doujiao.exe" --kb-ingest="%V"'
  )
  assert.deepEqual(cmds.deleteDirKey, ['delete', KB_SHELL_DIR_REG_KEY, '/f'])
  assert.deepEqual(cmds.deleteBgKey, ['delete', KB_SHELL_BG_REG_KEY, '/f'])

  const dangerous = buildContextMenuRegCommands('C:\\app\\"doujiao\n.exe"')
  assert.equal(
    dangerous.addCommand[dangerous.addCommand.indexOf('/d') + 1],
    '"C:\\app\\doujiao.exe" --kb-ingest="%1"'
  )
  assert.equal(
    dangerous.addBgCommand[dangerous.addBgCommand.indexOf('/d') + 1],
    '"C:\\app\\doujiao.exe" --kb-ingest="%V"'
  )

  const ran = []
  await syncContextMenuRegistry(true, 'C:\\app\\doujiao.exe', async (file, args) => {
    ran.push({ file, args })
  })
  assert.equal(ran.length, 9)
  assert.ok(ran.every((r) => r.file === 'reg' && r.args[0] === 'add'))
  assert.ok(ran.some((r) => r.args[1] === KB_SHELL_CMD_KEY))
  assert.ok(ran.some((r) => r.args[1] === KB_SHELL_DIR_CMD_KEY))
  assert.ok(ran.some((r) => r.args[1] === KB_SHELL_BG_CMD_KEY))

  ran.length = 0
  await syncContextMenuRegistry(false, 'C:\\app\\doujiao.exe', async (file, args) => {
    ran.push({ file, args })
    throw new Error('registry key not found')
  })
  assert.equal(ran.length, 3)
  assert.deepEqual(
    ran.map((r) => r.args),
    [
      ['delete', KB_SHELL_REG_KEY, '/f'],
      ['delete', KB_SHELL_DIR_REG_KEY, '/f'],
      ['delete', KB_SHELL_BG_REG_KEY, '/f']
    ]
  )

  await assert.rejects(() => syncContextMenuRegistry(true, '   ', async () => {}), /可执行文件路径/)
})

test('IngestArgBatcher merges paths within debounce window, filters non-files/symlinks, and enforces 50-file cap', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-batch-'))
  try {
    const f1 = join(dir, 'a.txt')
    const f2 = join(dir, 'b.txt')
    const subDir = join(dir, 'sub')
    const junctionPath = join(dir, 'sub-link')
    writeFileSync(f1, 'a')
    writeFileSync(f2, 'b')
    mkdirSync(subDir)
    let symlinkCreated = false
    try {
      symlinkSync(subDir, junctionPath, process.platform === 'win32' ? 'junction' : 'dir')
      symlinkCreated = true
    } catch {
      symlinkCreated = false
    }

    assert.deepEqual(extractKbIngestArgs(['doujiao.exe', '--kb-ingest', f1]), [f1])
    assert.deepEqual(extractKbIngestArgs(['doujiao.exe', `--kb-ingest=${f2}`, '--kb-ingest', '  ']), [f2])
    assert.deepEqual(extractKbIngestArgs(['doujiao.exe', `--kb-ingest="${f2}"`]), [f2])
    assert.deepEqual(extractKbIngestArgs(['doujiao.exe', '--kb-ingest=E:"']), ['E:\\'])
    assert.deepEqual(
      extractKbIngestArgs([
        'doujiao.exe',
        '--kb-ingest',
        '--allow-file-access-from-files',
        '--original-process-start-time=123456',
        f1
      ]),
      [f1]
    )
    assert.deepEqual(extractKbIngestArgs(['doujiao.exe', '--other', '--kb-ingest']), [])

    const batches = []
    let resolveBatch1
    const batch1Done = new Promise((resolve) => {
      resolveBatch1 = resolve
    })
    const batcher = new IngestArgBatcher({
      windowMs: 40,
      maxBatchSize: MAX_INGEST_BATCH_FILES,
      onBatch: (validPaths, rejected) => {
        batches.push({ validPaths, rejected })
        resolveBatch1()
      }
    })
    const toPush = [f1, join(dir, 'missing.txt')]
    batcher.push(toPush)
    batcher.push([f2, f1, dir, ...(symlinkCreated ? [junctionPath] : [])])
    await batch1Done

    assert.equal(batches.length, 1)
    assert.deepEqual(batches[0].validPaths, [f1, f2])
    assert.equal(batches[0].rejected.length, symlinkCreated ? 3 : 2)
    assert.ok(batches[0].rejected.some((r) => r.path === dir && /目录/.test(r.reason)))
    if (symlinkCreated) {
      assert.ok(batches[0].rejected.some((r) => r.path === junctionPath && /符号链接/.test(r.reason)))
    }

    // With onDirectories callback, non-symlink directories are routed to onDirectories (deduped & capped at 10)
    const dirBatches = []
    const dirFileBatches = []
    let resolveDirBatch
    const dirBatchDone = new Promise((resolve) => {
      resolveDirBatch = resolve
    })
    const extraDirs = []
    for (let i = 0; i < 12; i += 1) {
      const d = join(dir, `dir-${i}`)
      mkdirSync(d)
      extraDirs.push(d)
    }
    const dirBatcher = new IngestArgBatcher({
      windowMs: 30,
      onBatch: (validPaths, rejected) => {
        dirFileBatches.push({ validPaths, rejected })
      },
      onDirectories: (validDirs) => {
        dirBatches.push(validDirs)
        resolveDirBatch()
      }
    })
    dirBatcher.push([f1, extraDirs[0], extraDirs[0], ...extraDirs, ...(symlinkCreated ? [junctionPath] : [])])
    await dirBatchDone

    assert.equal(dirBatches.length, 1)
    assert.equal(dirBatches[0].length, 10)
    assert.deepEqual(dirBatches[0], extraDirs.slice(0, 10))
    assert.equal(dirFileBatches.length, 1)
    assert.deepEqual(dirFileBatches[0].validPaths, [f1])
    assert.equal(dirFileBatches[0].rejected.length, symlinkCreated ? 3 : 2)
    assert.ok(dirFileBatches[0].rejected.some((r) => r.path === extraDirs[10] && /10/.test(r.reason)))

    // Enforce 50-file cap
    const manyFiles = []
    for (let i = 0; i < 55; i += 1) {
      const p = join(dir, `file-${i}.txt`)
      writeFileSync(p, String(i))
      manyFiles.push(p)
    }
    const capBatches = []
    let resolveCapBatch
    const capBatchDone = new Promise((resolve) => {
      resolveCapBatch = resolve
    })
    const capBatcher = new IngestArgBatcher({
      windowMs: 30,
      onBatch: (validPaths, rejected) => {
        capBatches.push({ validPaths, rejected })
        resolveCapBatch()
      }
    })
    capBatcher.push(manyFiles)
    await capBatchDone

    assert.equal(capBatches.length, 1)
    assert.equal(capBatches[0].validPaths.length, 50)
    assert.equal(capBatches[0].rejected.length, 5)
    assert.match(capBatches[0].rejected[0].reason, /50/)

    // dispose() cancels pending batch
    let disposedCalled = false
    const disposedBatcher = new IngestArgBatcher({
      windowMs: 30,
      onBatch: () => {
        disposedCalled = true
      }
    })
    disposedBatcher.push([f1])
    disposedBatcher.dispose()
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(disposedCalled, false)

    // Async rejection in timer-triggered onBatch is routed to onError without unhandledRejection
    const errors = []
    let resolveErr
    const errDone = new Promise((resolve) => {
      resolveErr = resolve
    })
    const errBatcher = new IngestArgBatcher({
      windowMs: 20,
      onBatch: async () => {
        throw new Error('batch boom')
      },
      onError: (err) => {
        errors.push(err)
        resolveErr()
      }
    })
    errBatcher.push([f1])
    await errDone
    assert.equal(errors.length, 1)
    assert.match(String(errors[0]), /batch boom/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('preload/kb-card, electron.vite.config, and card-window enforce sandboxed IPC and security invariants', () => {
  const viteCfg = readFileSync(new URL('../electron.vite.config.ts', import.meta.url), 'utf8')
  assert.match(viteCfg, /kbCard:\s*resolve\(['"]src\/preload\/kb-card\.ts['"]\)/)

  const preloadSrc = readFileSync(new URL('../src/preload/kb-card.ts', import.meta.url), 'utf8')
  assert.match(preloadSrc, /contextBridge\.exposeInMainWorld\(['"]kbCardAPI['"]/)
  assert.match(preloadSrc, /kb:card:state/)
  assert.match(preloadSrc, /kb:card:decide/)
  assert.match(preloadSrc, /kb:card:ready/)

  const winSrc = readFileSync(new URL('../src/main/kb/card-window.ts', import.meta.url), 'utf8')
  assert.match(winSrc, /contextIsolation:\s*true/)
  assert.match(winSrc, /nodeIntegration:\s*false/)
  assert.match(winSrc, /sandbox:\s*true/)
  assert.match(winSrc, /frame:\s*false/)
  assert.match(winSrc, /alwaysOnTop:\s*true/)
  assert.match(winSrc, /kbCard\.cjs/)
  assert.match(winSrc, /setWindowOpenHandler/)
  assert.match(winSrc, /will-navigate/)
  assert.match(winSrc, /if \(this\.win !== win\) return/)
  assert.match(winSrc, /resolveUnexpectedCloseAction/)
  assert.match(winSrc, /const closing = this\.win/)
  assert.equal(KB_ENTRY_TYPES.length, 5)
})

test('card-logic sanitizeDecision, computeBounds, and resolveUnexpectedCloseAction enforce validation and clamping', () => {
  assert.equal(sanitizeDecision(null), null)
  assert.equal(sanitizeDecision({ jobId: '', action: 'save' }), null)
  assert.equal(sanitizeDecision({ jobId: 'j1', action: 'delete' }), null)

  assert.deepEqual(
    sanitizeDecision({
      jobId: 'j1',
      action: 'save',
      overrides: {
        title: '标题',
        space: '开发',
        category: '前端/React',
        type: 'INVALID TYPE!',
        tags: [' a ', 123, '', 'b'],
        privacy: 'secret',
        extra: 'ignored'
      }
    }),
    {
      jobId: 'j1',
      action: 'save',
      overrides: {
        title: '标题',
        space: '开发',
        category: '前端/React',
        tags: ['a', 'b']
      }
    }
  )

  assert.deepEqual(
    sanitizeDecision({
      jobId: 'j2',
      action: 'open-existing',
      overrides: { type: 'problem', privacy: 'private', tags: [] }
    }),
    {
      jobId: 'j2',
      action: 'open-existing',
      overrides: { type: 'problem', privacy: 'private', tags: [] }
    }
  )

  // Bottom-right bounds respect non-zero workArea offset and clamp height
  const b1 = computeBounds({ x: 40, y: 20, width: 1880, height: 1020 }, [{}], 0)
  assert.equal(b1.width, 420)
  assert.equal(b1.height, 220)
  assert.equal(b1.x, 40 + 1880 - 420 - 16)
  assert.equal(b1.y, 20 + 1020 - 220 - 16)

  const b3 = computeBounds(
    { x: 0, y: 0, width: 500, height: 520 },
    [
      { duplicateOf: { path: 'a.md', title: 'A' }, sensitiveWarning: ['key'] },
      { duplicateOf: { path: 'b.md', title: 'B' } },
      { sensitiveWarning: ['token'] }
    ],
    4
  )
  assert.equal(b3.width, 420)
  assert.equal(b3.height, 488) // clamped to 520 - 32

  // Unexpected close cancels duplicates and auto-saves normal cards
  assert.equal(resolveUnexpectedCloseAction({ duplicateOf: { path: 'a.md', title: 'dup' } }), 'cancel')
  assert.equal(resolveUnexpectedCloseAction({}), 'save')
})

function createMockDom() {
  class MockElement {
    constructor(tag) {
      this.tagName = tag.toUpperCase()
      this.children = []
      this.parentNode = null
      this.attributes = {}
      this.className = ''
      this.id = ''
      this.value = ''
      this.type = ''
      this.placeholder = ''
      this.textContent = ''
      this.hidden = false
      this.selected = false
      this.disabled = false
    }
    setAttribute(k, v) {
      this.attributes[k] = String(v)
      if (k === 'id') this.id = String(v)
    }
    getAttribute(k) {
      return this.attributes[k]
    }
    appendChild(child) {
      if (child.parentNode) {
        const idx = child.parentNode.children.indexOf(child)
        if (idx >= 0) child.parentNode.children.splice(idx, 1)
      }
      child.parentNode = this
      this.children.push(child)
      return child
    }
    insertBefore(child, refNode) {
      if (!refNode) return this.appendChild(child)
      if (child.parentNode) {
        const idx = child.parentNode.children.indexOf(child)
        if (idx >= 0) child.parentNode.children.splice(idx, 1)
      }
      const targetIdx = this.children.indexOf(refNode)
      child.parentNode = this
      if (targetIdx === -1) {
        this.children.push(child)
      } else {
        this.children.splice(targetIdx, 0, child)
      }
      return child
    }
    remove() {
      if (this.parentNode) {
        const idx = this.parentNode.children.indexOf(this)
        if (idx >= 0) this.parentNode.children.splice(idx, 1)
        this.parentNode = null
      }
    }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentNode = null
      this.children = []
      for (const n of nodes) this.appendChild(n)
    }
    contains(target) {
      if (!target) return false
      if (target === this) return true
      return this.children.some((c) => c.contains(target))
    }
    querySelectorAll(selector) {
      const results = []
      const match = (el) => {
        if (selector.startsWith('.')) {
          return el.className.split(/\s+/).includes(selector.slice(1))
        }
        if (selector.startsWith('#')) {
          return el.id === selector.slice(1)
        }
        return el.tagName.toLowerCase() === selector.toLowerCase()
      }
      const walk = (el) => {
        for (const child of el.children) {
          if (match(child)) results.push(child)
          walk(child)
        }
      }
      walk(this)
      return results
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null
    }
  }

  const root = new MockElement('div')
  root.id = 'root'
  const badge = new MockElement('div')
  badge.id = 'more-badge'
  badge.hidden = true
  const cards = new MockElement('div')
  cards.id = 'cards'
  root.appendChild(badge)
  root.appendChild(cards)

  const document = {
    createElement: (tag) => new MockElement(tag),
    getElementById: (id) => {
      if (id === 'root') return root
      return root.querySelector(`#${id}`)
    }
  }
  return { document, root, badge, cards }
}

test('card-window UI supports categoryTree datalist switching, type & tags edits, hover pause, duplicate pause, and 3-card stack badge', async () => {
  const winSrc = readFileSync(new URL('../src/main/kb/card-window.ts', import.meta.url), 'utf8')
  const match = winSrc.match(/<script>([\s\S]*?)<\/script>/)
  assert.ok(match, 'expected inline script in card-window HTML')
  const scriptCode = match[1]

  const { document, badge, cards } = createMockDom()
  const decisions = []
  let onStateCb = null
  let readyCalled = false

  const intervals = []
  let nextTimerId = 1

  const sandbox = {
    document,
    window: {
      kbCardAPI: {
        onState: (cb) => {
          onStateCb = cb
          return () => {}
        },
        decide: (d) => {
          decisions.push(d)
          return Promise.resolve()
        },
        ready: () => {
          readyCalled = true
          return Promise.resolve()
        }
      }
    },
    setInterval: (fn, ms) => {
      const rec = { id: nextTimerId++, fn, ms, cleared: false }
      intervals.push(rec)
      return rec.id
    },
    clearInterval: (id) => {
      const rec = intervals.find((r) => r.id === id)
      if (rec) rec.cleared = true
    },
    Set,
    Map,
    Array,
    String,
    Boolean,
    Math,
    Object
  }
  sandbox.window.window = sandbox.window

  vm.runInNewContext(scriptCode, sandbox)
  assert.equal(readyCalled, true)
  assert.equal(typeof onStateCb, 'function')

  const baseCard = (jobId, extra = {}) => ({
    jobId,
    title: `标题-${jobId}`,
    space: '开发',
    category: '前端/React',
    isNewCategory: false,
    type: 'knowledge',
    tags: ['React', 'Hook'],
    privacy: 'normal',
    summaryFirstLine: '摘要首行',
    spaces: ['开发', '工作', '生活'],
    categoryTree: {
      开发: ['前端/React', '后端/Node'],
      工作: ['周报', '会议纪要'],
      生活: []
    },
    aiStatus: 'done',
    autoSaveMs: 5000,
    queuedMoreCount: 0,
    ...extra
  })

  // Render 3 visible cards + 2 queued more
  onStateCb(
    [
      baseCard('job-1'),
      baseCard('job-2', { duplicateOf: { path: '开发/old.md', title: '已有条目' } }),
      baseCard('job-3', { sensitiveWarning: ['检测到 API Key'] })
    ],
    2
  )

  assert.equal(badge.hidden, false)
  assert.equal(badge.textContent, '还有 2 条待确认')
  assert.equal(cards.children.length, 3)

  const card1 = cards.children[0]
  const catList1 = card1.querySelector('datalist')
  assert.ok(catList1)
  assert.deepEqual(
    catList1.children.map((o) => o.value),
    ['前端/React', '后端/Node']
  )

  // Switch space to 工作 -> datalist updates to 工作 categories
  const spaceSel1 = card1.querySelector('.space')
  spaceSel1.value = '工作'
  spaceSel1.onchange()
  assert.deepEqual(
    catList1.children.map((o) => o.value),
    ['周报', '会议纪要']
  )

  // Edit title, new category, type, tags, privacy
  const titleIn1 = card1.querySelector('.title')
  titleIn1.value = '新标题'
  titleIn1.oninput()

  const catIn1 = card1.querySelector('.cat')
  catIn1.value = '运维/Docker'
  catIn1.oninput()

  const typeSel1 = card1.querySelector('.type')
  assert.deepEqual(
    typeSel1.children.map((o) => o.value),
    ['problem', 'knowledge', 'reference', 'journal', 'idea']
  )
  typeSel1.value = 'problem'
  typeSel1.onchange()

  const tagsIn1 = card1.querySelector('.tags')
  assert.equal(tagsIn1.value, 'React, Hook')
  tagsIn1.value = 'Docker， # Compose, #, 部署'
  tagsIn1.oninput()

  const privSel1 = card1.querySelector('.priv')
  privSel1.value = 'private'
  privSel1.onchange()

  // Hover pauses countdown on card1; unhover resumes; ticking 5s auto-saves with edits
  const t1 = intervals.find((t) => !t.cleared)
  assert.ok(t1)
  const cd1 = card1.querySelector('.cd')
  card1.onmouseenter()
  t1.fn()
  assert.equal(cd1.textContent, '已暂停')
  assert.equal(decisions.length, 0)

  card1.onmouseleave()
  // Adding a state update while card1 has remaining time shouldn't wipe card1's edited state or reset countdown
  onStateCb(
    [
      baseCard('job-1'),
      baseCard('job-2', { duplicateOf: { path: '开发/old.md', title: '已有条目' } }),
      baseCard('job-3', { sensitiveWarning: ['检测到 API Key'] })
    ],
    3
  )
  assert.equal(badge.textContent, '还有 3 条待确认')
  assert.equal(card1.querySelector('.title').value, '新标题')

  // Tick 5 times to trigger auto-save on card1
  for (let i = 0; i < 5; i += 1) t1.fn()
  assert.equal(decisions.length, 1)
  assert.deepEqual(JSON.parse(JSON.stringify(decisions[0])), {
    jobId: 'job-1',
    action: 'save',
    overrides: {
      title: '新标题',
      space: '工作',
      category: '运维/Docker',
      type: 'problem',
      tags: ['Docker', 'Compose', '部署'],
      privacy: 'private'
    }
  })

  // Card 2 is duplicate -> paused by default, has open-existing button
  const card2 = cards.children[1]
  assert.equal(card2.querySelector('.cd').textContent, '等待确认')
  const openBtn2 = card2.querySelector('.open-btn')
  assert.ok(openBtn2)
  openBtn2.onclick()
  assert.equal(decisions.length, 2)
  assert.equal(decisions[1].jobId, 'job-2')
  assert.equal(decisions[1].action, 'open-existing')

  // Card 3 cancel button
  const card3 = cards.children[2]
  assert.match(card3.querySelector('.warn').textContent, /API Key/)
  card3.querySelector('.cancel-btn').onclick()
  assert.equal(decisions.length, 3)
  assert.equal(decisions[2].jobId, 'job-3')
  assert.equal(decisions[2].action, 'cancel')

  // Dequeue to remaining single card with queuedMore = 0 hides badge
  onStateCb([baseCard('job-4')], 0)
  assert.equal(badge.hidden, true)
  assert.equal(cards.children.length, 1)
  assert.equal(cards.children[0].querySelector('.title').value, '标题-job-4')
})
