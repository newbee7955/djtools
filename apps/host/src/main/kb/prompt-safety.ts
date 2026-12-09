const PROMPT_DELIMITER_PATTERNS: ReadonlyArray<RegExp> = [
  /<<<\s*(?:END_)?UNTRUSTED_MATERIAL\s*>>>/gi,
  /<<<\s*(?:END_)?UNTRUSTED_KB_MATERIALS\s*>>>/gi,
  /<<<\s*(?:END_)?RECENT_HISTORY\s*>>>/gi,
  /<<<\s*(?:END_)?FOLLOW_UP_QUESTION\s*>>>/gi
]

/**
 * Neutralize prompt-delimiter lookalikes in untrusted content so a document
 * cannot close the data wrapper and impersonate top-level instructions.
 */
export function neutralizePromptDelimiters(text: string): string {
  let safe = String(text ?? '')
  for (const pattern of PROMPT_DELIMITER_PATTERNS) {
    safe = safe.replace(pattern, '[DELIMITER]')
  }
  return safe
}

/** Neutralize delimiters and strip control characters that could forge prompt lines. */
export function sanitizePromptText(text: string, maxChars: number): string {
  return neutralizePromptDelimiters(text)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, Math.max(0, maxChars))
}
