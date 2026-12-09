export type ConfluenceRef =
  | { kind: 'pageId'; pageId: string }
  | { kind: 'title'; spaceKey: string; title: string }

export type JiraRef =
  | { kind: 'issueKey'; issueKey: string }
  | { kind: 'issueId'; issueId: string }
  | { kind: 'jql'; jql: string }

function tryParseUrl(text: string): URL | null {
  try {
    return new URL(text)
  } catch {
    return null
  }
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment.replace(/\+/g, ' '))
  } catch {
    return segment
  }
}

/** Parse a Confluence page URL, display URL, pages URL, or bare page id. */
export function parseConfluenceRef(input: string): ConfluenceRef | null {
  const text = String(input ?? '').trim()
  if (!text) return null
  if (/^\d+$/.test(text)) return { kind: 'pageId', pageId: text }

  const url = tryParseUrl(text)
  if (!url) return null

  const pageIdParam = url.searchParams.get('pageId')
  if (pageIdParam && /^\d+$/.test(pageIdParam)) return { kind: 'pageId', pageId: pageIdParam }

  const segments = url.pathname.split('/').filter(Boolean).map((s) => {
    try {
      return decodeURIComponent(s)
    } catch {
      return s
    }
  })

  // /spaces/<KEY>/pages/<id>(/<slug>)?
  const spacesIdx = segments.findIndex((s) => s.toLowerCase() === 'spaces')
  if (spacesIdx >= 0) {
    const pagesIdx = segments.findIndex((s, i) => i > spacesIdx && s.toLowerCase() === 'pages')
    if (pagesIdx >= 0) {
      const id = segments[pagesIdx + 1] ?? ''
      if (/^\d+$/.test(id)) return { kind: 'pageId', pageId: id }
    }
  }

  // /pages/<id>/... or trailing numeric segment
  const pagesIdx = segments.findIndex((s) => s.toLowerCase() === 'pages')
  if (pagesIdx >= 0) {
    const id = segments[pagesIdx + 1] ?? ''
    if (/^\d+$/.test(id)) return { kind: 'pageId', pageId: id }
  }

  // /display/<Space>/<Title>
  const displayIdx = segments.findIndex((s) => s.toLowerCase() === 'display')
  if (displayIdx >= 0) {
    const spaceKey = segments[displayIdx + 1] ?? ''
    const titleRaw = segments.slice(displayIdx + 2).join('/')
    if (spaceKey && titleRaw) {
      return { kind: 'title', spaceKey, title: decodeSegment(titleRaw) }
    }
    return null
  }

  const last = segments[segments.length - 1] ?? ''
  if (/^\d+$/.test(last)) return { kind: 'pageId', pageId: last }
  return null
}

/** Parse a Jira issue key/id, browse URL, or issue-search URL carrying jql=. */
export function parseJiraRef(input: string): JiraRef | null {
  const text = String(input ?? '').trim()
  if (!text) return null
  const keyMatch = text.match(/^([A-Za-z][A-Za-z0-9]*-\d+)$/)
  if (keyMatch) return { kind: 'issueKey', issueKey: keyMatch[1].toUpperCase() }
  if (/^\d+$/.test(text)) return { kind: 'issueId', issueId: text }

  const url = tryParseUrl(text)
  if (!url) return null

  const jql = url.searchParams.get('jql')
  if (jql) return { kind: 'jql', jql }

  const keyFromPath = url.pathname.match(/\/browse\/([A-Za-z][A-Za-z0-9]*-\d+)/i)
  if (keyFromPath) return { kind: 'issueKey', issueKey: keyFromPath[1].toUpperCase() }
  return null
}
