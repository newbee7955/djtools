import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { detectSensitiveContent } from '../src/main/kb/sensitive.ts'
import {
  sanitizePathSegment,
  sanitizeCategoryPath,
  normalizeParsedFrontMatter,
  renderEntryMarkdown,
  parseEntryMarkdown,
  writeKbEntryAtomic,
  scanKbContext
} from '../src/main/kb/entry-writer.ts'
import { initKbDirectory } from '../src/main/kb/kb-config.ts'

test('detectSensitiveContent flags private keys and API tokens without leaking values', () => {
  const safe = detectSensitiveContent('React 18 useTransition 并发渲染笔记')
  assert.equal(safe.sensitive, false)
  assert.deepEqual(safe.reasons, [])
  assert.deepEqual(detectSensitiveContent(''), { sensitive: false, reasons: [], level: 'none' })

  const keyText = '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA...\n-----END RSA PRIVATE KEY-----'
  const r1 = detectSensitiveContent(keyText)
  assert.equal(r1.sensitive, true)
  assert.ok(r1.reasons.some((r) => /私钥/.test(r)))
  assert.equal(JSON.stringify(r1).includes('MIIEpAIB'), false)

  const skText = 'export OPENAI_API_KEY=' + 'sk-' + 'proj-abc123456789012345678901234567'
  const r2 = detectSensitiveContent(skText)
  assert.equal(r2.sensitive, true)
  assert.equal(JSON.stringify(r2).includes('abc123456'), false)

  const ghText = 'token: ' + 'ghp_' + 'ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890'
  const r3 = detectSensitiveContent(ghText)
  assert.equal(r3.sensitive, true)
  assert.equal(JSON.stringify(r3).includes('ABCDEFGHIJKLMNOPQRSTUVWXYZ'), false)

  const awsText = 'aws_access_key_id = ' + 'AKIA' + 'IOSFODNN7EXAMPLE'
  const r4 = detectSensitiveContent(awsText)
  assert.equal(r4.sensitive, true)
  assert.equal(JSON.stringify(r4).includes('IOSFODNN7'), false)

  const slackText = 'SLACK=' + ['xoxb', '123456789012', '123456789012', 'abcdefghijklmnop'].join('-')
  const r5 = detectSensitiveContent(slackText)
  assert.equal(r5.sensitive, true)
  assert.equal(JSON.stringify(r5).includes('abcdefghijklmnop'), false)

  const jwtText = 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'
  const r6 = detectSensitiveContent(jwtText)
  assert.equal(r6.sensitive, true)
  assert.equal(JSON.stringify(r6).includes('eyJhbGciOiJIUzI1NiJ9'), false)

  const pwdText = 'password = SuperSecretPassword123'
  const r7 = detectSensitiveContent(pwdText)
  assert.equal(r7.sensitive, true)
  assert.equal(JSON.stringify(r7).includes('SuperSecretPassword123'), false)
})

test('sanitizeCategoryPath enforces 3 levels max and blocks traversal or Windows reserved names', () => {
  assert.equal(sanitizeCategoryPath('前端/React/Hooks/Extra'), '前端/React/Hooks')
  assert.equal(sanitizeCategoryPath('../evil/CON/foo:bar'), 'evil/foo-bar')
  assert.equal(sanitizeCategoryPath(''), '')
  assert.equal(sanitizePathSegment('LPT1.txt'), '')
  assert.equal(sanitizePathSegment('com9'), '')
  assert.equal(sanitizePathSegment('hello. '), 'hello')
  assert.equal(sanitizePathSegment(`${'a'.repeat(79)}.b`, 80), 'a'.repeat(79))
})

test('renderEntryMarkdown renders all 5 types and parseEntryMarkdown handles CRLF and plain markdown', () => {
  const baseFm = {
    title: '测试条目',
    space: '开发',
    category: '测试',
    type: 'reference',
    tags: ['tag1'],
    privacy: 'normal',
    status: 'active',
    supersedes: [],
    supersededBy: null,
    related: [],
    source: { type: 'clipboard', sha256: '0123456789abcdef' },
    capturedAt: '2026-12-06T19:05:00+08:00',
    updatedAt: '2026-12-06T19:05:00+08:00',
    ai: { status: 'done' },
    contentHash: 'deadbeef'
  }

  const refMd = renderEntryMarkdown({ ...baseFm, type: 'reference' }, {
    fields: { useCase: '日常速查' },
    rawContent: '命令列表'
  })
  assert.match(refMd, /## 适用场景\n日常速查/)
  assert.match(refMd, /## 原文\n命令列表/)

  const journalMd = renderEntryMarkdown({ ...baseFm, type: 'journal' }, {
    fields: { items: ['完成评审'], reflection: '进展顺利', followUps: ['补充单测'] },
    rawContent: '周记正文'
  })
  assert.match(journalMd, /## 日期\n2026-12-06/)
  assert.match(journalMd, /## 事项\n- 完成评审/)
  assert.match(journalMd, /## 结论或感想\n进展顺利/)
  assert.match(journalMd, /## 待跟进\n- 补充单测/)

  const ideaMd = renderEntryMarkdown({ ...baseFm, type: 'idea' }, {
    fields: { content: '做个知识图谱', nextSteps: ['画原型'] },
    rawContent: ''
  })
  assert.match(ideaMd, /## 内容\n做个知识图谱/)
  assert.match(ideaMd, /## 下一步\n- 画原型/)
  assert.match(ideaMd, /## 原文\n（无正文）/)

  const crlfParsed = parseEntryMarkdown('---\r\ntitle: Hello\r\n---\r\nBody line\r\n')
  assert.equal(crlfParsed.frontMatter.title, 'Hello')
  assert.equal(crlfParsed.body, 'Body line\r\n')

  const plainParsed = parseEntryMarkdown('# No frontmatter\nhello')
  assert.deepEqual(plainParsed, { frontMatter: {}, body: '# No frontmatter\nhello' })
})

test('writeKbEntryAtomic renders all templates, roundtrips YAML front-matter, copies small attachments, and omits >threshold', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-writer-'))
  try {
    const root = join(dir, 'kb')
    await initKbDirectory(root, [{ name: '开发', defaultPrivacy: 'normal' }])

    const smallRes = await writeKbEntryAtomic(root, {
      title: 'React 18 并发渲染',
      space: '开发',
      category: '前端/React',
      type: 'problem',
      tags: ['React', '并发'],
      privacy: 'normal',
      source: { type: 'file', name: 'note.pdf', path: 'D:\\docs\\note.pdf', size: 10, sha256: 'a1b2c3d4e5f60000' },
      attachmentBytes: Buffer.from('0123456789'),
      attachmentName: 'note.pdf',
      maxAttachmentBytes: 100,
      summary: '并发渲染摘要',
      fields: {
        phenomenon: '列表卡顿',
        environment: 'React 18.2',
        cause: '同步重渲染阻塞输入',
        solution: '使用 useTransition 包裹低优先级状态',
        references: ['https://react.dev']
      },
      rawContent: '原始排查记录正文',
      ai: { model: 'deepseek-flash', status: 'done' },
      capturedAt: '2026-12-06T19:05:00+08:00'
    })

    assert.equal(smallRes.relativePath, '开发/前端/React/2026-12-06-React 18 并发渲染.md')
    assert.ok(smallRes.attachmentRelPath?.startsWith('assets/2026/12/a1b2c3d4e5f60000-note.pdf'))
    assert.equal(existsSync(join(root, smallRes.attachmentRelPath)), true)

    const md = readFileSync(join(root, smallRes.relativePath), 'utf8')
    const parsed = parseEntryMarkdown(md)
    assert.equal(parsed.frontMatter.title, 'React 18 并发渲染')
    assert.equal(parsed.frontMatter.space, '开发')
    assert.equal(parsed.frontMatter.type, 'problem')
    assert.equal(parsed.frontMatter.status, 'active')
    assert.match(parsed.body, /## 解决方案/)
    assert.match(parsed.body, /useTransition/)

    // Over-threshold attachment is omitted from assets/ and front-matter; duplicate title gets -2 suffix
    const largeRes = await writeKbEntryAtomic(root, {
      title: 'React 18 并发渲染',
      space: '开发',
      category: '前端/React',
      type: 'knowledge',
      tags: ['React'],
      privacy: 'normal',
      source: { type: 'file', name: 'big.pdf', path: 'D:\\docs\\big.pdf', size: 500, sha256: 'ffeeddccbbaa9988' },
      attachmentBytes: Buffer.alloc(500),
      attachmentName: 'big.pdf',
      maxAttachmentBytes: 100,
      summary: '大文件笔记',
      fields: { keyPoints: ['要点一'], details: '详细说明' },
      rawContent: '大文件提取文本',
      ai: { model: 'deepseek-flash', status: 'done' },
      capturedAt: '2026-12-06T19:05:00+08:00'
    })
    assert.equal(largeRes.relativePath, '开发/前端/React/2026-12-06-React 18 并发渲染-2.md')
    assert.equal(largeRes.attachmentRelPath, undefined)
    const parsedLarge = parseEntryMarkdown(readFileSync(join(root, largeRes.relativePath), 'utf8'))
    assert.equal(parsedLarge.frontMatter.attachment, undefined)

    // Screenshots always copy attachment even if > maxAttachmentBytes and embed markdown image link
    const shotRes = await writeKbEntryAtomic(root, {
      title: '报错截图',
      space: '开发',
      category: '前端/React',
      type: 'problem',
      tags: ['截图'],
      privacy: 'normal',
      source: { type: 'screenshot', name: 'shot.png', size: 200, sha256: '1122334455667788' },
      attachmentBytes: Buffer.alloc(200),
      attachmentName: 'shot.png',
      isImageAttachment: true,
      maxAttachmentBytes: 100,
      fields: { phenomenon: '白屏' },
      rawContent: 'OCR 文字',
      ai: { status: 'done' },
      capturedAt: '2026-12-06T19:05:00+08:00'
    })
    assert.equal(shotRes.attachmentRelPath, 'assets/2026/12/1122334455667788-shot.png')
    assert.equal(existsSync(join(root, shotRes.attachmentRelPath)), true)
    const shotMd = readFileSync(join(root, shotRes.relativePath), 'utf8')
    assert.match(shotMd, /!\[报错截图\]\(\.\.\/\.\.\/\.\.\/assets\/2026\/12\/1122334455667788-shot\.png\)/)

    const spacedMd = renderEntryMarkdown(
      { ...shotRes.frontMatter, title: '带空格截图' },
      { rawContent: '正文', imageRelPath: '../../../assets/2026/12/11223344-my shot (1).png' }
    )
    assert.match(spacedMd, /!\[带空格截图\]\(<\.\.\/\.\.\/\.\.\/assets\/2026\/12\/11223344-my shot \(1\)\.png>\)/)
    await assert.rejects(() => scanKbContext(root, ['../outside']), /无效的工作区相对路径/)

    // Deep >3 level folder is ignored by scanKbContext
    mkdirSync(join(root, '开发', '前端', 'React', 'Hooks', 'TooDeep'), { recursive: true })
    writeFileSync(join(root, '开发', '前端', 'React', 'Hooks', 'TooDeep', 'ignored.md'), '---\ntags: [Ignored]\n---\n', 'utf8')

    const ctx = await scanKbContext(root, ['开发'])
    assert.equal(ctx.categoryTree['开发'].find((c) => c.path === '前端/React')?.count, 3)
    assert.equal(ctx.categoryTree['开发'].some((c) => c.path.includes('TooDeep')), false)
    assert.equal(ctx.topTags[0], 'React')
    assert.equal(ctx.topTags.includes('Ignored'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('renderEntryMarkdown and normalizeParsedFrontMatter support custom entry types dynamically', () => {
  const customTypes = [
    {
      id: 'meeting',
      label: '会议纪要',
      fields: [
        { key: 'attendees', label: '参会人', kind: 'list' },
        { key: 'topics', label: '议题', kind: 'list' },
        { key: 'conclusions', label: '结论', kind: 'text' },
        { key: 'todos', label: '待办', kind: 'list' }
      ]
    }
  ]

  const fm = normalizeParsedFrontMatter({
    title: 'Q4 架构评审会',
    space: '工作',
    category: '评审',
    type: 'Meeting',
    tags: ['架构'],
    privacy: 'normal',
    status: 'active',
    source: { type: 'clipboard', sha256: 'abcd1234' },
    capturedAt: '2026-12-08T10:00:00Z',
    updatedAt: '2026-12-08T10:00:00Z',
    ai: { status: 'done' },
    contentHash: 'hash1'
  })
  assert.equal(fm.type, 'meeting')

  const invalidFm = normalizeParsedFrontMatter({ type: 'bad type!' })
  assert.equal(invalidFm.type, 'knowledge')

  const md = renderEntryMarkdown(
    fm,
    {
      summary: '确定 Q4 架构升级节奏',
      fields: {
        attendees: ['张三', '李四'],
        topics: ['知识库分类树', '自定义类型'],
        conclusions: '分四步交付',
        todos: ['完成 Step 1']
      },
      rawContent: '会议记录原文'
    },
    customTypes
  )

  assert.match(md, /type: meeting/)
  assert.match(md, /## 参会人\n- 张三\n- 李四/)
  assert.match(md, /## 议题\n- 知识库分类树\n- 自定义类型/)
  assert.match(md, /## 结论\n分四步交付/)
  assert.match(md, /## 待办\n- 完成 Step 1/)
  assert.match(md, /## 原文\n会议记录原文/)
})
