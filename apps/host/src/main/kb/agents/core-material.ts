import { createHash } from 'node:crypto'
import type { KbAgentEvidence } from '@doujiao/plugin-sdk'
import { sanitizePromptText } from '../prompt-safety.ts'
import { detectSensitiveContent } from '../sensitive.ts'
import type { AgentEvent, AgentSourceRow } from './adapter-types.ts'
import { containsPrivateBlock, safeModelText } from './model-excerpts.ts'
import { removeScriptMaterial, type ScriptFilterState } from './script-filter.ts'

export interface MaterialEvent extends KbAgentEvidence {
  sequence: number
  status?: AgentEvent['status']
  fingerprint: string
}

export interface AgentMaterial {
  hash: string
  documentHash?: string
  documentWarnings?: string[]
  fingerprints: string[]
  evidence: MaterialEvent[]
  restricted: boolean
  redacted: boolean
}

const POLICY_VERSION = 1
const SECRET_MARKER = /\b(?:confidential|top secret|private session|do not (?:share|send|publish|upload)|for internal use only)\b|\b(?:privacy|visibility)\s*[:=]\s*private\b|机密|仅限内部|内部资料|私密会话|禁止外发|不要外发|勿外传|个人隐私/i
const SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi,
  /\b(?:sk[-_](?:proj-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|AKIA[A-Z0-9]{16}|ASIA[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{30,}|xox[baprs]-[A-Za-z0-9-]{12,})\b/g,
  /\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g,
  /\b(?:authorization|proxy-authorization)\s*[:=]\s*(?:Basic|Bearer)?\s*[^;\r\n,]+/gi,
  /\b(?:Bearer|Basic)\s+[a-z0-9._+/=~-]{12,}/gi,
  /\b(?:set-cookie|cookie)\s*[:=]\s*[^\r\n]+/gi,
  /(?:\b[\w-]*(?:password|passwd|passphrase|token|secret|api[-_ ]?key|connection[-_ ]?string)\b|"[\w-]*(?:password|passwd|passphrase|token|secret|api[-_ ]?key|connection[-_ ]?string)"|密码|口令|访问令牌|验证码|授权码|密钥)\s*["']?\s*[:=：]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"'&，。；;,}\]]+)/gi,
  /(?:密码|口令|访问令牌|验证码|授权码|密钥)\s*(?:为|是)\s*[^\s"'&，。；;,}\]]+/gi,
  /\b(?:mongodb(?:\+srv)?|postgres(?:ql)?|mysql|redis|amqps?|smb):\/\/[^\s"'<>，。；]+/gi,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s\/"'<>]+:[^@/\s"'<>]+@[^\s"'<>，。；]+/gi
]
const PRIVATE_PATTERNS = [
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>，。；]+/gi,
  /\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/gi,
  /\b(?:[\w-]+\.)+(?:local|internal|corp|lan|intranet)\b/gi,
  /\b(?:\d{1,3}\.){3}\d{1,3}\b/g,
  /(?:\b[a-f0-9]{1,4})?(?::[a-f0-9]{0,4}){2,7}(?::[a-f0-9]{1,4})?(?=\s|$|[,\]])/gi,
  /(?:[a-z]:[\\/]|\\\\|\/(?:home|Users|private|mnt|var)\/)[^\r\n"'<>，。；,;]+/gi,
  /(?<!\w)(?:\+?\d{1,3}[\s-])?(?:1[3-9]\d{9}|\d{3}[- ]\d{3}[- ]\d{4})(?!\w)/g,
  /\b(?:\d{17}[\dXx]|(?:\d{4}[\s-]?){3,4}\d{4})\b/g,
  /(?:data:[^,\s]+;base64,)?[a-z0-9+/=_-]{48,}/gi
]
const TEST_COUNTS = /(?:\b\d+\s+(?:tests?\s+)?(?:passed|failed|skipped)\b|\b(?:pass(?:ed)?|fail(?:ed)?|skipped)\s*[:：]?\s*\d+\b|(?:通过|失败|跳过|用例(?:总数)?)\s*[:：]?\s*\d+\s*(?:个|条)?|\d+\s*(?:个|条)?\s*(?:用例)?(?:通过|失败|跳过))/i
const OUTCOME = /(?:\bexit(?:ed with)? code|退出码)\s*[:：]?\s*-?\d{1,10}\b|^(?:(?:\b(?:rollback|cancel(?:led|ed))\b|回滚|取消)(?:\s*[:：]?\s*\d{1,10})?)$/i
const FAILED_OUTCOME = /\b(?:[1-9]\d*\s+(?:tests?\s+)?failed|fail(?:ed)?\s*[:：]?\s*[1-9]\d*|rollback)\b|失败\s*[:：]?\s*[1-9]\d*|回滚|^(?:cancelled|canceled|取消)(?:\s*[:：]?\s*[1-9]\d*)?$/im
const MAX_EXCERPT = 1600

export function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export function sessionKey(row: AgentSourceRow, nativeId = row.id): string {
  return digest([row.kind, row.instance, nativeId])
}

export function cleanMaterialText(text: string, max = MAX_EXCERPT, designDocument = false): {
  text: string; restricted: boolean; redacted: boolean
} {
  const original = text.normalize('NFC')
  const marked = SECRET_MARKER.test(original)
  let sensitive = false
  let result = original
  // Design notes may include a standalone JDBC example in Markdown. Omit the
  // whole line before building model evidence. Credential-bearing URIs still
  // trigger the normal private-only rule, as do explicit privacy markers above.
  if (designDocument) {
    result = result.replace(/^[ \t]*`jdbc:mysql:\/\/[^`\s]+`[ \t]*\r?$/gim, line =>
      /@|password|passwd|pwd|token|user=|secret|%40/i.test(line) ? line : '[已脱敏]')
    // A Markdown foreign-key reference can look like Basic auth. Mask only
    // qualified SQL identifiers after a service name in a table cell.
    result = result.replace(/^([ \t]*\|[^\r\n]*?(?:对应|关联|参见|引用|来源)[ \t]+[a-z][a-z0-9_-]*-basic)[ \t]+[a-z_][a-z0-9_]{0,63}(?:\.[a-z_][a-z0-9_]{0,63}){2}(?=[ \t]*\|)/gm, '$1 [已脱敏]')
  }
  for (const pattern of SECRET_PATTERNS) {
    result = result.replace(pattern, () => {
      sensitive = true
      return '[已脱敏]'
    })
  }
  for (const pattern of PRIVATE_PATTERNS) result = result.replace(pattern, '[已脱敏]')
  const detection = detectSensitiveContent(result)
  if (detection.sensitive) {
    sensitive ||= detection.level === 'secret'
    result = '[已脱敏]'
  }
  const sanitized = sanitizePromptText(result.replace(/[\u202a-\u202e\u2066-\u2069]/g, ''), max)
  return { text: sanitized, restricted: marked || sensitive, redacted: result !== original }
}

export function cleanMetadata(text: string | undefined, max = 240): string | undefined {
  if (!text) return undefined
  const value = cleanMaterialText(text, max)
  if (value.restricted) return '[私密会话]'
  const filtered = removeScriptMaterial(text)
  return (filtered.removed ? cleanMaterialText(filtered.text, max).text : value.text) || undefined
}

function toolExcerpt(text: string): string {
  return text.split(/\r?\n/)
    .flatMap((line) => {
      const trimmed = line.trim()
      const outcome = trimmed.match(OUTCOME)?.[0]
      const counts = trimmed.match(new RegExp(TEST_COUNTS.source, 'gi'))
      return [...(outcome ? [outcome] : []), ...(counts ?? [])]
    })
    .slice(0, 12)
    .join('\n')
}

function excerptParts(text: string): string[] {
  if (text.length <= MAX_EXCERPT) return [text]
  const result: string[] = []
  for (const line of text.split(/\n/)) {
    for (let offset = 0; offset < line.length; offset += MAX_EXCERPT) {
      result.push(line.slice(offset, offset + MAX_EXCERPT).trim())
    }
  }
  return result.filter(Boolean)
}

export function prepareMaterial(source: AgentSourceRow, events: AgentEvent[], salt: string): AgentMaterial {
  const metadata = [source.title, source.project ?? ''].map((text) => cleanMaterialText(text))
  let restricted = metadata.some((value) => value.restricted)
  let redacted = metadata.some((value) => value.redacted)
  const evidence: MaterialEvent[] = []
  const fingerprints: string[] = []
  const seen = new Set<string>()
  const privateBlocks: string[] = []
  const scriptState: ScriptFilterState = {}
  const key = sessionKey(source)
  for (const event of events) {
    const text = event.text.normalize('NFC').replace(/\r\n/g, '\n').trim()
    if (!text) continue
    const at = event.at && Number.isFinite(Date.parse(event.at)) ? new Date(event.at).toISOString() : undefined
    const fingerprint = digest([salt, event.id, event.role, at, event.status, text])
    if (seen.has(fingerprint)) continue
    seen.add(fingerprint)
    fingerprints.push(fingerprint)
    const cleaned = cleanMaterialText(text, text.length + 64, event.role === 'document')
    restricted ||= cleaned.restricted
    redacted ||= cleaned.redacted
    const scriptFiltered = event.role === 'tool'
      ? { text, removed: false }
      : removeScriptMaterial(text, event.role === 'document' ? {} : scriptState)
    if (event.role !== 'tool' && (containsPrivateBlock(text, privateBlocks) || !safeModelText(scriptFiltered.text))) {
      redacted = true
      continue
    }
    redacted ||= scriptFiltered.removed
    const excerpt = event.role === 'tool'
      ? toolExcerpt(cleaned.text) || (event.status === 'failed' ? '工具返回失败。' : '')
      : scriptFiltered.removed
        ? cleanMaterialText(scriptFiltered.text, text.length + 64, event.role === 'document').text
        : cleaned.text
    const parts = event.role === 'document' ? excerpt.match(/[\s\S]{1,1500}/gu) ?? [] : excerptParts(excerpt)
    for (const [index, part] of parts.entries()) {
      if (!part || part === '[已脱敏]') continue
      evidence.push({
        id: 'e-' + digest([key, fingerprint, index]), role: event.role, text: part, at,
        sequence: evidence.length, status: event.status, fingerprint
      })
    }
  }
  return { hash: digest([POLICY_VERSION, restricted, fingerprints]), fingerprints, evidence, restricted, redacted }
}

export function isTestObservation(event: MaterialEvent): boolean {
  return event.role === 'tool' && event.status === 'ok' && TEST_COUNTS.test(event.text)
}

export function isFailedObservation(event: MaterialEvent): boolean {
  return event.role === 'tool' && (event.status === 'failed' || FAILED_OUTCOME.test(event.text))
}
