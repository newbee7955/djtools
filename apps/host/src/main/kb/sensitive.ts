const SENSITIVE_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: '检测到私钥块（PRIVATE KEY）', regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { label: '检测到疑似 OpenAI / DeepSeek API Key', regex: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/ },
  { label: '检测到疑似 GitHub Token', regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { label: '检测到疑似 AWS Access Key', regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: '检测到疑似 Slack / Stripe 密钥', regex: /\b(?:xox[baprs]-[A-Za-z0-9-]{16,}|(?:sk|rk)_live_[A-Za-z0-9]{16,})\b/ },
  { label: '检测到疑似 JWT / Bearer 令牌', regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { label: '检测到疑似明文密码赋值', regex: /(?:^|[\s;,])(?:password|passwd|secret_key|access_secret)\s*[:=]\s*['"]?[^\s'"]{8,}/im }
]

/** Scan text for common credentials and private keys, returning category reasons without echoing secret values. */
export function detectSensitiveContent(text: string): { sensitive: boolean; reasons: string[] } {
  if (!text) return { sensitive: false, reasons: [] }
  const reasons: string[] = []
  for (const rule of SENSITIVE_PATTERNS) {
    if (rule.regex.test(text)) {
      reasons.push(rule.label)
    }
  }
  return { sensitive: reasons.length > 0, reasons }
}
