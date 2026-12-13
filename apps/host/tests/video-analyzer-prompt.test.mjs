import assert from 'node:assert/strict'
import test from 'node:test'

const mod = await import('../../../plugins/video-analyzer/src/lib/prompt.ts')
const {
  FOLLOWUP_SYSTEM_PROMPT,
  buildFollowUpMessages,
  estimateFollowUpTokens,
  formatFollowUpMarkdown
} = mod

const SAMPLE_SHEETS = ['data:image/jpeg;base64,SHEET1', 'data:image/jpeg;base64,SHEET2']

test('buildFollowUpMessages 默认不附带分镜拼图，仅构造纯文本上下文', () => {
  const messages = buildFollowUpMessages({
    userPromptText: '视频标题：测试\n—— 语音转写稿 ——\n[00:05] 你好',
    report: '## 概述\n这是一段测试报告。',
    sheets: SAMPLE_SHEETS,
    history: [
      { question: '第一问', answer: '第一答' },
      { question: '未完成的提问', answer: '   ' }
    ],
    question: '请展开讲讲第一部分',
    includeSheets: false
  })

  assert.equal(messages[0].role, 'system')
  assert.equal(messages[0].content, FOLLOWUP_SYSTEM_PROMPT)
  assert.equal(messages[1].role, 'user')
  assert.equal(typeof messages[1].content, 'string')
  assert.equal(messages[2].role, 'assistant')
  assert.equal(messages[2].content, '## 概述\n这是一段测试报告。')
  assert.equal(messages[3].role, 'user')
  assert.equal(messages[3].content, '第一问')
  assert.equal(messages[4].role, 'assistant')
  assert.equal(messages[4].content, '第一答')
  assert.equal(messages[5].role, 'user')
  assert.equal(messages[5].content, '请展开讲讲第一部分')
  assert.equal(messages.length, 6)
})

test('buildFollowUpMessages 勾选附带分镜拼图时在首轮 user 消息中附带 image_url', () => {
  const messages = buildFollowUpMessages({
    userPromptText: '视频标题：测试',
    report: '初版报告',
    sheets: SAMPLE_SHEETS,
    history: [],
    question: '第 2 张拼图写了什么？',
    includeSheets: true
  })

  assert.equal(Array.isArray(messages[1].content), true)
  const parts = messages[1].content
  const images = parts.filter((p) => p.type === 'image_url')
  assert.equal(images.length, 2)
  assert.equal(images[0].image_url.url, 'data:image/jpeg;base64,SHEET1')
  assert.equal(images[1].image_url.url, 'data:image/jpeg;base64,SHEET2')
})

test('buildFollowUpMessages 遵循 maxHistoryTurns 裁剪历史轮次并限制单条消息长度', () => {
  const history = Array.from({ length: 10 }, (_, i) => ({
    question: `Q${i + 1}`,
    answer: `A${i + 1}`
  }))
  const messages = buildFollowUpMessages({
    userPromptText: 'x'.repeat(210_000),
    report: '报告',
    sheets: SAMPLE_SHEETS,
    history,
    question: '最新问题',
    includeSheets: false,
    maxHistoryTurns: 3
  })

  // system + initial user + initial assistant + 3*2 history + current question = 10
  assert.equal(messages.length, 10)
  assert.equal(messages[3].content, 'Q8')
  assert.equal(messages[8].content, 'A10')
  assert.equal(messages[9].content, '最新问题')
  assert.ok(messages[1].content.length <= 190_000)
})

test('estimateFollowUpTokens 在附带拼图时按每张 1100 token 累加', () => {
  const baseInput = {
    userPromptText: '视频标题：演示',
    report: '初版报告内容',
    sheets: SAMPLE_SHEETS,
    history: [{ question: '问题', answer: '回答' }],
    question: '继续追问'
  }
  const textOnly = estimateFollowUpTokens({ ...baseInput, includeSheets: false })
  const withSheets = estimateFollowUpTokens({ ...baseInput, includeSheets: true })
  assert.equal(withSheets - textOnly, SAMPLE_SHEETS.length * 1100)
})

test('formatFollowUpMarkdown 导出干净的问答 Markdown 且不包含思考过程', () => {
  const md = formatFollowUpMarkdown('演示视频', [
    {
      id: '1',
      question: '核心结论是什么？',
      answer: '核心结论是保持简单。',
      reasoning: 'SECRET_REASONING_SHOULD_NOT_EXPORT',
      withSheets: false,
      createdAt: 1000
    },
    {
      id: '2',
      question: '画面细节',
      answer: '表格第二列是耗时。',
      reasoning: 'ANOTHER_THOUGHT',
      withSheets: true,
      stopped: true,
      createdAt: 2000
    },
    {
      id: '3',
      question: '失败的问题',
      answer: '',
      reasoning: 'EMPTY_ANSWER_THOUGHT',
      withSheets: false,
      createdAt: 3000
    }
  ])

  assert.match(md, /# 追问记录 · 演示视频/)
  assert.match(md, /## Q1：核心结论是什么？/)
  assert.match(md, /仅文字上下文/)
  assert.match(md, /## Q2：画面细节/)
  assert.match(md, /附带分镜拼图 · 已手动停止/)
  assert.equal(md.includes('SECRET_REASONING_SHOULD_NOT_EXPORT'), false)
  assert.equal(md.includes('ANOTHER_THOUGHT'), false)
  assert.equal(md.includes('失败的问题'), false)
})
