import assert from 'node:assert/strict'
import test from 'node:test'

const mod = await import('../../../plugins/video-analyzer/src/lib/episodes.ts')
const {
  episodesFromBiliVideo,
  episodesFromBiliSeason,
  episodesFromDouyin,
  resolveBiliTargets,
  selectEpisodes,
  padIndex
} = mod

const pages = [
  { cid: 1001, page: 1, part: '第一集', duration: 120 },
  { cid: 1002, page: 2, part: '第二集', duration: 90 }
]

test('单 BV 多 P 生成带 cid 的选集', () => {
  const list = episodesFromBiliVideo({ bvid: 'BV1AjCAz3Evi', title: '密码学', pages })
  assert.equal(list.length, 2)
  assert.deepEqual(
    list.map((item) => item.key),
    ['bili:BV1AjCAz3Evi:1001', 'bili:BV1AjCAz3Evi:1002']
  )
  assert.equal(list[0].cid, 1001)
  assert.equal(list[1].title, 'P2 第二集')
  assert.ok(list.every((item) => item.selected && item.source === 'bilibili'))
})

test('单 P 视频标题使用视频标题', () => {
  const list = episodesFromBiliVideo({ bvid: 'BV1x', title: '标题', pages: [pages[0]] })
  assert.equal(list.length, 1)
  assert.equal(list[0].title, '标题')
  assert.equal(list[0].cid, 1001)
})

test('合集条目只有 bvid，cid 留待入队补全', () => {
  const list = episodesFromBiliSeason({
    title: '合集',
    episodes: [
      { bvid: 'BV1a', title: 'A', duration: 60 },
      { bvid: 'BV1b', title: 'B', duration: 70 }
    ]
  })
  assert.deepEqual(
    list.map((item) => item.key),
    ['bili:BV1a', 'bili:BV1b']
  )
  assert.equal(list[0].cid, undefined)
  assert.equal(list[0].title, '01 A')
  assert.equal(padIndex(9), '10')
})

test('入队时合集条目用详情补 cid，已有 cid 不再请求详情', () => {
  const seasonList = episodesFromBiliSeason({ title: '合集', episodes: [{ bvid: 'BV1a', title: 'A', duration: 60 }] })
  const targets = resolveBiliTargets(seasonList[0], pages)
  assert.deepEqual(
    targets.map((item) => item.cid),
    [1001, 1002]
  )

  const direct = episodesFromBiliVideo({ bvid: 'BV1a', title: 'A', pages: [pages[1]] })[0]
  const one = resolveBiliTargets(direct, [])
  assert.equal(one.length, 1)
  assert.equal(one[0].cid, 1002)
})

test('合集条目补详情失败时给出明确错误', () => {
  const seasonList = episodesFromBiliSeason({ title: '合集', episodes: [{ bvid: 'BV1a', title: 'A', duration: 60 }] })
  assert.throws(() => resolveBiliTargets(seasonList[0], []), /没有可用的分集/)
})

test('回归：解析出的 key 在入队阶段保持同一身份（不再二次推导）', () => {
  // 用户场景：单个 BV 链接，但该视频属于合集。
  // 旧实现解析时用 bvid 作 key，入队时用 bvid-cid 作 key，永远匹配不上。
  const fromSeason = episodesFromBiliSeason({ title: '合集', episodes: [{ bvid: 'BV1AjCAz3Evi', title: '密码学', duration: 900 }] })
  const picked = selectEpisodes(fromSeason)
  assert.equal(picked.length, 1)

  // 无论入队阶段走哪条分支，都直接使用 picked 里的身份字段
  const targets = resolveBiliTargets(picked[0], [{ cid: 777, page: 1, part: '正片', duration: 900 }])
  assert.equal(picked[0].bvid, 'BV1AjCAz3Evi')
  assert.equal(targets[0].cid, 777)
  assert.ok(targets.length > 0, '必须至少产出一个可下载目标')
})

test('抖音选集与勾选过滤', () => {
  const list = episodesFromDouyin({
    title: '抖音',
    items: [
      { awemeId: '7300000000000000001', title: '', desc: '描述', duration: 15 },
      { awemeId: '7300000000000000002', title: '标题', desc: '', duration: 20 }
    ]
  })
  assert.deepEqual(
    list.map((item) => item.key),
    ['dy:7300000000000000001', 'dy:7300000000000000002']
  )
  assert.equal(list[0].title, '01 描述')
  assert.equal(list[1].title, '02 标题')

  list[1].selected = false
  assert.deepEqual(
    selectEpisodes(list).map((item) => item.key),
    ['dy:7300000000000000001']
  )
})
