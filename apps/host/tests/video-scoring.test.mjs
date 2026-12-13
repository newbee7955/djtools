import assert from 'node:assert/strict'
import test from 'node:test'

const scoring = await import('../../../plugins/video-analyzer/src/lib/scoring.ts')
const prompt = await import('../../../plugins/video-analyzer/src/lib/prompt.ts')
const sheets = await import('../../../plugins/video-analyzer/src/lib/sheets.ts')

const { hammingDistance, normalize, textSimilarity, cosine, mmrSelect, similarity } = scoring
const {
  formatClock,
  buildReportMessages,
  buildMessages,
  buildUserPromptText,
  compactTranscript,
  estimatePromptTokens,
  DEFAULT_SYSTEM_PROMPT
} = prompt
const { computeSheetLayout, computeContainRect, formatTileBadge, sampleEvenly, defaultPerSheet } = sheets

const candidate = (file, timestamp, signals, extra = {}) => ({
  file,
  timestamp,
  signals: { scene: 0, ocrNovel: 0, sharpness: 0.5, perceptualDiff: 0.5, ...signals },
  ...extra
})

test('汉明距离与向量余弦', () => {
  assert.equal(hammingDistance(0b1010n, 0b1000n), 1)
  assert.equal(hammingDistance(0n, 0n), 0)
  assert.equal(hammingDistance((1n << 64n) - 1n, 0n), 64)
  assert.ok(Math.abs(cosine(new Float32Array([1, 0]), new Float32Array([1, 0])) - 1) < 1e-6)
  assert.equal(cosine(new Float32Array([1, 0]), new Float32Array([0, 1])), 0)
})

test('归一化处理常量序列', () => {
  assert.deepEqual(normalize([5, 5, 5]), [0.5, 0.5, 0.5])
  assert.deepEqual(normalize([0, 10]), [0, 1])
  assert.deepEqual(normalize([]), [])
})

test('OCR 文本相似度可区分相同与新内容', () => {
  assert.equal(textSimilarity('第一章 概述', '第一章 概述'), 1)
  assert.ok(textSimilarity('第一章 概述', '完全不同的另一段文字') < 0.2)
  assert.equal(textSimilarity('', ''), 1)
  assert.equal(textSimilarity('有内容', ''), 0)
})

test('MMR 选择兼顾相关性与多样性', () => {
  const a = candidate('a.jpg', 0, { scene: 1 })
  const b = candidate('b.jpg', 10, { scene: 0.9 })
  const c = candidate('c.jpg', 20, { scene: 0.2 })
  a.embedding = new Float32Array([1, 0])
  b.embedding = new Float32Array([0.999, 0.01])
  c.embedding = new Float32Array([0, 1])

  const picked = mmrSelect([a, b, c], 2, 0.6)
  assert.equal(picked.length, 2)
  const files = picked.map((item) => item.file)
  assert.ok(files.includes('a.jpg'))
  assert.ok(files.includes('c.jpg'), '应跳过与 a 近乎重复的 b')
  assert.deepEqual(
    picked.map((item) => item.timestamp),
    [...picked.map((item) => item.timestamp)].sort((x, y) => x - y)
  )
})

test('MMR 预算边界', () => {
  const list = [candidate('a.jpg', 0, {}), candidate('b.jpg', 1, {})]
  assert.equal(mmrSelect(list, 0).length, 0)
  assert.equal(mmrSelect(list, 99).length, 2)
  assert.equal(mmrSelect([], 5).length, 0)
})

test('相似度降级到感知哈希', () => {
  const a = candidate('a.jpg', 0, {}, { hash: 0n })
  const b = candidate('b.jpg', 1, {}, { hash: 0n })
  assert.equal(similarity(a, b), 1)
  const c = candidate('c.jpg', 2, {}, { hash: (1n << 64n) - 1n })
  assert.equal(similarity(a, c), 0)
})

test('时间码格式化', () => {
  assert.equal(formatClock(0), '0:00')
  assert.equal(formatClock(65), '1:05')
  assert.equal(formatClock(3725), '1:02:05')
})

test('报告消息包含系统提示、转写与拼图', () => {
  const messages = buildReportMessages(
    {
      title: '示例视频',
      durationLabel: '10:00',
      transcript: '[0:00] 大家好',
      frameTimes: [{ timestamp: 12.5, label: '0:12' }],
      sheetCount: 1
    },
    ['data:image/jpeg;base64,AAAA']
  )
  assert.equal(messages.length, 2)
  assert.equal(messages[0].role, 'system')
  assert.match(String(messages[0].content), /Markdown/)
  const parts = messages[1].content
  assert.ok(Array.isArray(parts))
  assert.equal(parts.filter((part) => part.type === 'image_url').length, 1)
  assert.match(parts[0].text, /示例视频/)
  assert.match(parts[0].text, /\[0:00\] 大家好/)
})

test('编辑后的提示词原样进入消息', () => {
  const userText = buildUserPromptText(
    {
      title: 't',
      durationLabel: '1:00',
      transcript: '内容',
      frameTimes: [{ timestamp: 3, label: '0:03' }],
      sheetCount: 2
    },
    2
  )
  assert.match(userText, /分镜拼图数量：2 张/)

  const messages = buildMessages('我的系统提示词', '重点看第三章', [
    'data:image/jpeg;base64,AAAA',
    'data:image/jpeg;base64,BBBB'
  ])
  assert.equal(messages[0].content, '我的系统提示词')
  const parts = messages[1].content
  assert.equal(parts[0].text, '重点看第三章')
  assert.equal(parts.filter((part) => part.type === 'image_url').length, 2)
  assert.ok(DEFAULT_SYSTEM_PROMPT.length > 10)
  assert.match(DEFAULT_SYSTEM_PROMPT, /mindmap/)
  assert.match(DEFAULT_SYSTEM_PROMPT, /思维导图/)
  assert.match(userText, /#01 0:03/)
})

test('拼图布局自适应横屏/竖屏/方形并保持等比缩放', () => {
  assert.deepEqual(computeSheetLayout(1920, 1080), { cols: 3, tileW: 480, tileH: 270, orientation: 'landscape' })
  assert.deepEqual(computeSheetLayout(1080, 1920), { cols: 4, tileW: 270, tileH: 480, orientation: 'portrait' })
  assert.deepEqual(computeSheetLayout(1080, 1080), { cols: 4, tileW: 360, tileH: 360, orientation: 'square' })
  assert.equal(computeSheetLayout(0, 0).orientation, 'landscape')

  // 9:16 帧放进 480x270 横框不应被横向拉宽
  const rect = computeContainRect(1080, 1920, 0, 0, 480, 270)
  assert.equal(rect.dh, 270)
  assert.equal(rect.dw, 152)
  assert.equal(rect.dx, Math.floor((480 - 152) / 2))

  assert.equal(formatTileBadge(0, 12.9), '#01 0:12')
  assert.equal(formatTileBadge(99, 3725), '#100 1:02:05')
  assert.equal(defaultPerSheet(24, 'portrait'), 12)
  assert.equal(defaultPerSheet(24, 'landscape'), 24)
  assert.equal(defaultPerSheet(96, 'landscape'), 12)
})

test('均匀抽稀保留首尾并精确控制数量', () => {
  const input = Array.from({ length: 10 }, (_, i) => i)
  assert.deepEqual(sampleEvenly(input, 4), [0, 3, 6, 9])
  assert.deepEqual(sampleEvenly(input, 10), input)
  assert.deepEqual(sampleEvenly(input, 1), [0])
  assert.deepEqual(sampleEvenly(input, 0), [])
})

test('转写压缩合并短句并折叠 Whisper 静音重复幻觉', () => {
  const text = compactTranscript([
    { start: 0, end: 1.2, text: '大家好' },
    { start: 1.5, end: 3.0, text: '欢迎来到本期视频' },
    { start: 10, end: 11, text: '谢谢观看' },
    { start: 11.2, end: 12, text: '谢谢观看' },
    { start: 12.2, end: 13, text: '谢谢观看' },
    { start: 13.2, end: 14, text: '谢谢观看' }
  ])
  const lines = text.split('\n')
  assert.equal(lines.length, 2)
  assert.equal(lines[0], '[0:00] 大家好 欢迎来到本期视频')
  assert.equal(lines[1], '[0:10] 谢谢观看 谢谢观看')
})

test('Prompt token 预估随文本和拼图数量增长', () => {
  const base = estimatePromptTokens('系统', '短文本', 1)
  const moreText = estimatePromptTokens('系统', '短文本'.repeat(100), 1)
  const moreSheets = estimatePromptTokens('系统', '短文本', 4)
  assert.ok(moreText > base)
  assert.ok(moreSheets > base + 2000)
})

test('增量 MMR 与大候选集结果一致且快速完成', () => {
  const items = Array.from({ length: 120 }, (_, i) =>
    candidate(`f${i}.jpg`, i * 3, { scene: (i % 10) / 10, sharpness: ((i * 7) % 10) / 10 }, {
      embedding: new Float32Array([Math.cos(i * 0.2), Math.sin(i * 0.2), (i % 5) / 5])
    })
  )
  const t0 = Date.now()
  const picked = mmrSelect(items, 40, 0.7)
  assert.equal(picked.length, 40)
  assert.ok(Date.now() - t0 < 500, '增量 MMR 应在毫秒级完成')
  for (let i = 1; i < picked.length; i++) {
    assert.ok(picked[i].timestamp >= picked[i - 1].timestamp)
  }
})
