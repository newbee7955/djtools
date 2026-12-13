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

/** 估算发送给视觉大模型的输入 token（保守口径：中文约 1.1/字、其余约 0.3/字符、每张拼图约 1100 token） */
export function estimatePromptTokens(systemPrompt: string, userText: string, sheetCount: number): number {
  const combined = `${systemPrompt}\n${userText}`
  let cjk = 0
  let other = 0
  for (const ch of combined) {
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
  const textTokens = Math.ceil(cjk * 1.1 + other * 0.3)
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
