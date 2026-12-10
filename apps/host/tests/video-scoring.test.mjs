import assert from 'node:assert/strict'
import test from 'node:test'

const scoring = await import('../../../plugins/video-analyzer/src/lib/scoring.ts')
const prompt = await import('../../../plugins/video-analyzer/src/lib/prompt.ts')

const { hammingDistance, normalize, textSimilarity, cosine, mmrSelect, similarity } = scoring
const { formatClock, buildReportMessages, buildMessages, buildUserPromptText, DEFAULT_SYSTEM_PROMPT } = prompt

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
})
