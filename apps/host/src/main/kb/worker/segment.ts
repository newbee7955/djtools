const zhSegmenter = new Intl.Segmenter('zh', { granularity: 'word' })

/** Tokenize Chinese and English text into normalized lowercase word tokens using Intl.Segmenter. */
export function segmentZhTokens(text: string): string[] {
  if (!text) return []
  const tokens: string[] = []
  for (const seg of zhSegmenter.segment(text)) {
    if (!seg.isWordLike) continue
    const token = seg.segment.trim().toLowerCase()
    if (token) tokens.push(token)
  }
  return tokens
}

/** Segment text into space-joined normalized tokens for FTS5 indexing. */
export function segmentZh(text: string): string {
  return segmentZhTokens(text).join(' ')
}

/** Build an FTS5-safe query string by quoting segmented unique tokens (up to 24). */
export function buildFtsQuery(query: string, mode: 'or' | 'and' = 'or'): string {
  const tokens = segmentZhTokens(query)
  if (tokens.length === 0) return ''
  const unique = [...new Set(tokens)].slice(0, 24)
  const op = mode === 'and' ? ' AND ' : ' OR '
  return unique.map((t) => `"${t.replace(/"/g, '""')}"`).join(op)
}
