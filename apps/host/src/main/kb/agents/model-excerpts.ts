import type { MaterialEvent } from './core-material.ts'
import { isScriptMaterial } from './script-filter.ts'

const MAX_SESSION_EXCERPTS = 12
const MAX_SESSION_CHARS = 2400
const MAX_EXCERPT_CHARS = 260

const BLOCK = /(?:<|&lt;)\s*(\/?)\s*(think(?:ing)?|reasoning(?:[_-]content)?|analysis|scratchpad|chain[_-]of[_-]thought|tool[_-]?(?:calls?|results?|uses?|outputs?)|function[_-]?(?:calls?|results?)|command[_-]?(?:output|result|name|message|args)|local-command-(?:caveat|stdout|stderr)|stdout|stderr|logs?|stack[_-]?trace|attachments?|system[_-]reminder|system_prompt|environment_context|(?:skills_)?instructions|permissions instructions|app-context|collaboration_mode|developer_message)\b(?:[^<>]*?)(\/?)\s*(?:>|&gt;)/gi
const UNSAFE = [
  /(?:<|&lt;)\s*\/?\s*(?:function|tool|invoke|parameter)\b|["'](?:arguments|tool_call_id|tool_use_id|toolCalls|toolCallId|toolUseResult|functionCall|cmd|command)["']\s*:/i,
  /\x60{3,}\s*(?:powershell|pwsh|bash|zsh|sh|cmd|shell|terminal|diff)\b/i,
  /\b(?:[\w.$]+\/)?[\w.$<>]+\.[\w$<>]+\((?:[\w$.]+\.java:\d+|Native Method|Unknown Source)\)/i,
  /(?:<|&lt;)\s*\/?\s*(?:think(?:ing)?|reasoning|analysis|scratchpad|chain[_-]of[_-]thought|(?:tool|function)[_-]?(?:calls?|results?|uses?|outputs?)|stdout|stderr)\b/i,
  /\[\s*\/?\s*(?:think(?:ing)?|reasoning|analysis|scratchpad|(?:tool|function)[_-]?(?:calls?|results?|uses?|outputs?))\s*\]|<\|(?:analysis|thinking|commentary|tool)\|>/i,
  /(?:["'](?:type|role|channel)["']|^[ \t-]*(?:type|role|channel))\s*:\s*["']?(?:reasoning(?:_content)?|analysis|thinking|commentary|tool(?:_calls?|_results?|_uses?)?|function(?:_call)?|command_execution|attachment)\b/im,
  /["'](?:reasoning_content|tool_calls?|tool_results?|function_call|stdout|stderr|attachments?)["']\s*:/i,
  /(?:^|[\n。；]|\s)[ \t#>*-]*(?:思考过程|思维链|内心独白|内部推理|推理过程|助手分析|工具(?:调用|输出|响应|返回|结果)|命令(?:输出|返回)|运行日志|错误堆栈|堆栈跟踪|chain.of.thought|scratchpad|(?:internal )?(?:thinking|reasoning|analysis)|tool[ _-]?(?:calls?|results?|outputs?)|function[ _-]?call|command (?:output|result)|stdout|stderr|stack trace|logs?)\s*\**\s*(?=[:：]|\r?$)/im,
  /(?:Traceback \(most recent call last\)|Exception in thread|\b(?:Chunk ID|Wall time|Original token count|Process exited with code|Final output|Script running with cell ID):?|\bexit code\s*[:：]?\s*-?\d+)/i,
  /^\s*(?:at\s+(?:[\w.$<>]+\s*)?\(?.+?:\d+(?::\d+)?\)?\s*$|File\s+"[^"]+",\s+line\s+\d+|Caused by:\s|[\w.$]*(?:Exception|Error):\s|(?:\[[^\]\n]+\]\s*)?(?:TRACE|DEBUG|INFO|WARN|ERROR|FATAL)\s*(?::|\s+-|\[[^\]\n]+\])|(?:\[[^\]\n]+\]\s*)?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}[^\n]*\b(?:TRACE|DEBUG|INFO|WARN|ERROR|FATAL)\b)/im,
  /^\s*(?:\$\s*(?:git|npm|pnpm|node|python|curl|rg|cat|cd|ls)\b|PS\s+[A-Z]:[\\/].*?>|diff --git |@@ [+-]\d+|(?:attachment|附件|图片附件)\s*[:：]|!\[[^\]\n]*\]\([^\n]*\)|\x60{3,}\s*(?:log|console|terminal|trace|tool(?:_output)?|stdout|stderr)\s*$)/im,
  /\b(?:nodeRepl\.(?:write|emitImage)|tools\.(?:exec_command|write_stdin)|mcp__[\w]+__[\w]+)\s*\(|^\s*(?:assistant(?:\/[\w.-]+)?\s+to=|arguments\s*[:=]\s*\{)/im
]

const NOISE = /^(?:[\s\p{P}]*|(?:好的?|好嘞|收到|明白了?|了解了?|行|嗯+|谢谢(?:你)?|继续|可以|没问题|同意|开始|完成|ok(?:ay)?|thanks|got it|yes|no|sure|continue|done)[\s\p{P}]*)$/iu
const PROCESS = /^(?:[\s>\-*#]+)?(?:我(?:先|来|会先|正在|接下来|现在(?:先|去)|刚才)|接下来我|正在(?:检查|查看|读取|执行|运行|等待)|让我(?:先|想|检查)|需要先看看|(?:first,?\s+)?I(?:['’]ll| will| am going to| need to)\s|Let me\s|Checking\b|Running\b)/i
const DECISION = /决定|确认|改为|更正|采用|优先|保留|上限|下限|设为|调整为|执行|流程|禁止|必须|无需|需要|应当|\b(?:decid(?:e|ed)|choose|must|shall|requirement|limit|agree|accept)\b/i
const SOLUTION = /方案|实现|原因|风险|约束|结果|修复|完成|拆分|批量|分页|保存|验证|接口|调用链|异常|部署|恢复|迁移|\b(?:design|proposal|approach|implement|because|fix(?:ed)?|batch|validation|deploy|migrate)\b/i
const REQUEST = /[?？]|^(?:请|帮我|把|为什么|怎么|如何|是否|能否|要不要)|\b(?:how|why|can you|please)\b/i
const SAVE_INSTRUCTION = /(?:保存|放|存|写|放置|写入)(?:在|到|进)?\s*(?:@\[[^\]\r\n]+\]|(?:[\w.-]+[\\/])+\S+)|(?:保存|放|写入)[^。！？\n]{0,80}(?:目录下|文件夹内)/i

function inspectable(text: string): string {
  return text.normalize('NFKC').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\p{Cf}]/gu, '')
}

/** Detect recognizable private scaffolding in whole records and generated claims. */
export function safeModelText(text: string): boolean {
  const normalized = inspectable(text).replace(/\\[nrt]/g, escape => escape === '\\t' ? '\t' : '\n')
  return !normalized.match(BLOCK) && !UNSAFE.some(pattern => pattern.test(normalized)) && !isScriptMaterial(normalized)
}

/** Discard records touching a block, including spillover into later records. */
export function containsPrivateBlock(text: string, open: string[]): boolean {
  let blocked = open.length > 0
  for (const [, closing, name, selfClosing] of inspectable(text).matchAll(BLOCK)) {
    blocked = true
    const tag = name.toLowerCase()
    if (closing) {
      if (open.at(-1) === tag) open.pop()
    } else if (!selfClosing) {
      open.push(tag)
    }
  }
  return blocked
}

function rankedExcerpt(event: MaterialEvent): { text: string; score: number } | undefined {
  const plain = event.text.trim()
  if (NOISE.test(plain) || PROCESS.test(plain) || !safeModelText(plain)) return

  const score = (text: string) =>
    (DECISION.test(text) ? (event.role === 'user' ? 5 : 3) : 0) +
    (REQUEST.test(text) && event.role === 'user' ? 4 : 0) +
    (SOLUTION.test(text) ? (event.role === 'assistant' ? 4 : 2) : 0)

  if (plain.length <= MAX_EXCERPT_CHARS && !plain.includes('\n')) {
    const rank = score(plain)
    if (!SAVE_INSTRUCTION.test(plain)) {
      return rank || plain.length >= 9 ? { text: plain, score: rank } : undefined
    }
  }
  // Rank whole sentences or lines so long transcripts cannot enter as chunks.
  return plain.split(/(?<=[。！？；!?])|\n+/)
    .map(text => text.trim())
    .filter(text => text.length <= MAX_EXCERPT_CHARS && !NOISE.test(text) && !PROCESS.test(text) && !SAVE_INSTRUCTION.test(text))
    .map(text => ({ text, score: score(text) }))
    .filter(excerpt => excerpt.score > 0)
    .sort((left, right) => right.score - left.score)[0]
}

export function modelExcerpts(all: MaterialEvent[]): MaterialEvent[] {
  const selected: MaterialEvent[] = []
  const groups = new Map<string, MaterialEvent[]>()
  for (const event of all) {
    if (event.role !== 'user' && event.role !== 'assistant' && event.role !== 'document') continue
    const group = groups.get(event.fingerprint)
    if (group) group.push(event)
    else groups.set(event.fingerprint, [event])
  }

  const ranked: Array<{ event: MaterialEvent; score: number; text: string }> = []
  const privateBlocks: string[] = []
  for (const group of groups.values()) {
    const first = group[0]
    const merged = group.map(event => event.text).join(first.role === 'document' ? '' : '\n')
    if (containsPrivateBlock(merged, privateBlocks) || !safeModelText(merged)) continue
    if (first.role === 'document') {
      selected.push(...group)
      continue
    }
    const best = group.flatMap(event => {
      const excerpt = rankedExcerpt(event)
      return excerpt ? [{ ...excerpt, event }] : []
    }).sort((left, right) => right.score - left.score)[0]
    if (best) ranked.push(best)
  }

  const conversationCount = all.filter(event => event.role === 'user' || event.role === 'assistant').length
  if (conversationCount > 1 && ranked.length === conversationCount && ranked.every(item => item.text === item.event.text)) {
    const removable = ranked.find(item => item.event.role === 'assistant' && /[。！？]\s*\S/.test(item.text))
    if (removable) {
      const parts = removable.text.split(/(?<=[。！？])/).map(text => text.trim()).filter(Boolean)
      removable.text = parts.find(text => DECISION.test(text) || SOLUTION.test(text)) ?? parts[0]
    } else {
      ranked.sort((left, right) => right.score - left.score || right.event.sequence - left.event.sequence).pop()
    }
  }

  let length = 0
  const seen = new Set<string>()
  for (const item of ranked.sort((left, right) => right.score - left.score || right.event.sequence - left.event.sequence)) {
    if (seen.size >= MAX_SESSION_EXCERPTS) break
    const key = item.event.role + ':' + item.text
    if (seen.has(key) || length + item.text.length > MAX_SESSION_CHARS) continue
    selected.push({ ...item.event, text: item.text })
    length += item.text.length
    seen.add(key)
  }
  return selected.sort((left, right) => left.sequence - right.sequence)
}
