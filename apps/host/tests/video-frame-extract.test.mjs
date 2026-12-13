import assert from 'node:assert/strict'
import test from 'node:test'

const mod = await import('../src/main/media/frame-extract-helpers.ts')
const { computeSceneMinGap, buildSceneSelectFilter, parseSceneMetadata } = mod

test('长视频场景抽帧计算最小间隔以覆盖全片', () => {
  // 1 小时视频、48 候选：间隔约 63.75 秒，不会在前几分钟打满上限
  const gap = computeSceneMinGap(3600, 48)
  assert.ok(gap > 60 && gap < 70, `实际间隔 ${gap}`)
  // 短视频有 0.5 秒下限
  assert.equal(computeSceneMinGap(10, 48), 0.5)
  // 未知时长不强加间隔
  assert.equal(computeSceneMinGap(0, 48), 0)
})

test('场景滤镜包含最小间隔与 lavfi.scene_score 元数据输出', () => {
  const filter = buildSceneSelectFilter({ threshold: 0.3, width: 960, spanSeconds: 1800, candidateCap: 48 })
  assert.match(filter, /gt\(scene,0\.3\)/)
  assert.match(filter, /isnan\(prev_selected_t\)\+gte\(t-prev_selected_t,/)
  assert.match(filter, /metadata=print:key=lavfi\.scene_score/)
  assert.match(filter, /scale=960:-2/)
})

test('解析 metadata=print 输出的时间戳与真实场景分', () => {
  const stderr = [
    '[Parsed_metadata_1 @ 0x1] frame:0    pts:1000000 pts_time:1.25',
    '[Parsed_metadata_1 @ 0x1] lavfi.scene_score=0.456789',
    '[Parsed_metadata_1 @ 0x1] frame:1    pts:5000000 pts_time:5.5',
    '[Parsed_metadata_1 @ 0x1] lavfi.scene_score=0.812345'
  ].join('\n')
  const entries = parseSceneMetadata(stderr, 10)
  assert.deepEqual(entries, [
    { timestamp: 11.25, sceneScore: 0.4568 },
    { timestamp: 15.5, sceneScore: 0.8123 }
  ])
})

test('兼容缺少 scene_score 的 showinfo 输出', () => {
  const stderr = '[Parsed_showinfo_1 @ 0x1] n: 0 pts: 100 pts_time:2.5 duration: 40'
  const entries = parseSceneMetadata(stderr, 0)
  assert.deepEqual(entries, [{ timestamp: 2.5 }])
})
