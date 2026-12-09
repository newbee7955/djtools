import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { sanitizeDecision, computeBounds, resolveUnexpectedCloseAction } from '../src/main/kb/card-logic.ts'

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
      this.checked = false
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

test('card-logic validates merge-existing, mergeTargetPath, fileIngestMode overrides, bounds, and duplicate relation close action', () => {
  // merge-existing requires non-empty mergeTargetPath
  assert.equal(sanitizeDecision({ jobId: 'j1', action: 'merge-existing' }), null)
  assert.equal(sanitizeDecision({ jobId: 'j1', action: 'merge-existing', mergeTargetPath: '   ' }), null)
  assert.deepEqual(
    sanitizeDecision({
      jobId: 'j1',
      action: 'merge-existing',
      mergeTargetPath: ' 开发/old.md '
    }),
    {
      jobId: 'j1',
      action: 'merge-existing',
      mergeTargetPath: '开发/old.md'
    }
  )

  // fileIngestMode override sanitization
  assert.deepEqual(
    sanitizeDecision({
      jobId: 'j2',
      action: 'save',
      overrides: { fileIngestMode: 'copy' }
    }),
    {
      jobId: 'j2',
      action: 'save',
      overrides: { fileIngestMode: 'copy' }
    }
  )
  assert.deepEqual(
    sanitizeDecision({
      jobId: 'j3',
      action: 'save',
      overrides: { fileIngestMode: 'invalid-mode' }
    }),
    {
      jobId: 'j3',
      action: 'save',
      overrides: {}
    }
  )

  // Bounds expand for relations and file mode toggle
  const plainBounds = computeBounds({ x: 0, y: 0, width: 1920, height: 1080 }, [{}], 0)
  const richBounds = computeBounds(
    { x: 0, y: 0, width: 1920, height: 1080 },
    [
      {
        sourceType: 'file',
        relations: [{ targetPath: '开发/a.md', targetTitle: 'A', relation: 'update', reason: '新版取代旧版' }]
      }
    ],
    0
  )
  assert.ok(richBounds.height > plainBounds.height)

  // Unexpected close cancels when any relation is duplicate
  assert.equal(
    resolveUnexpectedCloseAction({
      relations: [{ targetPath: '开发/a.md', targetTitle: 'A', relation: 'duplicate', reason: '重复' }]
    }),
    'cancel'
  )
  assert.equal(
    resolveUnexpectedCloseAction({
      relations: [{ targetPath: '开发/a.md', targetTitle: 'A', relation: 'update', reason: '更新' }]
    }),
    'cancel'
  )
  assert.equal(resolveUnexpectedCloseAction({ privacy: 'private' }), 'cancel')
  assert.equal(resolveUnexpectedCloseAction({ sensitiveWarning: ['疑似 API Key'] }), 'cancel')
  assert.equal(resolveUnexpectedCloseAction({ privacy: 'normal' }), 'save')
})

test('card-window renders relation badges, pauses on duplicate relation, supports merge-existing button and fileIngestMode toggle', () => {
  const winSrc = readFileSync(new URL('../src/main/kb/card-window.ts', import.meta.url), 'utf8')
  const match = winSrc.match(/<script>([\s\S]*?)<\/script>/)
  assert.ok(match, 'expected inline script in card-window HTML')
  const scriptCode = match[1]

  const { document, cards } = createMockDom()
  const decisions = []
  let onStateCb = null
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
        ready: () => Promise.resolve()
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

  const baseCard = (jobId, extra = {}) => ({
    jobId,
    title: `标题-${jobId}`,
    space: '开发',
    category: '后端',
    isNewCategory: false,
    type: 'knowledge',
    tags: ['Node'],
    privacy: 'normal',
    summaryFirstLine: '摘要首行',
    spaces: ['开发', '工作'],
    categoryTree: { 开发: ['后端'], 工作: [] },
    aiStatus: 'done',
    autoSaveMs: 5000,
    queuedMoreCount: 0,
    ...extra
  })

  onStateCb(
    [
      // 1. Update relation card with merge-existing button
      baseCard('job-rel-upd', {
        relations: [
          {
            targetPath: '开发/后端/old-v1.md',
            targetTitle: '旧版配置',
            relation: 'update',
            reason: '参数已升级到 v2'
          }
        ]
      }),
      // 2. Semantic duplicate relation card (no duplicateOf set directly) -> must pause countdown
      baseCard('job-rel-dup', {
        relations: [
          {
            targetPath: '开发/后端/dup.md',
            targetTitle: '已有说明',
            relation: 'duplicate',
            reason: '内容完全一致'
          }
        ]
      }),
      // 3. File source card with fileIngestMode toggle
      baseCard('job-file', {
        sourceType: 'file',
        sourcePath: 'D:\\docs\\report.pdf',
        fileIngestMode: 'link'
      })
    ],
    0
  )

  assert.equal(cards.children.length, 3)

  // Card 1: relation badge + merge-existing button
  const card1 = cards.children[0]
  const relBox1 = card1.querySelector('.rel-box')
  assert.ok(relBox1)
  const relText1 = relBox1.querySelectorAll('.rel-item').map((el) => el.textContent).join(' ')
  assert.match(relText1, /已过时/)
  assert.match(relText1, /旧版配置/)
  assert.match(relText1, /参数已升级到 v2/)
  const mergeBtn1 = card1.querySelector('.merge-btn')
  assert.ok(mergeBtn1)
  mergeBtn1.onclick()
  assert.deepEqual(JSON.parse(JSON.stringify(decisions[0])), {
    jobId: 'job-rel-upd',
    action: 'merge-existing',
    mergeTargetPath: '开发/后端/old-v1.md'
  })

  // Card 2: duplicate relation pauses countdown automatically
  const card2 = cards.children[1]
  assert.equal(card2.querySelector('.cd').textContent, '等待确认')
  const relText2 = card2.querySelectorAll('.rel-item').map((el) => el.textContent).join(' ')
  assert.match(relText2, /语义重复/)

  // Card 3: file source checkbox defaults unchecked for link mode, toggling sends fileIngestMode: 'copy'
  const card3 = cards.children[2]
  const fileChk3 = card3.querySelector('.file-copy-chk')
  assert.ok(fileChk3)
  assert.equal(fileChk3.checked, false)
  fileChk3.checked = true
  fileChk3.onchange()
  card3.querySelector('.save-btn').onclick()
  assert.equal(decisions[1].jobId, 'job-file')
  assert.equal(decisions[1].action, 'save')
  assert.equal(decisions[1].overrides.fileIngestMode, 'copy')
})

test('card-logic and card-window support custom entryTypes dropdown and suggestedNewType adopt toggle', () => {
  // card-logic accepts custom type slugs and adoptSuggestedType boolean
  assert.deepEqual(
    sanitizeDecision({
      jobId: 'j-custom',
      action: 'save',
      adoptSuggestedType: true,
      overrides: { type: 'meeting' }
    }),
    {
      jobId: 'j-custom',
      action: 'save',
      adoptSuggestedType: true,
      overrides: { type: 'meeting' }
    }
  )
  assert.deepEqual(
    sanitizeDecision({
      jobId: 'j-bad-type',
      action: 'save',
      adoptSuggestedType: 'yes',
      overrides: { type: 'INVALID TYPE!' }
    }),
    {
      jobId: 'j-bad-type',
      action: 'save',
      overrides: {}
    }
  )

  const baseBounds = computeBounds({ x: 0, y: 0, width: 1920, height: 1080 }, [{}], 0)
  const suggestBounds = computeBounds(
    { x: 0, y: 0, width: 1920, height: 1080 },
    [
      {
        suggestedNewType: {
          id: 'meeting',
          label: '会议纪要',
          fields: [{ key: 'todos', label: '待办', kind: 'list' }]
        }
      }
    ],
    0
  )
  assert.ok(suggestBounds.height > baseBounds.height)

  // card-window renders dynamic entryTypes and suggestedNewType banner + opt-in checkbox
  const winSrc = readFileSync(new URL('../src/main/kb/card-window.ts', import.meta.url), 'utf8')
  const match = winSrc.match(/<script>([\s\S]*?)<\/script>/)
  assert.ok(match)
  const { document, cards } = createMockDom()
  const decisions = []
  let onStateCb = null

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
        ready: () => Promise.resolve()
      }
    },
    setInterval: () => 1,
    clearInterval: () => {},
    Set,
    Map,
    Array,
    String,
    Boolean,
    Math,
    Object
  }
  sandbox.window.window = sandbox.window
  vm.runInNewContext(match[1], sandbox)

  onStateCb(
    [
      {
        jobId: 'job-suggest',
        title: '每周例会',
        space: '工作',
        category: '会议',
        isNewCategory: false,
        type: 'meeting',
        tags: ['例会'],
        privacy: 'normal',
        summaryFirstLine: '讨论排期',
        spaces: ['工作'],
        categoryTree: { 工作: ['会议'] },
        entryTypes: [
          { id: 'knowledge', label: '知识笔记' },
          { id: 'meeting', label: '会议纪要' }
        ],
        suggestedNewType: {
          id: 'retro',
          label: '复盘总结',
          fields: [{ key: 'wins', label: '亮点', kind: 'list' }]
        },
        aiStatus: 'done',
        autoSaveMs: 5000,
        queuedMoreCount: 0
      }
    ],
    0
  )

  const card = cards.children[0]
  const typeSel = card.querySelector('.type')
  assert.equal(typeSel.value, 'meeting')
  assert.deepEqual(
    typeSel.querySelectorAll('option').map((o) => ({ value: o.value, text: o.textContent })),
    [
      { value: 'knowledge', text: '知识笔记' },
      { value: 'meeting', text: '会议纪要' }
    ]
  )

  const suggestBox = card.querySelector('.suggest-type-box')
  assert.ok(suggestBox)
  assert.match(suggestBox.querySelector('.suggest-type-title').textContent, /复盘总结（retro）/)
  const adoptChk = card.querySelector('.adopt-type-chk')
  assert.ok(adoptChk)
  assert.equal(adoptChk.checked, false)

  adoptChk.checked = true
  adoptChk.onchange()
  card.querySelector('.save-btn').onclick()

  assert.equal(decisions.length, 1)
  assert.equal(decisions[0].jobId, 'job-suggest')
  assert.equal(decisions[0].action, 'save')
  assert.equal(decisions[0].adoptSuggestedType, true)
  assert.equal(decisions[0].overrides.type, 'meeting')
})

test('high-risk cards pause auto-save and wait for manual confirmation', () => {
  const winSrc = readFileSync(new URL('../src/main/kb/card-window.ts', import.meta.url), 'utf8')
  const match = winSrc.match(/<script>([\s\S]*?)<\/script>/)
  assert.ok(match)
  const { document, cards } = createMockDom()
  let onStateCb = null

  const sandbox = {
    document,
    window: {
      kbCardAPI: {
        onState: (cb) => {
          onStateCb = cb
          return () => {}
        },
        decide: () => Promise.resolve(),
        ready: () => Promise.resolve()
      }
    },
    setInterval: () => 1,
    clearInterval: () => {},
    Set,
    Map,
    Array,
    String,
    Boolean,
    Math,
    Object
  }
  sandbox.window.window = sandbox.window
  vm.runInNewContext(match[1], sandbox)

  const base = (jobId, extra = {}) => ({
    jobId,
    title: `标题-${jobId}`,
    space: '开发',
    category: '后端',
    isNewCategory: false,
    type: 'knowledge',
    tags: [],
    privacy: 'normal',
    summaryFirstLine: '摘要',
    spaces: ['开发'],
    categoryTree: { 开发: ['后端'] },
    aiStatus: 'done',
    autoSaveMs: 5000,
    queuedMoreCount: 0,
    ...extra
  })

  onStateCb(
    [
      base('job-update', {
        relations: [{ targetPath: '开发/后端/old.md', targetTitle: '旧', relation: 'update', reason: '已升级' }]
      }),
      base('job-conflict', {
        relations: [{ targetPath: '开发/后端/old2.md', targetTitle: '旧2', relation: 'conflict', reason: '结论相反' }]
      }),
      base('job-sens', { sensitiveWarning: ['检测到疑似 API Key'] }),
      base('job-private', { privacy: 'private' }),
      base('job-normal')
    ],
    0
  )

  assert.equal(cards.children.length, 5)
  // High-risk cards must wait for manual confirmation instead of auto-saving
  for (let i = 0; i < 4; i += 1) {
    assert.equal(cards.children[i].querySelector('.cd').textContent, '等待确认')
  }
  // Ordinary cards keep the 5s countdown
  assert.match(cards.children[4].querySelector('.cd').textContent, /秒后自动保存/)
})
