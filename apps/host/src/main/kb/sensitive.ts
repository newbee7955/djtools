const SECRET_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: '检测到私钥块（PRIVATE KEY）', regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { label: '检测到疑似 OpenAI / DeepSeek API Key', regex: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/ },
  { label: '检测到疑似 GitHub Token', regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { label: '检测到疑似 AWS Access Key', regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: '检测到疑似 Slack / Stripe 密钥', regex: /\b(?:xox[baprs]-[A-Za-z0-9-]{16,}|(?:sk|rk)_live_[A-Za-z0-9]{16,})\b/ },
  { label: '检测到疑似 JWT / Bearer 令牌', regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { label: '检测到疑似明文密码赋值', regex: /(?:^|[\s;,])(?:password|passwd|secret_key|access_secret)\s*[:=]\s*['"]?[^\s'"]{8,}/im }
]

const PII_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: '疑似包含身份证号', regex: /\b\d{17}[\dXx]\b/ },
  { label: '疑似包含手机号', regex: /\b1[3-9]\d{9}\b/ },
  { label: '疑似包含银行卡号', regex: /\b\d{4}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/ },
]

export type SensitiveLevel = 'none' | 'pii' | 'secret';

/** Scan text for secrets (must be private) and PII (needs review), without echoing values. */
export function detectSensitiveContent(text: string): { sensitive: boolean; reasons: string[]; level: SensitiveLevel } {
  if (!text) return { sensitive: false, reasons: [], level: 'none' }
  const reasons: string[] = []
  for (const rule of SECRET_PATTERNS) {
    if (rule.regex.test(text)) {
      reasons.push(rule.label)
    }
  }
  if (reasons.length > 0) return { sensitive: true, reasons, level: 'secret' }
  for (const rule of PII_PATTERNS) {
    if (rule.regex.test(text)) {
      reasons.push(rule.label)
    }
  }
  return { sensitive: reasons.length > 0, reasons, level: reasons.length > 0 ? 'pii' : 'none' }
}
