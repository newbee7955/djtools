import test from 'node:test'
import assert from 'node:assert/strict'
import { buildGlobalTimeline, buildTopicEvolution } from '../src/main/kb/timeline.ts'

function makeDoc(overrides) {
  return {
    path: '开发/示例.md',
    title: '示例条目',
    space: '开发',
    category: '前端',
    type: 'knowledge',
    tags: [],
    privacy: 'normal',
    status: 'active',
    supersedes: [],
    supersededBy: null,
    related: [],
    sourceType: 'clipboard',
    capturedAt: '2026-12-06T10:00:00+08:00',
    updatedAt: '2026-12-06T10:00:00+08:00',
    ...overrides
  }
}

test('buildGlobalTimeline groups events by YYYY-MM-DD, orders newest-first, and emits captured/updated/superseded', () => {
  const docs = [
    // Captured and updated <= 60s later -> only captured
    makeDoc({
      path: '开发/within-60s.md',
      title: '短时间更新不重复计数',
      capturedAt: '2026-12-05T09:00:00+08:00',
      updatedAt: '2026-12-05T09:01:00+08:00'
    }),
    // Captured and updated > 60s later -> captured + updated
    makeDoc({
      path: '开发/updated-doc.md',
      title: '正文持续修订',
      capturedAt: '2026-12-05T10:00:00+08:00',
      updatedAt: '2026-12-06T23:30:00+08:00'
    }),
    // Superseded doc -> captured + superseded (NOT generic updated), with relatedPath/relatedTitle
    makeDoc({
      path: '开发/v1.md',
      title: 'React 缓存方案 v1',
      status: 'superseded',
      supersededBy: '工作\\v2.md',
      capturedAt: '2026-12-04T08:00:00+08:00',
      updatedAt: '2026-12-06T12:00:00+08:00'
    }),
    // Newer doc in another space so cross-space title lookup is verified
    makeDoc({
      path: '工作/v2.md',
      title: 'React 缓存方案 v2',
      space: '工作',
      type: 'problem',
      supersedes: ['开发/v1.md'],
      capturedAt: '2026-12-06T12:00:00+08:00',
      updatedAt: '2026-12-06T12:00:00+08:00'
    })
  ]

  const res = buildGlobalTimeline(docs)

  // Total events:
  // within-60s: captured (12-05 09:00)
  // updated-doc: captured (12-05 10:00), updated (12-06 23:30)
  // v1: captured (12-04 08:00), superseded (12-06 12:00)
  // v2: captured (12-06 12:00)
  assert.equal(res.total, 6)
  assert.equal(res.hasMore, false)
  assert.deepEqual(
    res.groups.map((g) => g.date),
    ['2026-12-06', '2026-12-05', '2026-12-04']
  )

  // 2026-12-06 preserves local date prefix even at 23:30+08:00 (which is 15:30Z)
  const day06 = res.groups[0].events
  assert.equal(day06.length, 3)
  assert.equal(day06[0].path, '开发/updated-doc.md')
  assert.equal(day06[0].kind, 'updated')
  assert.equal(day06[0].date, '2026-12-06')

  // Tie at 2026-12-06T12:00:00+08:00: path ASC ('工作/v2.md' < '开发/v1.md')
  assert.equal(day06[1].path, '工作/v2.md')
  assert.equal(day06[1].kind, 'captured')
  assert.equal(day06[2].path, '开发/v1.md')
  assert.equal(day06[2].kind, 'superseded')
  assert.equal(day06[2].relatedPath, '工作/v2.md')
  assert.equal(day06[2].relatedTitle, 'React 缓存方案 v2')

  // Ensure v1 did not also emit a generic 'updated' event
  const v1Events = res.groups.flatMap((g) => g.events).filter((e) => e.path === '开发/v1.md')
  assert.deepEqual(
    v1Events.map((e) => e.kind),
    ['superseded', 'captured']
  )

  // 2026-12-05 ordering: 10:00 before 09:00
  assert.deepEqual(
    res.groups[1].events.map((e) => [e.path, e.kind]),
    [
      ['开发/updated-doc.md', 'captured'],
      ['开发/within-60s.md', 'captured']
    ]
  )

  // Space filter still resolves supersededBy title across all docs
  const devOnly = buildGlobalTimeline(docs, { space: '开发' })
  const devSuperseded = devOnly.groups
    .flatMap((g) => g.events)
    .find((e) => e.path === '开发/v1.md' && e.kind === 'superseded')
  assert.ok(devSuperseded)
  assert.equal(devSuperseded.relatedPath, '工作/v2.md')
  assert.equal(devSuperseded.relatedTitle, 'React 缓存方案 v2')
})

test('buildGlobalTimeline tie-breaks same-timestamp same-path by kind priority (superseded > updated > captured)', () => {
  const docs = [
    makeDoc({
      path: '开发/instant-superseded.md',
      title: '同刻被取代',
      status: 'superseded',
      supersededBy: null,
      capturedAt: '2026-12-06T15:00:00+08:00',
      updatedAt: '2026-12-06T15:00:00+08:00'
    })
  ]

  const res = buildGlobalTimeline(docs)
  assert.equal(res.total, 2)
  assert.deepEqual(
    res.groups[0].events.map((e) => e.kind),
    ['superseded', 'captured']
  )
  assert.notEqual(res.groups[0].events[0].id, res.groups[0].events[1].id)
})

test('buildGlobalTimeline filters by space, type, dateFrom/dateTo, excludePrivate, and paginates with limit/offset', () => {
  const docs = [
    makeDoc({
      path: '开发/a.md',
      title: 'A',
      space: '开发',
      type: 'problem',
      privacy: 'normal',
      capturedAt: '2026-12-01T10:00:00+08:00',
      updatedAt: '2026-12-01T10:00:00+08:00'
    }),
    makeDoc({
      path: '开发/b.md',
      title: 'B',
      space: '开发',
      type: 'problem',
      privacy: 'private',
      capturedAt: '2026-12-02T10:00:00+08:00',
      updatedAt: '2026-12-02T10:00:00+08:00'
    }),
    makeDoc({
      path: '工作/c.md',
      title: 'C',
      space: '工作',
      type: 'journal',
      privacy: 'normal',
      capturedAt: '2026-12-03T10:00:00+08:00',
      updatedAt: '2026-12-03T10:00:00+08:00'
    }),
    makeDoc({
      path: '开发/d.md',
      title: 'D',
      space: '开发',
      type: 'problem',
      privacy: 'normal',
      capturedAt: '2026-12-04T10:00:00+08:00',
      updatedAt: '2026-12-05T10:00:00+08:00'
    }),
    makeDoc({
      path: '开发/e.md',
      title: 'E',
      space: '开发',
      type: 'idea',
      privacy: 'normal',
      capturedAt: '2026-12-06T10:00:00+08:00',
      updatedAt: '2026-12-06T10:00:00+08:00'
    })
  ]

  // Filter: space=开发, type=problem, excludePrivate=true -> a (12-01), d captured (12-04), d updated (12-05)
  const filtered = buildGlobalTimeline(docs, {
    space: '开发',
    type: 'problem',
    excludePrivate: true
  })
  assert.equal(filtered.total, 3)
  assert.equal(filtered.hasMore, false)
  assert.deepEqual(
    filtered.groups.flatMap((g) => g.events.map((e) => `${e.path}:${e.kind}`)),
    ['开发/d.md:updated', '开发/d.md:captured', '开发/a.md:captured']
  )

  // Date range filter (YYYY-MM-DD inclusive)
  const ranged = buildGlobalTimeline(docs, {
    dateFrom: '2026-12-02',
    dateTo: '2026-12-04'
  })
  assert.equal(ranged.total, 3)
  assert.deepEqual(
    ranged.groups.flatMap((g) => g.events.map((e) => `${e.date}:${e.path}`)),
    ['2026-12-04:开发/d.md', '2026-12-03:工作/c.md', '2026-12-02:开发/b.md']
  )

  // Pagination: total across all docs = 6 events (e, d-updated, d-captured, c, b, a)
  const page1 = buildGlobalTimeline(docs, { limit: 2, offset: 0 })
  assert.equal(page1.total, 6)
  assert.equal(page1.hasMore, true)
  assert.deepEqual(
    page1.groups.flatMap((g) => g.events.map((e) => `${e.path}:${e.kind}`)),
    ['开发/e.md:captured', '开发/d.md:updated']
  )

  const page2 = buildGlobalTimeline(docs, { limit: 2, offset: 2 })
  assert.equal(page2.total, 6)
  assert.equal(page2.hasMore, true)
  assert.deepEqual(
    page2.groups.flatMap((g) => g.events.map((e) => `${e.path}:${e.kind}`)),
    ['开发/d.md:captured', '工作/c.md:captured']
  )

  const page3 = buildGlobalTimeline(docs, { limit: 2, offset: 4 })
  assert.equal(page3.total, 6)
  assert.equal(page3.hasMore, false)
  assert.deepEqual(
    page3.groups.flatMap((g) => g.events.map((e) => `${e.path}:${e.kind}`)),
    ['开发/b.md:captured', '开发/a.md:captured']
  )

  // Limit clamping (0 -> 1, negative offset -> 0)
  const clamped = buildGlobalTimeline(docs, { limit: 0, offset: -5 })
  assert.equal(clamped.total, 6)
  assert.equal(clamped.hasMore, true)
  assert.equal(clamped.groups.flatMap((g) => g.events).length, 1)
})

test('buildTopicEvolution builds multi-hop evolution chain chronologically and deduplicates edges', () => {
  const docs = [
    makeDoc({
      path: '开发/v3.md',
      title: '方案 v3',
      status: 'active',
      supersedes: ['开发\\v2.md'],
      capturedAt: '2026-12-06T10:00:00+08:00',
      updatedAt: '2026-12-06T10:00:00+08:00'
    }),
    makeDoc({
      path: '开发/v1.md',
      title: '方案 v1',
      status: 'superseded',
      supersededBy: '开发/v2.md',
      related: ['开发/side-note.md'],
      capturedAt: '2026-12-01T10:00:00+08:00',
      updatedAt: '2026-12-03T10:00:00+08:00'
    }),
    makeDoc({
      path: '开发/v2.md',
      title: '方案 v2',
      status: 'superseded',
      supersedes: ['开发/v1.md'],
      supersededBy: '开发/v3.md',
      capturedAt: '2026-12-03T10:00:00+08:00',
      updatedAt: '2026-12-06T10:00:00+08:00'
    }),
    makeDoc({
      path: '开发/side-note.md',
      title: '性能压测补充笔记',
      status: 'active',
      related: ['开发/v1.md'],
      capturedAt: '2026-12-02T10:00:00+08:00',
      updatedAt: '2026-12-02T10:00:00+08:00'
    }),
    makeDoc({
      path: '生活/unrelated.md',
      title: '无关条目',
      space: '生活',
      capturedAt: '2026-12-05T10:00:00+08:00',
      updatedAt: '2026-12-05T10:00:00+08:00'
    })
  ]

  // Query with Windows backslash path on middle node v2
  const evo = buildTopicEvolution(docs, '开发\\v2.md')

  assert.equal(evo.anchorPath, '开发/v2.md')
  assert.deepEqual(
    evo.nodes.map((n) => ({ path: n.path, isAnchor: n.isAnchor })),
    [
      { path: '开发/v1.md', isAnchor: false },
      { path: '开发/side-note.md', isAnchor: false },
      { path: '开发/v2.md', isAnchor: true },
      { path: '开发/v3.md', isAnchor: false }
    ]
  )

  // Edges deduplicated:
  // supersedes: v2 -> v1 (from both v1.supersededBy and v2.supersedes)
  // supersedes: v3 -> v2 (from both v2.supersededBy and v3.supersedes)
  // related: side-note <-> v1 emitted once with deterministic from < to
  const supersedesEdges = evo.edges.filter((e) => e.relation === 'supersedes')
  const relatedEdges = evo.edges.filter((e) => e.relation === 'related')

  assert.deepEqual(supersedesEdges, [
    { from: '开发/v2.md', to: '开发/v1.md', relation: 'supersedes' },
    { from: '开发/v3.md', to: '开发/v2.md', relation: 'supersedes' }
  ])
  assert.deepEqual(relatedEdges, [
    { from: '开发/side-note.md', to: '开发/v1.md', relation: 'related' }
  ])
})

test('buildTopicEvolution is cycle-safe, ignores dangling/self/private links, and respects maxNodes', () => {
  const docs = [
    makeDoc({
      path: '开发/A.md',
      title: 'A',
      supersedes: ['开发/B.md', '开发/A.md', '开发/missing.md'],
      supersededBy: '开发/B.md',
      related: ['开发/B.md', '开发/A.md', '开发/private-note.md'],
      capturedAt: '2026-12-01T10:00:00+08:00',
      updatedAt: '2026-12-01T10:00:00+08:00'
    }),
    makeDoc({
      path: '开发/B.md',
      title: 'B',
      supersedes: ['开发/A.md'],
      supersededBy: '开发/A.md',
      related: ['开发/A.md', '开发/C.md'],
      capturedAt: '2026-12-02T10:00:00+08:00',
      updatedAt: '2026-12-02T10:00:00+08:00'
    }),
    makeDoc({
      path: '开发/C.md',
      title: 'C',
      related: ['开发/B.md'],
      capturedAt: '2026-12-03T10:00:00+08:00',
      updatedAt: '2026-12-03T10:00:00+08:00'
    }),
    makeDoc({
      path: '开发/private-note.md',
      title: '私密笔记',
      privacy: 'private',
      related: ['开发/A.md'],
      capturedAt: '2026-12-04T10:00:00+08:00',
      updatedAt: '2026-12-04T10:00:00+08:00'
    })
  ]

  // Cycle-safe + excludes private-note + ignores self-loop & missing.md
  const evo = buildTopicEvolution(docs, '开发/A.md', { excludePrivate: true })
  assert.deepEqual(
    evo.nodes.map((n) => n.path),
    ['开发/A.md', '开发/B.md', '开发/C.md']
  )
  assert.deepEqual(evo.edges, [
    { from: '开发/A.md', to: '开发/B.md', relation: 'supersedes' },
    { from: '开发/B.md', to: '开发/A.md', relation: 'supersedes' },
    { from: '开发/A.md', to: '开发/B.md', relation: 'related' },
    { from: '开发/B.md', to: '开发/C.md', relation: 'related' }
  ])

  // Respects maxNodes
  const capped = buildTopicEvolution(docs, '开发/A.md', { excludePrivate: true, maxNodes: 2 })
  assert.deepEqual(
    capped.nodes.map((n) => n.path),
    ['开发/A.md', '开发/B.md']
  )
  // Edges must only connect nodes included in capped.nodes
  assert.equal(capped.edges.some((e) => e.from === '开发/C.md' || e.to === '开发/C.md'), false)

  // Missing anchor returns empty response
  const missing = buildTopicEvolution(docs, '开发/does-not-exist.md')
  assert.deepEqual(missing, {
    anchorPath: '开发/does-not-exist.md',
    nodes: [],
    edges: []
  })

  // Private anchor excluded when excludePrivate=true
  const privateAnchor = buildTopicEvolution(docs, '开发/private-note.md', { excludePrivate: true })
  assert.deepEqual(privateAnchor, {
    anchorPath: '开发/private-note.md',
    nodes: [],
    edges: []
  })
})

test('buildGlobalTimeline and buildTopicEvolution handle invalid timestamps, ISO bounds, privacy filter, and one-sided links', () => {
  const docs = [
    makeDoc({
      path: '开发/invalid-ts.md',
      title: '无效时间',
      capturedAt: 'not-a-date',
      updatedAt: ''
    }),
    makeDoc({
      path: '开发/fallback-superseded.md',
      title: '回退收录时间',
      status: 'superseded',
      supersededBy: '开发/private-target.md',
      capturedAt: '2026-12-06T09:00:00+08:00',
      updatedAt: ''
    }),
    makeDoc({
      path: '开发/private-target.md',
      title: '私密新版本',
      privacy: 'private',
      supersedes: ['开发/fallback-superseded.md'],
      capturedAt: '2026-12-06T11:00:00+08:00',
      updatedAt: '2026-12-06T11:00:00+08:00'
    }),
    makeDoc({
      path: '开发/one-sided-old.md',
      title: '单向旧条目',
      capturedAt: '2026-12-01T08:00:00+08:00',
      updatedAt: '2026-12-01T08:00:00+08:00'
    }),
    makeDoc({
      path: '开发/one-sided-new.md',
      title: '单向新条目',
      supersedes: ['开发/one-sided-old.md'],
      capturedAt: '2026-12-02T08:00:00+08:00',
      updatedAt: '2026-12-02T08:00:00+08:00'
    })
  ]

  // ISO timestamp filter + excludePrivate hides BOTH private-target path and title in superseded event
  const isoFiltered = buildGlobalTimeline(docs, {
    dateFrom: '2026-12-06T08:30:00+08:00',
    dateTo: '2026-12-06T10:00:00+08:00',
    excludePrivate: true
  })
  assert.equal(isoFiltered.total, 2)
  assert.deepEqual(
    isoFiltered.groups[0].events.map((e) => e.kind),
    ['superseded', 'captured']
  )
  assert.equal(isoFiltered.groups[0].events[0].relatedPath, undefined)
  assert.equal(isoFiltered.groups[0].events[0].relatedTitle, undefined)
  assert.equal('relatedPath' in isoFiltered.groups[0].events[0], false)
  assert.equal('relatedTitle' in isoFiltered.groups[0].events[0], false)

  // When excludePrivate is not set, superseded event retains both relatedPath and relatedTitle
  const withPrivateIncluded = buildGlobalTimeline(docs, {
    dateFrom: '2026-12-06T08:30:00+08:00',
    dateTo: '2026-12-06T10:00:00+08:00'
  })
  assert.equal(withPrivateIncluded.groups[0].events[0].relatedPath, '开发/private-target.md')
  assert.equal(withPrivateIncluded.groups[0].events[0].relatedTitle, '私密新版本')

  // Explicit privacy='private' filter
  const privateOnly = buildGlobalTimeline(docs, { privacy: 'private' })
  assert.equal(privateOnly.total, 1)
  assert.equal(privateOnly.groups[0].events[0].path, '开发/private-target.md')

  // Offset beyond total returns empty groups
  const beyond = buildGlobalTimeline(docs, { offset: 999 })
  assert.equal(beyond.groups.length, 0)
  assert.equal(beyond.hasMore, false)

  // One-sided supersedes link discovered from older node
  const oneSidedEvo = buildTopicEvolution(docs, '开发/one-sided-old.md')
  assert.deepEqual(
    oneSidedEvo.nodes.map((n) => n.path),
    ['开发/one-sided-old.md', '开发/one-sided-new.md']
  )
  assert.deepEqual(oneSidedEvo.edges, [
    { from: '开发/one-sided-new.md', to: '开发/one-sided-old.md', relation: 'supersedes' }
  ])
})

