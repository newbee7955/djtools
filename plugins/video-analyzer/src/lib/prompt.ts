import type { AiChatMessage } from '@doujiao/plugin-sdk'

export interface ReportInput {
  title: string
  durationLabel: string
  transcript: string
  frameTimes: { timestamp: number; label: string }[]
  sheetCount: number
}

export function formatClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`
}

export const DEFAULT_SYSTEM_PROMPT = `你是专业的视频内容分析师。用户提供了视频的语音转写稿和按时间顺序排列的分镜拼图（每格左上角标有 #序号 和源视频时间码，如 #07 02:15）。
请输出结构化中文 Markdown 报告，要求：
1. 开头用 3~5 句话概述视频主题与结论。
2. 「章节脉络」按时间顺序分节，每节标题带起止时间（如 02:15–04:30）。
3. 「关键画面」结合 #序号 与具体时间码说明画面内容。
4. 「要点清单」提炼可执行的信息。
5. 只依据提供的转写与画面描述，不要编造未出现的内容；信息不足处明确标注。
6. 「思维导图」用一个 mermaid mindmap 代码块呈现核心结构：根节点写视频标题，分支按上述章节展开，末端节点为关键结论；节点文字保持简短，避免括号、冒号等特殊符号，不要输出第二个 mindmap。
不要输出 JSON，直接输出 Markdown 正文。`

export interface TranscriptSegmentLike {
  start: number
  end: number
  text: string
}

/**
 * 合并间隔较短的相邻转写片段并折叠连续重复的幻觉句，显著减少 prompt token 且保留时间锚点。
 */
export function compactTranscript(
  segments: readonly TranscriptSegmentLike[],
  options: { maxGapSeconds?: number; maxBlockChars?: number } = {}
): string {
  const maxGap = options.maxGapSeconds ?? 2.5
  const maxBlockChars = options.maxBlockChars ?? 180
  const blocks: { start: number; end: number; texts: string[] }[] = []
  let lastNormalized = ''
  let repeatRun = 0

  for (const seg of segments) {
    const clean = String(seg.text ?? '').replace(/\s+/g, ' ').trim()
    if (!clean) continue
    const normalized = clean.toLowerCase()
    if (normalized === lastNormalized) {
      repeatRun++
      // Whisper 在静音/BGM 处容易连吐多次完全相同的句子，折叠超过 2 次的连续重复
      if (repeatRun >= 2) continue
    } else {
      lastNormalized = normalized
      repeatRun = 0
    }

    const prev = blocks[blocks.length - 1]
    const prevLen = prev ? prev.texts.reduce((sum, t) => sum + t.length, 0) : 0
    if (prev && seg.start - prev.end <= maxGap && prevLen + clean.length + 1 <= maxBlockChars) {
      prev.end = Math.max(prev.end, seg.end)
      prev.texts.push(clean)
    } else {
      blocks.push({ start: seg.start, end: seg.end, texts: [clean] })
    }
  }

  return blocks
    .map((block) => `[${formatClock(block.start)}] ${block.texts.join(' ')}`)
    .join('\n')
}

const MAX_SINGLE_MESSAGE_CHARS = 190_000

function clampMessageText(text: string, maxChars = MAX_SINGLE_MESSAGE_CHARS): string {
  if (text.length <= maxChars) return text
  const suffix = '\n…（内容过长，已截断以适应上下文限制）'
  return text.slice(0, Math.max(0, maxChars - suffix.length)) + suffix
}

function estimateTextTokens(text: string): number {
  let cjk = 0
  let other = 0
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++
    } else {
      other++
    }
  }
  return Math.ceil(cjk * 1.1 + other * 0.3)
}

/** 估算发送给视觉大模型的输入 token（保守口径：中文约 1.1/字、其余约 0.3/字符、每张拼图约 1100 token） */
export function estimatePromptTokens(systemPrompt: string, userText: string, sheetCount: number): number {
  const textTokens = estimateTextTokens(`${systemPrompt}\n${userText}`)
  const imageTokens = Math.max(0, sheetCount) * 1100
  return textTokens + imageTokens
}

/** 用户文本部分（发送前在页面上可编辑） */
export function buildUserPromptText(input: ReportInput, sheetCount: number): string {
  const timeline = input.frameTimes
    .map((frame, index) => `#${String(index + 1).padStart(2, '0')} ${frame.label}（第 ${frame.timestamp.toFixed(1)} 秒）`)
    .join('\n')
  return [
    `视频标题：${input.title}`,
    `视频时长：${input.durationLabel}`,
    `分镜拼图数量：${sheetCount} 张（每张按时间顺序排列，每格左上角标有 #序号 和时间码）`,
    '',
    '—— 语音转写稿 ——',
    input.transcript || '（该视频没有可用的语音转写内容，请主要依据画面分析）',
    '',
    '—— 关键帧时间点 ——',
    timeline || '（无关键帧）'
  ].join('\n')
}

/** 用页面上编辑后的提示词组装最终消息（图片仍由拼图文件生成） */
export function buildMessages(systemPrompt: string, userText: string, sheets: string[]): AiChatMessage[] {
  const content: NonNullable<AiChatMessage['content']> = []
  const parts: any[] = content as any[]
  parts.push({ type: 'text', text: userText })
  sheets.forEach((dataUrl, index) => {
    parts.push({ type: 'text', text: `分镜拼图 ${index + 1}/${sheets.length}：` })
    parts.push({ type: 'image_url', image_url: { url: dataUrl } })
  })
  return [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: parts as AiChatMessage['content'] }
  ]
}

export function buildReportMessages(input: ReportInput, sheets: string[]): AiChatMessage[] {
  return buildMessages(DEFAULT_SYSTEM_PROMPT, buildUserPromptText(input, sheets.length), sheets)
}

export interface FollowUpTurn {
  id: string
  question: string
  answer: string
  reasoning: string
  withSheets: boolean
  createdAt: number
  reasoningMs?: number
  durationMs?: number
  stopped?: boolean
  error?: string
}

export interface FollowUpContextInput {
  userPromptText: string
  report: string
  sheets: readonly string[]
  history: readonly { question: string; answer: string }[]
  question: string
  includeSheets: boolean
  maxHistoryTurns?: number
}

export const FOLLOWUP_SYSTEM_PROMPT = `你是专业的视频内容分析师。用户已经收到针对该视频的初版分析报告，现在正在围绕该视频进行追问。
请直接、准确、有条理地回答用户当前的追问：
1. 仅依据提供的语音转写稿、关键帧时间点、初版分析报告以及（如本次随附）分镜拼图回答，不要编造未出现的内容。
2. 回答时尽量保留具体时间码（如 02:15）和画面编号（如 #07），方便用户回看原片。
3. 直接针对当前问题展开，不要重复复述整份初版报告，也不要强行输出思维导图，除非用户明确要求。
4. 如果本次未附带分镜拼图，且问题涉及初版报告未记录的纯画面细节，请如实说明当前上下文仅含转写与报告文字，并提示用户可勾选「附带分镜拼图」后再追问。`

function selectRecentTurns(
  history: readonly { question: string; answer: string }[],
  maxHistoryTurns = 20
): { question: string; answer: string }[] {
  const valid = history.filter((turn) => turn.question.trim().length > 0 && turn.answer.trim().length > 0)
  const limit = Math.max(0, Math.floor(maxHistoryTurns))
  return limit > 0 ? valid.slice(-limit) : []
}

export function buildFollowUpMessages(input: FollowUpContextInput): AiChatMessage[] {
  const clampedUserText = clampMessageText(input.userPromptText)
  const clampedReport = clampMessageText(input.report)
  const clampedQuestion = clampMessageText(input.question.trim())

  const initialUserContent: AiChatMessage['content'] =
    input.includeSheets && input.sheets.length > 0
      ? ([
          { type: 'text', text: clampedUserText },
          ...input.sheets.flatMap((url, index) => [
            { type: 'text' as const, text: `分镜拼图 ${index + 1}/${input.sheets.length}：` },
            { type: 'image_url' as const, image_url: { url } }
          ])
        ] as AiChatMessage['content'])
      : clampedUserText

  const messages: AiChatMessage[] = [
    { role: 'system', content: FOLLOWUP_SYSTEM_PROMPT },
    { role: 'user', content: initialUserContent },
    { role: 'assistant', content: clampedReport }
  ]

  for (const turn of selectRecentTurns(input.history, input.maxHistoryTurns)) {
    messages.push({ role: 'user', content: clampMessageText(turn.question.trim()) })
    messages.push({ role: 'assistant', content: clampMessageText(turn.answer.trim()) })
  }

  messages.push({ role: 'user', content: clampedQuestion })
  return messages
}

export function estimateFollowUpTokens(input: FollowUpContextInput): number {
  const turns = selectRecentTurns(input.history, input.maxHistoryTurns)
  const parts = [
    FOLLOWUP_SYSTEM_PROMPT,
    input.userPromptText,
    input.report,
    ...turns.flatMap((t) => [t.question, t.answer]),
    input.question
  ]
  const textTokens = estimateTextTokens(parts.join('\n'))
  const sheetCount = input.includeSheets ? input.sheets.length : 0
  return textTokens + Math.max(0, sheetCount) * 1100
}

export function formatFollowUpMarkdown(title: string, turns: readonly FollowUpTurn[]): string {
  const answered = turns.filter((turn) => turn.answer.trim().length > 0)
  const lines: string[] = [`# 追问记录 · ${title}`, '']
  answered.forEach((turn, index) => {
    const contextBadge = turn.withSheets ? '附带分镜拼图' : '仅文字上下文'
    const stoppedBadge = turn.stopped ? ' · 已手动停止（保留部分回答）' : ''
    lines.push(`## Q${index + 1}：${turn.question.trim()}`)
    lines.push(`> 上下文：${contextBadge}${stoppedBadge}`)
    lines.push('')
    lines.push(turn.answer.trim())
    lines.push('')
  })
  return lines.join('\n').trim() + '\n'
}
