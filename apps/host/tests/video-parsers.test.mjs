import assert from 'node:assert/strict'
import test from 'node:test'

const bili = await import('../../../packages/video-parsers/src/bilibili/parser.ts')
const douyin = await import('../../../packages/video-parsers/src/douyin/parser.ts')

const { extractBiliId, parseSeasonInput } = bili
const { extractAwemeId, extractMixId, extractUrlFromText } = douyin

test('识别 B站 BV / av / b23 短链', () => {
  assert.deepEqual(extractBiliId('https://www.bilibili.com/video/BV1xx411c7mD'), { bvid: 'BV1xx411c7mD' })
  assert.deepEqual(extractBiliId('av170001'), { aid: '170001' })
  assert.equal(extractBiliId('https://b23.tv/abc123')?.shortUrl, 'https://b23.tv/abc123')
  assert.equal(extractBiliId('随便一段文字'), null)
})

test('解析 B站合集链接（三种形态）', () => {
  assert.deepEqual(parseSeasonInput('https://space.bilibili.com/12345/lists/6789?type=season'), {
    mid: 12345,
    seasonId: 6789
  })
  assert.deepEqual(parseSeasonInput('https://space.bilibili.com/12345/channel/seriesdetail?sid=6789'), {
    mid: 12345,
    seasonId: 6789
  })
  assert.deepEqual(parseSeasonInput('https://www.bilibili.com/list/12345?sid=6789&bvid=BV1xx'), {
    mid: 12345,
    seasonId: 6789
  })
  assert.equal(parseSeasonInput('https://www.bilibili.com/video/BV1xx411c7mD'), null)
})

test('识别抖音作品 / 合集 / 分享文本', () => {
  assert.equal(extractAwemeId('https://www.douyin.com/video/7300000000000000000'), '7300000000000000000')
  assert.equal(extractAwemeId('7300000000000000000'), '7300000000000000000')
  assert.equal(extractMixId('https://www.douyin.com/collection/7300000000000000001'), '7300000000000000001')
  assert.equal(
    extractUrlFromText('7.43 复制打开抖音 https://v.douyin.com/iAbCdEf/ 看看'),
    'https://v.douyin.com/iAbCdEf/'
  )
  assert.equal(extractAwemeId('没有链接'), null)
})
