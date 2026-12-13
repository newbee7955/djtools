const SECRET_REPLACEMENTS: RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi,
  /\b(?:sk[-_](?:proj-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|AKIA[A-Z0-9]{16}|ASIA[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{30,}|xox[baprs]-[A-Za-z0-9-]{12,})\b/g,
  /\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g,
  /\b(?:authorization|proxy-authorization)\s*[:=]\s*(?:Basic|Bearer)?\s*[^;\r\n,]+/gi,
  /\b(?:Bearer|Basic)\s+[a-z0-9._+/=~-]{12,}/gi,
  /\b(?:set-cookie|cookie)\s*[:=]\s*[^\r\n]+/gi,
  /(?:\b[\w-]*(?:password|passwd|passphrase|token|secret|api[-_ ]?key|connection[-_ ]?string)\b|"[\w-]*(?:password|passwd|passphrase|token|secret|api[-_ ]?key|connection[-_ ]?string)"|密码|口令|访问令牌|验证码|授权码|密钥)\s*["']?\s*[:=：]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"'&，。；;,}\]]+)/gi,
  /(?:密码|口令|访问令牌|验证码|授权码|密钥)\s*(?:为|是)\s*[^\s"'&，。；;,}\]]+/gi,
  /\b(?:mongodb(?:\+srv)?|postgres(?:ql)?|mysql|redis|amqps?|smb):\/\/[^\s"'<>，。；]+/gi,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/"'<>]+:[^@/\s"'<>]+@[^\s"'<>，。；]+/gi
]

/**
 * 面向智能助手输出的脱敏器：
 * 遮蔽私钥、API Key、Bearer/Basic Token、Cookie、密码字段与带凭据 URI，
 * 同时保留正常本机路径与 IP 以便 Windows 排障信息可用。
 */
export function redactSensitiveText(text: string): string {
  if (!text) return text
  let out = text
  for (const re of SECRET_REPLACEMENTS) {
    out = out.replace(re, '[已脱敏]')
  }
  return out
}
