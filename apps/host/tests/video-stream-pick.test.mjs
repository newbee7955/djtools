import assert from 'node:assert/strict'
import test from 'node:test'

const mod = await import('../../../packages/video-parsers/src/bilibili/stream-url.ts')
const { pickPlayableUrl } = mod

test('选流优先 bilivideo.com 标准端口备用地址', () => {
  // B站真实返回：音频主地址在第三方 CDN 的 8082 端口，备用地址在 bilivideo.com
  const picked = pickPlayableUrl([
    'https://xy120x220x70x51xy.edge.mountaintoys.cn/audio.m4s?e=1',
    'https://upos-sz-mirrorcoso1.bilivideo.com/audio.m4s?e=1'
  ])
  assert.match(picked, /\.bilivideo\.com\//)
})

test('主地址是 bilivideo.com 时直接用主地址', () => {
  const main = 'https://upos-sz-mirrorbd.bilivideo.com/video.m4s?e=1'
  assert.equal(pickPlayableUrl([main, 'https://upos-sz-mirrorbd.bilivideo.com/backup.m4s']), main)
})

test('只有 8082 端口地址时回退到它（由宿主策略最终裁决）', () => {
  const only = 'https://xy116x196x156x113xy.mcdn.bilivideo.cn:8082/video.m4s'
  assert.equal(pickPlayableUrl([only]), only)
})

test('跳过空值与非法地址', () => {
  assert.equal(pickPlayableUrl([undefined, null, '', 'not-a-url']), undefined)
  assert.equal(pickPlayableUrl([]), undefined)
})

test('https 优先于 http', () => {
  const picked = pickPlayableUrl([
    'http://upos-sz-mirrorbd.bilivideo.com/a.m4s',
    'https://cdn.example.com/a.m4s'
  ])
  assert.match(picked, /^https:/)
})
