import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_KB_ENTRY_TYPES } from '../src/shared/kb.ts'
import { initKbDirectory } from '../src/main/kb/kb-config.ts'
import { normalizeParsedFrontMatter, parseEntryMarkdown, serializeEntryMarkdown } from '../src/main/kb/entry-writer.ts'
import { buildKbTaxonomy, renameOrMergeCategory, renameOrMergeTag } from '../src/main/kb/taxonomy.ts'
import { KbIndexCoordinator } from '../src/main/kb/worker/watcher.ts'

function createTempKb() {
  const dir = mkdtempSync(join(tmpdir(), 'kb-taxonomy-'))
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true })
  }
}

function writeRawEntry(rootDir, relPath, overrides = {}, body = '## 原文\n测试正文\n') {
  const absPath = join(rootDir, ...relPath.split('/'))
  mkdirSync(join(absPath, '..'), { recursive: true })
  const fm = {
    title: '测试条目',
    space: '开发',
    category: '',
    type: 'knowledge',
    tags: [],
    privacy: 'normal',
    status: 'active',
    supersedes: [],
    supersededBy: null,
    related: [],
    source: { type: 'clipboard', sha256: '0123456789abcdef0123456789abcdef' },
    capturedAt: '2026-12-06T10:00:00.000Z',
    updatedAt: '2026-12-06T10:00:00.000Z',
    ai: { status: 'done' },
    contentHash: 'deadbeef',
    ...overrides
  }
  const md = serializeEntryMarkdown(fm, body)
  writeFileSync(absPath, md, 'utf8')
  return absPath
}

function readEntry(rootDir, relPath) {
  const absPath = join(rootDir, ...relPath.split('/'))
  const raw = readFileSync(absPath, 'utf8')
  const { frontMatter, body } = parseEntryMarkdown(raw)
  return { fm: normalizeParsedFrontMatter(frontMatter), body }
}

test('buildKbTaxonomy builds multi-level category trees, spaces, inbox, orphans, tags, and types', () => {
  const customType = {
    id: 'runbook',
    label: '运维手册',
    builtin: false,
    fields: [{ key: 'steps', label: '步骤', kind: 'list' }]
  }
  const config = {
    spaces: [
      { name: '工作', defaultPrivacy: 'private' },
      { name: '开发', defaultPrivacy: 'normal' },
      { name: '生活', defaultPrivacy: 'normal' }
    ],
    entryTypes: [...DEFAULT_KB_ENTRY_TYPES, customType]
  }

  const docs = [
    { path: '开发/root.md', space: '开发', category: '', type: 'knowledge', tags: ['ts', 'node'] },
    { path: '开发/前端/a.md', space: '开发', category: '前端', type: 'problem', tags: ['react', 'ts', 'ts'] },
    { path: '开发/前端/React/b.md', space: '开发', category: '前端/React', type: 'knowledge', tags: ['react', 'hooks'] },
    { path: '开发/前端/React/c.md', space: '开发', category: ' 前端 / React / ', type: 'runbook', tags: ['react'] },
    { path: '开发/前端/React/Hooks/d.md', space: '开发', category: '前端/React/Hooks', type: 'legacy_note', tags: ['hooks'] },
    { path: '开发/后端/Node/e.md', space: '开发', category: '后端/Node', type: 'reference', tags: ['node'] },
    { path: '工作/日报/f.md', space: '工作', category: '日报', type: 'journal', tags: ['周报'] },
    { path: '归档/旧项目/g.md', space: '归档', category: '旧项目', type: 'idea', tags: ['ts'] },
    { path: '收件箱/inbox.md', space: '收件箱', category: '', type: 'knowledge', tags: ['待整理'] }
  ]

  const tax = buildKbTaxonomy(docs, config)
  assert.equal(tax.totalDocs, docs.length)

  // Space order: configured spaces first (preserving order), then orphan space, then 收件箱 at the end
  assert.deepEqual(
    tax.spaces.map((s) => s.name),
    ['工作', '开发', '生活', '归档', '收件箱']
  )
  assert.equal(tax.spaces[0].defaultPrivacy, 'private')
  assert.equal(tax.spaces[0].totalCount, 1)
  assert.equal(tax.spaces[0].directCount, 0)
  assert.equal(tax.spaces[2].totalCount, 0)
  assert.equal(tax.spaces[2].directCount, 0)
  assert.equal(tax.spaces[3].name, '归档')
  assert.equal(tax.spaces[3].totalCount, 1)
  assert.equal(tax.spaces[4].name, '收件箱')
  assert.equal(tax.spaces[4].isInbox, true)
  assert.equal(tax.spaces[4].defaultPrivacy, 'normal')
  assert.equal(tax.spaces[4].directCount, 1)
  assert.equal(tax.spaces[4].totalCount, 1)

  // Multi-level category counts under 开发
  const devSpace = tax.spaces[1]
  assert.equal(devSpace.directCount, 1)
  assert.equal(devSpace.totalCount, 6)
  assert.deepEqual(
    devSpace.categories.map((c) => c.name),
    ['后端', '前端'].sort((a, b) => a.localeCompare(b, 'zh-CN'))
  )
  const frontend = devSpace.categories.find((c) => c.name === '前端')
  assert.ok(frontend)
  assert.equal(frontend.path, '前端')
  assert.equal(frontend.directCount, 1)
  assert.equal(frontend.totalCount, 4)
  assert.equal(frontend.children.length, 1)

  const reactNode = frontend.children[0]
  assert.equal(reactNode.name, 'React')
  assert.equal(reactNode.path, '前端/React')
  assert.equal(reactNode.directCount, 2)
  assert.equal(reactNode.totalCount, 3)
  assert.equal(reactNode.children.length, 1)

  const hooksNode = reactNode.children[0]
  assert.equal(hooksNode.name, 'Hooks')
  assert.equal(hooksNode.path, '前端/React/Hooks')
  assert.equal(hooksNode.directCount, 1)
  assert.equal(hooksNode.totalCount, 1)
  assert.deepEqual(hooksNode.children, [])

  const backend = devSpace.categories.find((c) => c.name === '后端')
  assert.ok(backend)
  assert.equal(backend.directCount, 0)
  assert.equal(backend.totalCount, 1)
  assert.equal(backend.children[0].path, '后端/Node')
  assert.equal(backend.children[0].directCount, 1)
  assert.equal(backend.children[0].totalCount, 1)

  // Tag stats: sorted by count DESC, then localeCompare('zh-CN') ASC
  // react: 3, ts: 3 (deduped in a.md!), hooks: 2, node: 2, 待整理: 1, 周报: 1
  const expectedTags = [
    { tag: 'react', count: 3 },
    { tag: 'ts', count: 3 },
    { tag: 'hooks', count: 2 },
    { tag: 'node', count: 2 },
    ...[
      { tag: '待整理', count: 1 },
      { tag: '周报', count: 1 }
    ].sort((a, b) => a.tag.localeCompare(b.tag, 'zh-CN'))
  ]
  assert.deepEqual(tax.tags, expectedTags)

  // Types: configured order (builtin + custom) followed by orphan type
  assert.deepEqual(tax.types, [
    { id: 'problem', label: '问题解决', builtin: true, count: 1 },
    { id: 'knowledge', label: '知识笔记', builtin: true, count: 3 },
    { id: 'reference', label: '参考资料', builtin: true, count: 1 },
    { id: 'journal', label: '日志总结', builtin: true, count: 1 },
    { id: 'idea', label: '想法待办', builtin: true, count: 1 },
    { id: 'runbook', label: '运维手册', builtin: false, count: 1 },
    { id: 'legacy_note', label: 'legacy_note', builtin: false, count: 1 }
  ])

  // Without inbox docs, 收件箱 is omitted
  const emptyTax = buildKbTaxonomy([], config)
  assert.equal(emptyTax.totalDocs, 0)
  assert.deepEqual(
    emptyTax.spaces.map((s) => s.name),
    ['工作', '开发', '生活']
  )
})

test('renameOrMergeCategory renames nested categories, updates front-matter, cleans empty dirs, and updates cross-entry refs', async () => {
  const { dir, cleanup } = createTempKb()
  try {
    await initKbDirectory(dir, [
      { name: '开发', defaultPrivacy: 'normal' },
      { name: '工作', defaultPrivacy: 'normal' }
    ])

    writeRawEntry(dir, '开发/前端/a.md', {
      title: '前端入门',
      space: '开发',
      category: '前端'
    })
    writeRawEntry(dir, '开发/前端/React/b.md', {
      title: 'React Hooks',
      space: '开发',
      category: '前端/React',
      related: ['开发/前端/a.md']
    })
    writeRawEntry(dir, '工作/总结/ref.md', {
      title: '架构回顾',
      space: '工作',
      category: '总结',
      supersedes: ['开发/前端/a.md'],
      supersededBy: '开发/前端/React/b.md',
      related: ['开发/前端/React/b.md', '开发/前端/a.md']
    })

    let changedPayload = null
    const res = await renameOrMergeCategory(
      dir,
      { space: '开发', fromCategory: '前端', toCategory: 'Web前端' },
      {
        onEntriesChanged: (changed) => {
          changedPayload = changed
        }
      }
    )

    assert.equal(res.movedCount, 2)
    assert.equal(res.updatedRefCount, 2) // both moved b.md and 工作/总结/ref.md referenced moved paths
    assert.deepEqual(res.items, [
      { oldPath: '开发/前端/a.md', newPath: '开发/Web前端/a.md' },
      { oldPath: '开发/前端/React/b.md', newPath: '开发/Web前端/React/b.md' }
    ])

    assert.equal(existsSync(join(dir, '开发', 'Web前端', 'a.md')), true)
    assert.equal(existsSync(join(dir, '开发', 'Web前端', 'React', 'b.md')), true)
    assert.equal(existsSync(join(dir, '开发', '前端', 'React')), false)
    assert.equal(existsSync(join(dir, '开发', '前端')), false)

    const entryA = readEntry(dir, '开发/Web前端/a.md')
    assert.equal(entryA.fm.category, 'Web前端')
    assert.notEqual(entryA.fm.updatedAt, '2026-12-06T10:00:00.000Z')

    const entryB = readEntry(dir, '开发/Web前端/React/b.md')
    assert.equal(entryB.fm.category, 'Web前端/React')
    assert.deepEqual(entryB.fm.related, ['开发/Web前端/a.md'])

    const refEntry = readEntry(dir, '工作/总结/ref.md')
    assert.deepEqual(refEntry.fm.supersedes, ['开发/Web前端/a.md'])
    assert.equal(refEntry.fm.supersededBy, '开发/Web前端/React/b.md')
    assert.deepEqual(refEntry.fm.related, ['开发/Web前端/React/b.md', '开发/Web前端/a.md'])

    assert.ok(changedPayload)
    assert.deepEqual(changedPayload.removedPaths, ['开发/前端/a.md', '开发/前端/React/b.md'])
    assert.deepEqual(
      new Set(changedPayload.addedOrUpdatedPaths),
      new Set(['开发/Web前端/a.md', '开发/Web前端/React/b.md', '工作/总结/ref.md'])
    )
  } finally {
    cleanup()
  }
})

test('renameOrMergeCategory adjusts relative attachment and inline markdown image paths when depth changes', async () => {
  const { dir, cleanup } = createTempKb()
  try {
    await initKbDirectory(dir, [{ name: '开发', defaultPrivacy: 'normal' }])
    mkdirSync(join(dir, 'assets', '2026', '12'), { recursive: true })
    writeFileSync(join(dir, 'assets', '2026', '12', 'abc12345-shot.png'), Buffer.from('png'))
    writeFileSync(join(dir, 'assets', '2026', '12', 'abc12345-my (1).png'), Buffer.from('png'))

    writeRawEntry(
      dir,
      '开发/前端/React/shot.md',
      {
        title: '截图记录',
        space: '开发',
        category: '前端/React',
        attachment: '../../../assets/2026/12/abc12345-shot.png'
      },
      '## 原文\n![截图记录](../../../assets/2026/12/abc12345-shot.png)\n\n补充说明。\n'
    )
    writeRawEntry(
      dir,
      '开发/前端/React/spaced.md',
      {
        title: '带空格图片',
        space: '开发',
        category: '前端/React',
        attachment: '../../../assets/2026/12/abc12345-my (1).png'
      },
      '## 原文\n![带空格图片](<../../../assets/2026/12/abc12345-my (1).png>)\n'
    )

    // Merge 前端/React -> 前端 (depth 2 -> 1)
    const res = await renameOrMergeCategory(dir, {
      space: '开发',
      fromCategory: '前端/React',
      toCategory: '前端'
    })
    assert.equal(res.movedCount, 2)

    const shot = readEntry(dir, '开发/前端/shot.md')
    assert.equal(shot.fm.category, '前端')
    assert.equal(shot.fm.attachment, '../../assets/2026/12/abc12345-shot.png')
    assert.match(shot.body, /!\[截图记录\]\(\.\.\/\.\.\/assets\/2026\/12\/abc12345-shot\.png\)/)
    assert.equal(shot.body.includes('../../../assets/'), false)

    const spaced = readEntry(dir, '开发/前端/spaced.md')
    assert.equal(spaced.fm.attachment, '../../assets/2026/12/abc12345-my (1).png')
    assert.match(spaced.body, /!\[带空格图片\]\(<\.\.\/\.\.\/assets\/2026\/12\/abc12345-my \(1\)\.png>\)/)

    // Move 前端 -> space root '' (depth 1 -> 0)
    const resRoot = await renameOrMergeCategory(dir, {
      space: '开发',
      fromCategory: '前端',
      toCategory: ''
    })
    assert.equal(resRoot.movedCount, 2)

    const shotRoot = readEntry(dir, '开发/shot.md')
    assert.equal(shotRoot.fm.category, '')
    assert.equal(shotRoot.fm.attachment, '../assets/2026/12/abc12345-shot.png')
    assert.match(shotRoot.body, /!\[截图记录\]\(\.\.\/assets\/2026\/12\/abc12345-shot\.png\)/)
  } finally {
    cleanup()
  }
})

test('renameOrMergeCategory appends numeric suffix on filename collision during merge', async () => {
  const { dir, cleanup } = createTempKb()
  try {
    await initKbDirectory(dir, [{ name: '开发', defaultPrivacy: 'normal' }])

    writeRawEntry(
      dir,
      '开发/前端/same.md',
      { title: '原有条目', space: '开发', category: '前端' },
      '## 原文\n原有正文\n'
    )
    writeRawEntry(
      dir,
      '开发/前端/React/same.md',
      { title: '合并条目', space: '开发', category: '前端/React' },
      '## 原文\n合并正文\n'
    )

    const res = await renameOrMergeCategory(dir, {
      space: '开发',
      fromCategory: '前端/React',
      toCategory: '前端'
    })

    assert.equal(res.movedCount, 1)
    assert.deepEqual(res.items, [{ oldPath: '开发/前端/React/same.md', newPath: '开发/前端/same-2.md' }])

    const original = readEntry(dir, '开发/前端/same.md')
    assert.equal(original.fm.title, '原有条目')
    assert.match(original.body, /原有正文/)

    const merged = readEntry(dir, '开发/前端/same-2.md')
    assert.equal(merged.fm.title, '合并条目')
    assert.equal(merged.fm.category, '前端')
    assert.match(merged.body, /合并正文/)
  } finally {
    cleanup()
  }
})

test('renameOrMergeCategory rejects reserved spaces, invalid paths, and no-op moves', async () => {
  const { dir, cleanup } = createTempKb()
  try {
    await initKbDirectory(dir, [{ name: '开发', defaultPrivacy: 'normal' }])

    await assert.rejects(
      () => renameOrMergeCategory(dir, { space: '收件箱', fromCategory: 'a', toCategory: 'b' }),
      /收件箱/
    )
    await assert.rejects(
      () => renameOrMergeCategory(dir, { space: 'assets', fromCategory: 'a', toCategory: 'b' }),
      /assets/
    )
    await assert.rejects(
      () => renameOrMergeCategory(dir, { space: '../evil', fromCategory: 'a', toCategory: 'b' }),
      /空间名称无效/
    )
    await assert.rejects(
      () => renameOrMergeCategory(dir, { space: '.hidden', fromCategory: 'a', toCategory: 'b' }),
      /空间名称无效/
    )
    await assert.rejects(
      () => renameOrMergeCategory(dir, { space: '开发', fromCategory: '', toCategory: 'b' }),
      /源分类路径无效/
    )
    await assert.rejects(
      () => renameOrMergeCategory(dir, { space: '开发', fromCategory: '../evil', toCategory: 'b' }),
      /源分类路径无效/
    )
    await assert.rejects(
      () => renameOrMergeCategory(dir, { space: '开发', fromCategory: '前端', toCategory: '///' }),
      /目标分类路径无效/
    )
    await assert.rejects(
      () => renameOrMergeCategory(dir, { space: '开发', fromCategory: '前端', toCategory: 'CON' }),
      /目标分类路径无效/
    )
    await assert.rejects(
      () => renameOrMergeCategory(dir, { space: '开发', fromCategory: '前端', toCategory: '../evil' }),
      /目标分类路径无效/
    )
    await assert.rejects(
      () => renameOrMergeCategory(dir, { space: '开发', fromCategory: '前端/React', toCategory: '前端/React' }),
      /相同/
    )

    // Non-existent source category safely returns empty result
    const emptyRes = await renameOrMergeCategory(dir, {
      space: '开发',
      fromCategory: '不存在的分类',
      toCategory: '新分类'
    })
    assert.deepEqual(emptyRes, { movedCount: 0, updatedRefCount: 0, items: [] })
  } finally {
    cleanup()
  }
})

test('renameOrMergeTag renames, merges with deduplication, deletes tags, and skips .kb/ and assets/', async () => {
  const { dir, cleanup } = createTempKb()
  try {
    await initKbDirectory(dir, [
      { name: '开发', defaultPrivacy: 'normal' },
      { name: '工作', defaultPrivacy: 'normal' }
    ])

    writeRawEntry(dir, '开发/运维/a.md', {
      title: '容器部署',
      space: '开发',
      category: '运维',
      tags: ['docker', 'k8s', 'linux']
    })
    writeRawEntry(dir, '开发/运维/b.md', {
      title: '集群排障',
      space: '开发',
      category: '运维',
      tags: ['Kubernetes', 'docker', 'k8s']
    })
    writeRawEntry(dir, '工作/笔记/c.md', {
      title: '普通笔记',
      space: '工作',
      category: '笔记',
      tags: ['复盘']
    })
    // Protected dirs that must be skipped
    writeRawEntry(dir, '.kb/internal.md', {
      title: '内部文件',
      space: '开发',
      category: '',
      tags: ['k8s']
    })
    writeRawEntry(dir, 'assets/readme.md', {
      title: '附件说明',
      space: '开发',
      category: '',
      tags: ['k8s']
    })

    let notifiedPaths = null
    const renameRes = await renameOrMergeTag(
      dir,
      { fromTag: 'k8s', toTag: 'Kubernetes' },
      {
        onEntriesChanged: (paths) => {
          notifiedPaths = paths
        }
      }
    )

    assert.equal(renameRes.updatedCount, 2)
    assert.deepEqual(new Set(renameRes.updatedPaths), new Set(['开发/运维/a.md', '开发/运维/b.md']))
    assert.deepEqual(new Set(notifiedPaths), new Set(['开发/运维/a.md', '开发/运维/b.md']))

    // Order preserved on simple rename
    assert.deepEqual(readEntry(dir, '开发/运维/a.md').fm.tags, ['docker', 'Kubernetes', 'linux'])
    // Deduplicated and order preserved on merge
    assert.deepEqual(readEntry(dir, '开发/运维/b.md').fm.tags, ['Kubernetes', 'docker'])
    // Non-matching entry untouched
    assert.deepEqual(readEntry(dir, '工作/笔记/c.md').fm.tags, ['复盘'])
    // .kb/ and assets/ untouched
    assert.deepEqual(readEntry(dir, '.kb/internal.md').fm.tags, ['k8s'])
    assert.deepEqual(readEntry(dir, 'assets/readme.md').fm.tags, ['k8s'])

    // Delete tag (toTag: '')
    const deleteRes = await renameOrMergeTag(dir, { fromTag: 'docker', toTag: '' })
    assert.equal(deleteRes.updatedCount, 2)
    assert.deepEqual(readEntry(dir, '开发/运维/a.md').fm.tags, ['Kubernetes', 'linux'])
    assert.deepEqual(readEntry(dir, '开发/运维/b.md').fm.tags, ['Kubernetes'])

    // Validation checks
    await assert.rejects(() => renameOrMergeTag(dir, { fromTag: '', toTag: 'x' }), /原标签无效/)
    await assert.rejects(() => renameOrMergeTag(dir, { fromTag: 'a'.repeat(51), toTag: 'x' }), /原标签无效/)
    await assert.rejects(() => renameOrMergeTag(dir, { fromTag: 'x', toTag: 'a'.repeat(51) }), /50/)
    await assert.rejects(() => renameOrMergeTag(dir, { fromTag: 'Kubernetes', toTag: 'Kubernetes' }), /相同/)
    await assert.rejects(() => renameOrMergeTag(dir, { fromTag: 'k8s\n', toTag: 'ok' }), /原标签无效/)
    await assert.rejects(() => renameOrMergeTag(dir, { fromTag: 'Kubernetes', toTag: 'bad\ntag' }), /非法控制字符/)
    await assert.rejects(() => renameOrMergeTag(dir, { fromTag: 'Kubernetes', toTag: 'bad\u0000tag' }), /非法控制字符/)
  } finally {
    cleanup()
  }
})

test('renameOrMergeCategory rejects descendant targets and >3-segment or unsanitized fromCategory', async () => {
  const { dir, cleanup } = createTempKb()
  try {
    await initKbDirectory(dir, [{ name: '开发', defaultPrivacy: 'normal' }])
    writeRawEntry(dir, '开发/前端/a.md', { title: 'A', space: '开发', category: '前端' })

    // Descendant target rejected
    await assert.rejects(
      () => renameOrMergeCategory(dir, { space: '开发', fromCategory: '前端', toCategory: '前端/React' }),
      /不能将分类移动到自身的子分类下/
    )
    if (process.platform === 'win32') {
      await assert.rejects(
        () => renameOrMergeCategory(dir, { space: '开发', fromCategory: 'React', toCategory: 'react/Hooks' }),
        /不能将分类移动到自身的子分类下/
      )
    }

    // >3-segment fromCategory rejected (must not silently truncate to 3 segments!)
    await assert.rejects(
      () => renameOrMergeCategory(dir, { space: '开发', fromCategory: 'a/b/c/d', toCategory: 'x' }),
      /源分类路径无效/
    )
    // Segment exceeding 40 chars rejected without silent truncation
    await assert.rejects(
      () => renameOrMergeCategory(dir, { space: '开发', fromCategory: 'a'.repeat(45), toCategory: 'x' }),
      /源分类路径无效/
    )
    // Empty/trailing/control-char segments rejected
    await assert.rejects(
      () => renameOrMergeCategory(dir, { space: '开发', fromCategory: '前端/', toCategory: 'x' }),
      /源分类路径无效/
    )
    await assert.rejects(
      () => renameOrMergeCategory(dir, { space: '开发', fromCategory: '前端\n恶意', toCategory: 'x' }),
      /源分类路径无效/
    )
    await assert.rejects(
      () => renameOrMergeCategory(dir, { space: '开发', fromCategory: '前端', toCategory: '目标\n换行' }),
      /目标分类路径无效/
    )
  } finally {
    cleanup()
  }
})

test('renameOrMergeCategory handles case-only rename and deletePaths prevents duplicate SQLite rows', async () => {
  const { dir, cleanup } = createTempKb()
  const coordinator = new KbIndexCoordinator({
    rootDir: dir,
    watchEnabled: false,
    embedder: null
  })
  try {
    await initKbDirectory(dir, [{ name: '开发', defaultPrivacy: 'normal' }])
    writeRawEntry(dir, '开发/frontend/react/a.md', {
      title: 'React 笔记',
      space: '开发',
      category: 'frontend/react'
    })
    writeRawEntry(dir, '开发/ref.md', {
      title: '引用条目',
      space: '开发',
      category: '',
      related: ['开发/frontend/react/a.md']
    })

    await coordinator.start()
    assert.equal(coordinator.listDocuments().length, 2)

    const res = await renameOrMergeCategory(
      dir,
      { space: '开发', fromCategory: 'frontend/react', toCategory: 'Frontend/React' },
      {
        onEntriesChanged: async ({ removedPaths, addedOrUpdatedPaths }) => {
          if (removedPaths.length > 0) {
            coordinator.deletePaths(removedPaths)
          }
          for (const p of addedOrUpdatedPaths) {
            await coordinator.enqueue(p, 'ingest')
          }
        }
      }
    )

    assert.equal(res.movedCount, 1)
    assert.deepEqual(res.items, [
      { oldPath: '开发/frontend/react/a.md', newPath: '开发/Frontend/React/a.md' }
    ])

    // Verify exact directory casing on disk
    assert.ok(readdirSync(join(dir, '开发')).includes('Frontend'))
    assert.ok(readdirSync(join(dir, '开发', 'Frontend')).includes('React'))

    const moved = readEntry(dir, '开发/Frontend/React/a.md')
    assert.equal(moved.fm.category, 'Frontend/React')
    const refEntry = readEntry(dir, '开发/ref.md')
    assert.deepEqual(refEntry.fm.related, ['开发/Frontend/React/a.md'])

    // Verify SQLite has zero duplicate rows and exact new casing
    const indexedDocs = coordinator.listDocuments()
    assert.equal(indexedDocs.length, 2)
    assert.deepEqual(
      indexedDocs.map((d) => d.path).sort(),
      ['开发/Frontend/React/a.md', '开发/ref.md'].sort()
    )
  } finally {
    await coordinator.stop()
    cleanup()
  }
})
