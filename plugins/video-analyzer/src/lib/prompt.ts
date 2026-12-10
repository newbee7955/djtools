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

export const DEFAULT_SYSTEM_PROMPT = `你是专业的视频内容分析师。用户提供了视频的语音转写稿和按时间顺序排列的分镜拼图（每格左上角有源视频时间码）。
请输出结构化中文 Markdown 报告，要求：
1. 开头用 3~5 句话概述视频主题与结论。
2. 「章节脉络」按时间顺序分节，每节标题带起止时间（如 02:15–04:30）。
3. 「关键画面」引用具体时间码说明画面内容。
4. 「要点清单」提炼可执行的信息。
5. 只依据提供的转写与画面描述，不要编造未出现的内容；信息不足处明确标注。
6. 「思维导图」用一个 mermaid mindmap 代码块呈现核心结构：根节点写视频标题，分支按上述章节展开，末端节点为关键结论；节点文字保持简短，避免括号、冒号等特殊符号，不要输出第二个 mindmap。
不要输出 JSON，直接输出 Markdown 正文。`

/** 用户文本部分（发送前在页面上可编辑） */
export function buildUserPromptText(input: ReportInput, sheetCount: number): string {
  const timeline = input.frameTimes.map((frame) => `${frame.label}（第 ${frame.timestamp.toFixed(1)} 秒）`).join('\n')
  return [
    `视频标题：${input.title}`,
    `视频时长：${input.durationLabel}`,
    `分镜拼图数量：${sheetCount} 张（每张按时间顺序排列）`,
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
