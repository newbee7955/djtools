import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KbConfigStore, initKbDirectory } from '../src/main/kb/kb-config.ts'
import { KbJobManager } from '../src/main/kb/jobs.ts'
import { KbIngestPipeline } from '../src/main/kb/kb-ingest-pipeline.ts'
import { parseEntryMarkdown } from '../src/main/kb/entry-writer.ts'
import { KB_RESERVED_INBOX_SPACE } from '../src/shared/kb.ts'
import { permitsPluginFrame, requiredCapabilities, validatePluginArguments } from '../src/main/ipc/plugin-policy.ts'

test('KbIngestPipeline runs text, image (vision), file (>20MB omission), sensitive fallback, duplicate pause, reprocess, and 24h undo end-to-end', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-pipe-'))
  try {
    const root = join(dir, 'kb')
    const cfg = new KbConfigStore({ configPath: join(dir, 'cfg.json'), defaultRootDir: root })
    await cfg.init()
    await initKbDirectory(root, cfg.getConfig().spaces)

    const trashed = []
    const opened = []
    const writtenEvents = []
    const jobs = new KbJobManager(root, {
      trashItem: async (p) => {
        trashed.push(p)
      }
    })
    const cardsSeen = []
    let aiAvailable = true
    let saveDuplicateNext = false
    let reprocessTargetSpace = '开发'

    const pipeline = new KbIngestPipeline({
      configStore: cfg,
      jobManager: jobs,
      ai: {
        chat: async (purpose) => {
          if (!aiAvailable) {
            throw new Error('服务暂不可用')
          }
          return {
            model: 'deepseek-flash',
            usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
            content: JSON.stringify(
              purpose === 'vision-ingest'
                ? {
                    space: '开发',
                    category: '前端',
                    isNewCategory: true,
                    type: 'knowledge',
                    title: '界面截图笔记',
                    tags: ['UI'],
                    summary: '按钮截图摘要',
                    fields: { keyPoints: ['关键按钮'], details: '界面说明' },
                    content: '图中有保存按钮和标题栏文字'
                  }
                : {
                    space: reprocessTargetSpace,
                    category: '后端/Node',
                    isNewCategory: true,
                    type: 'problem',
                    title: 'Node 端口占用',
                    tags: ['Node'],
                    summary: 'EADDRINUSE 解决',
                    fields: {
                      phenomenon: '启动失败',
                      cause: '端口占用',
                      solution: 'kill 进程',
                      environment: 'Win11',
                      references: []
                    }
                  }
            )
          }
        },
        hasVisionProvider: () => aiAvailable,
        ensureCloudConsent: async () => true
      },
      confirmCard: async (payload) => {
        cardsSeen.push(payload)
        if (payload.duplicateOf) {
          if (saveDuplicateNext) {
            saveDuplicateNext = false
            return { jobId: payload.jobId, action: 'save' }
          }
          return {
            jobId: payload.jobId,
            action: cardsSeen.filter((c) => c.duplicateOf).length === 2 ? 'open-existing' : 'cancel'
          }
        }
        return { jobId: payload.jobId, action: 'save' }
      },
      onOpenEntry: (relPath) => {
        opened.push(relPath)
      },
      onEntryWritten: (relPath) => {
        writtenEvents.push(relPath)
      }
    })

    // 1. Text ingest
    const t1 = await pipeline.ingestText({ text: 'Error: listen EADDRINUSE :::3000', sourceType: 'clipboard' })
    assert.equal(t1.state, 'written')
    assert.equal(existsSync(join(root, t1.writtenPath)), true)
    assert.ok(writtenEvents.includes(t1.writtenPath))

    // 2. Duplicate text pauses card and cancels or opens existing per decision
    const tDup = await pipeline.ingestText({ text: 'Error: listen EADDRINUSE :::3000', sourceType: 'clipboard' })
    assert.equal(tDup.state, 'canceled')
    assert.ok(cardsSeen[1].duplicateOf)
    assert.equal(cardsSeen[1].duplicateOf.path, t1.writtenPath)

    const tDupOpen = await pipeline.ingestText({ text: 'Error: listen EADDRINUSE :::3000', sourceType: 'clipboard' })
    assert.equal(tDupOpen.state, 'canceled')
    assert.deepEqual(opened, [t1.writtenPath])

    // Saving and then undoing an explicit duplicate must NOT overwrite or erase original entry's hash
    saveDuplicateNext = true
    const tDupSaved = await pipeline.ingestText({ text: 'Error: listen EADDRINUSE :::3000', sourceType: 'clipboard' })
    assert.equal(tDupSaved.state, 'written')
    assert.notEqual(tDupSaved.writtenPath, t1.writtenPath)
    assert.equal((await jobs.findDuplicateBySha256(t1.contentSha256))?.path, t1.writtenPath)
    await pipeline.undoJob(tDupSaved.id)
    assert.equal(trashed.length, 1)
    assert.equal((await jobs.findDuplicateBySha256(t1.contentSha256))?.path, t1.writtenPath)

    // 3. Sensitive text skips AI, sets generic title without secret leakage, populates card warning, and enters Inbox as private
    const tSens = await pipeline.ingestText({
      text: 'OPENAI_API_KEY=sk-proj-1234567890abcdefghijklmno',
      sourceType: 'clipboard'
    })
    assert.equal(tSens.state, 'written')
    assert.equal(tSens.privacy, 'private')
    assert.ok(tSens.writtenPath.startsWith(`${KB_RESERVED_INBOX_SPACE}/`))
    assert.equal(tSens.writtenPath.includes('sk-proj-'), false)
    assert.equal(tSens.writtenPath.includes('OPENAI_API_KEY'), false)
    const sensCard = cardsSeen.find((c) => c.jobId === tSens.id)
    assert.ok(Array.isArray(sensCard?.sensitiveWarning) && sensCard.sensitiveWarning.length > 0)
    assert.equal(sensCard?.title, '敏感内容（待人工整理）')
    const sensMd = parseEntryMarkdown(readFileSync(join(root, tSens.writtenPath), 'utf8'))
    assert.equal(sensMd.frontMatter.title, '敏感内容（待人工整理）')
    assert.equal(sensMd.frontMatter.privacy, 'private')
    assert.equal(sensMd.frontMatter.ai.status, 'skipped')

    // Refusing reprocess on private/sensitive entries
    await assert.rejects(() => pipeline.reprocessPendingEntry(tSens.writtenPath), /私密/)

    // 4. Image ingest goes directly to vision model, saves PNG attachment + embeds in 原文
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    )
    const imgJob = await pipeline.ingestImage({ bytes: png, sourceType: 'screenshot', sourceName: 'shot.png' })
    assert.equal(imgJob.state, 'written')
    const imgMd = readFileSync(join(root, imgJob.writtenPath), 'utf8')
    const parsedImg = parseEntryMarkdown(imgMd)
    assert.equal(parsedImg.frontMatter.space, '开发')
    assert.match(parsedImg.body, /图中有保存按钮和标题栏文字/)
    assert.match(parsedImg.body, /!\[界面截图笔记\]\(.*assets\//)

    // 5. File ingest defaults to link mode (no copy to assets/); copy mode copies <=20MB and omits >20MB from assets/
    const linkedTxtPath = join(dir, 'linked-note.txt')
    writeFileSync(linkedTxtPath, 'Linked txt content for Node debugging\nLine 2', 'utf8')
    const linkedFileJob = await pipeline.ingestFile(linkedTxtPath)
    assert.equal(linkedFileJob.state, 'written')
    assert.equal(linkedFileJob.attachmentPath, undefined)
    assert.equal(linkedFileJob.fileIngestMode, 'link')
    const parsedLinked = parseEntryMarkdown(readFileSync(join(root, linkedFileJob.writtenPath), 'utf8'))
    assert.equal(parsedLinked.frontMatter.attachment, undefined)
    assert.equal(parsedLinked.frontMatter.source.mode, 'link')
    assert.equal(typeof parsedLinked.frontMatter.source.mtime, 'number')

    await cfg.updateConfig({ fileIngestMode: 'copy' })
    const smallTxtPath = join(dir, 'small-note.txt')
    writeFileSync(smallTxtPath, 'Small txt content for Node debugging\nLine 2', 'utf8')
    const smallFileJob = await pipeline.ingestFile(smallTxtPath)
    assert.equal(smallFileJob.state, 'written')
    assert.equal(smallFileJob.fileIngestMode, 'copy')
    assert.ok(smallFileJob.attachmentPath?.startsWith('assets/'))
    assert.equal(existsSync(join(root, smallFileJob.attachmentPath)), true)

    const largeTxtPath = join(dir, 'huge-log.txt')
    const over20Mb = Buffer.alloc(20 * 1024 * 1024 + 256, 'A')
    writeFileSync(largeTxtPath, over20Mb)
    const largeFileJob = await pipeline.ingestFile(largeTxtPath)
    assert.equal(largeFileJob.state, 'written')
    assert.equal(largeFileJob.fileIngestMode, 'copy')
    assert.equal(largeFileJob.attachmentPath, undefined)
    const parsedLarge = parseEntryMarkdown(readFileSync(join(root, largeFileJob.writtenPath), 'utf8'))
    assert.equal(parsedLarge.frontMatter.attachment, undefined)
    assert.equal(parsedLarge.frontMatter.source.mode, 'copy')
    assert.equal(parsedLarge.frontMatter.source.size, over20Mb.byteLength)
    assert.equal(parsedLarge.frontMatter.source.path, largeTxtPath)
    await cfg.updateConfig({ fileIngestMode: 'link' })

    // 6. Pending Inbox entry (both text and image) can be reprocessed when AI recovers
    aiAvailable = false
    const pendingTextJob = await pipeline.ingestText({
      text: 'Offline Node crash note for later AI classification',
      sourceType: 'clipboard'
    })
    assert.equal(pendingTextJob.state, 'written')
    assert.ok(pendingTextJob.writtenPath.startsWith(`${KB_RESERVED_INBOX_SPACE}/`))
    assert.equal(parseEntryMarkdown(readFileSync(join(root, pendingTextJob.writtenPath), 'utf8')).frontMatter.ai.status, 'pending')

    const pendingImgJob = await pipeline.ingestImage({
      bytes: Buffer.concat([png, Buffer.from([0x00, 0x01])]),
      sourceType: 'screenshot',
      sourceName: 'offline shot (1).png'
    })
    assert.equal(pendingImgJob.state, 'written')
    assert.ok(pendingImgJob.writtenPath.startsWith(`${KB_RESERVED_INBOX_SPACE}/`))
    const pendingParsed = parseEntryMarkdown(readFileSync(join(root, pendingImgJob.writtenPath), 'utf8'))
    assert.equal(pendingParsed.frontMatter.ai.status, 'pending')

    await cfg.updateConfig({
      spaces: [
        { name: '开发', defaultPrivacy: 'normal' },
        { name: '工作', defaultPrivacy: 'normal' },
        { name: '生活', defaultPrivacy: 'private' }
      ]
    })
    aiAvailable = true
    reprocessTargetSpace = '生活'
    const reprocessedText = await pipeline.reprocessPendingEntry(pendingTextJob.writtenPath)
    assert.equal(reprocessedText.updated, true)
    assert.ok(reprocessedText.relativePath.startsWith('生活/后端/Node/'))
    assert.equal(existsSync(join(root, pendingTextJob.writtenPath)), false)
    assert.equal(existsSync(join(root, reprocessedText.relativePath)), true)
    const reprocessedTextParsed = parseEntryMarkdown(readFileSync(join(root, reprocessedText.relativePath), 'utf8'))
    assert.equal(reprocessedTextParsed.frontMatter.privacy, 'private')

    const reprocessed = await pipeline.reprocessPendingEntry(pendingImgJob.writtenPath)
    assert.equal(reprocessed.updated, true)
    assert.ok(reprocessed.relativePath.startsWith('开发/前端/'))
    assert.equal(existsSync(join(root, pendingImgJob.writtenPath)), false)
    assert.equal(existsSync(join(root, reprocessed.relativePath)), true)
    const reprocessedParsed = parseEntryMarkdown(readFileSync(join(root, reprocessed.relativePath), 'utf8'))
    assert.equal(reprocessedParsed.frontMatter.ai.status, 'done')
    assert.match(reprocessedParsed.body, /图中有保存按钮和标题栏文字/)
    assert.match(reprocessedParsed.body, /!\[界面截图笔记\]\(<\.\.\/\.\.\/assets\/[^>]+offline shot \(1\)\.png>\)/)

    // 7. Undo trashes original written entry and removes dedup hash
    await pipeline.undoJob(t1.id)
    assert.equal(trashed.length, 2)
    assert.equal(await jobs.findDuplicateBySha256(t1.contentSha256), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('KbIngestPipeline respects card overrides and denied cloud consent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-pipe-ov-'))
  try {
    const root = join(dir, 'kb')
    const cfg = new KbConfigStore({ configPath: join(dir, 'cfg.json'), defaultRootDir: root })
    await cfg.init()
    await initKbDirectory(root, cfg.getConfig().spaces)

    const jobs = new KbJobManager(root, { trashItem: async () => {} })
    let aiCalled = false
    const pipeline = new KbIngestPipeline({
      configStore: cfg,
      jobManager: jobs,
      ai: {
        chat: async () => {
          aiCalled = true
          throw new Error('should not call AI without cloud consent')
        },
        hasVisionProvider: () => false,
        ensureCloudConsent: async () => false
      },
      confirmCard: async (payload) => ({
        jobId: payload.jobId,
        action: 'save',
        overrides: {
          title: '手动归类标题',
          space: '工作',
          category: '方案/评审',
          type: 'reference',
          tags: ['手动', '方案'],
          privacy: 'private'
        }
      })
    })

    const job = await pipeline.ingestText({ text: '未授权云端模型时的本地随手记', sourceType: 'clipboard' })
    assert.equal(aiCalled, false)
    assert.equal(job.state, 'written')
    assert.equal(job.privacy, 'private')
    assert.ok(job.writtenPath.startsWith('工作/方案/评审/'))
    const parsed = parseEntryMarkdown(readFileSync(join(root, job.writtenPath), 'utf8'))
    assert.equal(parsed.frontMatter.title, '手动归类标题')
    assert.equal(parsed.frontMatter.type, 'reference')
    assert.equal(parsed.frontMatter.ai.status, 'skipped')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('plugin-sender, bridge, preload, main index, and entry plugins wire KB ingest safely', () => {
  const senderSrc = readFileSync(new URL('../src/main/ipc/plugin-sender.ts', import.meta.url), 'utf8')
  assert.match(senderSrc, /id === 'screen-pin' && channel === 'plugin:kb:ingest-image'/)

  const bridgeSrc = readFileSync(new URL('../src/main/ipc/bridge.ts', import.meta.url), 'utf8')
  assert.match(bridgeSrc, /handle\(\s*'plugin:kb:ingest-text'/)
  assert.match(bridgeSrc, /handle\(\s*'plugin:kb:ingest-image'/)
  assert.match(bridgeSrc, /handle\(\s*'plugin:kb:ingest-file'[\s\S]*requireFile\(event\.sender/)

  const preloadSrc = readFileSync(new URL('../src/preload/plugin.ts', import.meta.url), 'utf8')
  assert.match(preloadSrc, /plugin:kb:ingest-text/)
  assert.match(preloadSrc, /plugin:kb:ingest-image/)
  assert.match(preloadSrc, /plugin:kb:ingest-file/)

  const mainSrc = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8')
  assert.match(mainSrc, /KbService\.getInstance\(\)\.init\(mainWindow\)/)
  assert.match(mainSrc, /KbService\.getInstance\(\)\.handleArgv\(commandLine\)/)
  assert.match(mainSrc, /KbService\.getInstance\(\)\.dispose\(\)/)

  const clipManifest = JSON.parse(
    readFileSync(new URL('../../../plugins/clipboard-history/manifest.json', import.meta.url), 'utf8')
  )
  assert.ok(clipManifest.permissions.some((p) => p.capability === 'knowledge.base.ingest'))
  const clipApp = readFileSync(new URL('../../../plugins/clipboard-history/src/App.tsx', import.meta.url), 'utf8')
  assert.match(clipApp, /ingestText/)
  assert.match(clipApp, /ingestImage/)

  const pinManifest = JSON.parse(
    readFileSync(new URL('../../../plugins/screen-pin/manifest.json', import.meta.url), 'utf8')
  )
  assert.ok(pinManifest.permissions.some((p) => p.capability === 'knowledge.base.ingest'))
  const pinFloating = readFileSync(
    new URL('../../../plugins/screen-pin/src/components/PinFloatingView.tsx', import.meta.url),
    'utf8'
  )
  assert.match(pinFloating, /doujiaoSDK\?\.kb\?\.ingestImage|kb\.ingestImage/)
})

test('plugin-policy enforces knowledge.base vs knowledge.base.ingest capabilities and KB argument shapes', () => {
  assert.deepEqual(requiredCapabilities('plugin:kb:ingest-text'), ['knowledge.base', 'knowledge.base.ingest'])
  assert.deepEqual(requiredCapabilities('plugin:kb:ingest-image'), ['knowledge.base', 'knowledge.base.ingest'])
  assert.deepEqual(requiredCapabilities('plugin:kb:ingest-file'), ['knowledge.base'])

  const makePluginCtx = (id, publisher, capabilities) => {
    const frame = { url: `doujiao-plugin://${id}/index.html` }
    const contents = { mainFrame: frame }
    const plugin = {
      id,
      enabled: true,
      manifest: {
        id,
        publisher,
        permissions: capabilities.map((capability) => ({ capability }))
      }
    }
    return { event: { sender: contents, senderFrame: frame }, contents, plugin }
  }

  const clipCtx = makePluginCtx('clipboard-history', 'doujiao-official', ['clipboard.history', 'knowledge.base.ingest'])
  assert.equal(permitsPluginFrame(clipCtx.event, clipCtx.contents, clipCtx.plugin, 'plugin:kb:ingest-text'), true)
  assert.equal(permitsPluginFrame(clipCtx.event, clipCtx.contents, clipCtx.plugin, 'plugin:kb:ingest-image'), true)
  assert.equal(permitsPluginFrame(clipCtx.event, clipCtx.contents, clipCtx.plugin, 'plugin:kb:ingest-file'), false)

  // Unofficial plugin claiming knowledge.base must be denied
  const rogueKb = makePluginCtx('evil-plugin', 'third-party', ['knowledge.base'])
  assert.equal(permitsPluginFrame(rogueKb.event, rogueKb.contents, rogueKb.plugin, 'plugin:kb:ingest-file'), false)
  assert.equal(permitsPluginFrame(rogueKb.event, rogueKb.contents, rogueKb.plugin, 'plugin:kb:ingest-text'), false)

  // Official knowledge-base plugin is permitted for ingest-file
  const officialKb = makePluginCtx('knowledge-base', 'doujiao-official', ['knowledge.base'])
  assert.equal(permitsPluginFrame(officialKb.event, officialKb.contents, officialKb.plugin, 'plugin:kb:ingest-file'), true)

  // Argument shape checks
  assert.doesNotThrow(() => validatePluginArguments('plugin:kb:ingest-text', [{ text: 'hello' }]))
  assert.throws(() => validatePluginArguments('plugin:kb:ingest-text', [{ text: '   ' }]))
  assert.throws(() => validatePluginArguments('plugin:kb:ingest-text', ['raw string']))
  assert.doesNotThrow(() =>
    validatePluginArguments('plugin:kb:ingest-image', [{ dataUrl: 'data:image/png;base64,AA==' }])
  )
  assert.throws(() => validatePluginArguments('plugin:kb:ingest-image', [{ dataUrl: 'https://evil.com/x.png' }]))
  assert.doesNotThrow(() => validatePluginArguments('plugin:kb:ingest-file', [{ filePath: 'C:\\docs\\a.md' }]))
  assert.throws(() => validatePluginArguments('plugin:kb:ingest-file', ['C:\\docs\\a.md']))
})

test('KbIngestPipeline adopts suggestedNewType into configStore and renders custom template sections', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-pipe-suggest-'))
  try {
    const root = join(dir, 'kb')
    const cfg = new KbConfigStore({ configPath: join(dir, 'cfg.json'), defaultRootDir: root })
    await cfg.init()
    await initKbDirectory(root, cfg.getConfig().spaces)

    const jobs = new KbJobManager(root, { trashItem: async () => {} })
    const cardsSeen = []

    const pipeline = new KbIngestPipeline({
      configStore: cfg,
      jobManager: jobs,
      ai: {
        chat: async () => ({
          model: 'deepseek-flash',
          usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
          content: JSON.stringify({
            space: '工作',
            category: '例会',
            isNewCategory: true,
            type: 'journal',
            title: '产品需求同步会',
            tags: ['例会', '排期'],
            summary: '确定知识库浏览与分类功能交付节奏',
            fields: {
              date: '2026-12-08',
              items: ['评审方案'],
              attendees: ['张三', '李四'],
              conclusions: '先落地自定义类型与浏览模式',
              todos: ['完成 Step 1 单测']
            },
            suggestedNewType: {
              id: 'meeting',
              label: '会议纪要',
              description: '参会人、结论与待办记录',
              fields: [
                { key: 'attendees', label: '参会人', kind: 'list' },
                { key: 'conclusions', label: '结论', kind: 'text' },
                { key: 'todos', label: '待办', kind: 'list' }
              ]
            }
          })
        }),
        hasVisionProvider: () => false,
        ensureCloudConsent: async () => true
      },
      confirmCard: async (payload) => {
        cardsSeen.push(payload)
        return {
          jobId: payload.jobId,
          action: 'save',
          adoptSuggestedType: true,
          overrides: {
            title: payload.title,
            space: payload.space,
            category: payload.category,
            type: payload.type,
            tags: payload.tags,
            privacy: payload.privacy
          }
        }
      }
    })

    const job = await pipeline.ingestText({
      text: '参会人：张三、李四。结论：先落地自定义类型与浏览模式。待办：完成 Step 1 单测。',
      sourceType: 'clipboard'
    })

    assert.equal(job.state, 'written')
    assert.equal(cardsSeen.length, 1)
    assert.equal(cardsSeen[0].suggestedNewType?.id, 'meeting')
    assert.ok(cardsSeen[0].entryTypes?.some((t) => t.id === 'knowledge'))

    // Config store now includes the adopted custom type
    const savedTypes = cfg.getConfig().entryTypes
    const meetingType = savedTypes.find((t) => t.id === 'meeting')
    assert.ok(meetingType)
    assert.equal(meetingType.label, '会议纪要')
    assert.equal(meetingType.builtin, false)

    // Written Markdown uses adopted type and renders its custom sections
    const md = readFileSync(join(root, job.writtenPath), 'utf8')
    const parsed = parseEntryMarkdown(md)
    assert.equal(parsed.frontMatter.type, 'meeting')
    assert.match(parsed.body, /## 参会人\n- 张三\n- 李四/)
    assert.match(parsed.body, /## 结论\n先落地自定义类型与浏览模式/)
    assert.match(parsed.body, /## 待办\n- 完成 Step 1 单测/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ingestFile coalesces concurrent ingests of the same file into one job/card', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-dedupe-'))
  try {
    const root = join(dir, 'kb')
    const cfg = new KbConfigStore({ configPath: join(dir, 'cfg.json'), defaultRootDir: root })
    await cfg.init()
    await initKbDirectory(root, cfg.getConfig().spaces)
    const jobs = new KbJobManager(root, { trashItem: async () => {} })
    let cards = 0
    let aiCalls = 0
    const pipeline = new KbIngestPipeline({
      configStore: cfg,
      jobManager: jobs,
      ai: {
        chat: async () => {
          aiCalls += 1
          await new Promise((resolve) => setTimeout(resolve, 50))
          return {
            model: 'test-model',
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
            content: JSON.stringify({
              space: '开发',
              category: '',
              isNewCategory: false,
              type: 'knowledge',
              title: '并发去重',
              tags: [],
              summary: '并发去重',
              fields: {}
            })
          }
        },
        hasVisionProvider: () => true,
        ensureCloudConsent: async () => true
      },
      confirmCard: async (payload) => {
        cards += 1
        return { jobId: payload.jobId, action: 'save' }
      }
    })
    const filePath = join(dir, 'same.txt')
    writeFileSync(filePath, '同样的内容', 'utf8')
    const [a, b] = await Promise.all([pipeline.ingestFile(filePath), pipeline.ingestFile(filePath)])
    assert.equal(a.id, b.id)
    assert.equal(cards, 1)
    assert.equal(aiCalls, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('KbIngestPipeline shows a processing card immediately and updates it after AI', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dj-kb-early-card-'))
  try {
    const root = join(dir, 'kb')
    const cfg = new KbConfigStore({ configPath: join(dir, 'cfg.json'), defaultRootDir: root })
    await cfg.init()
    await initKbDirectory(root, cfg.getConfig().spaces)
    const jobs = new KbJobManager(root, { trashItem: async () => {} })
    let early = null
    let ready = null
    let resolveCard = null
    const pipeline = new KbIngestPipeline({
      configStore: cfg,
      jobManager: jobs,
      ai: {
        chat: async () => {
          await new Promise((resolve) => setTimeout(resolve, 30))
          return {
            model: 'test-model',
            usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
            content: JSON.stringify({
              space: '开发',
              category: '',
              isNewCategory: false,
              type: 'knowledge',
              title: 'AI 完成的标题',
              tags: ['测试'],
              summary: 'AI 摘要',
              fields: {}
            })
          }
        },
        hasVisionProvider: () => true,
        ensureCloudConsent: async () => true
      },
      confirmCard: async (payload) => {
        early = early ?? payload
        return await new Promise((resolve) => {
          resolveCard = resolve
        })
      },
      updateCard: (payload) => {
        ready = payload
        resolveCard?.({ jobId: payload.jobId, action: 'save' })
        return true
      }
    })
    const job = await pipeline.ingestText({ text: '测试处理中卡片', sourceType: 'clipboard', sourceName: '测试.txt' })
    assert.equal(job.state, 'written')
    assert.equal(early.processing, true)
    assert.equal(early.aiStatus, 'pending')
    assert.equal(ready.processing, undefined)
    assert.equal(ready.title, 'AI 完成的标题')
    assert.equal(ready.summaryFirstLine, 'AI 摘要')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
