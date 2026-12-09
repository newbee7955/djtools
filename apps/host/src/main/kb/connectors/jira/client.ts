import type { KbConnectorHttpClient } from '../connector-http.ts'

export interface JiraProjectData {
  key: string
  name: string
}

export interface JiraAttachmentData {
  id: string
  filename: string
  url?: string
}

export interface JiraIssueData {
  externalId: string
  issueKey: string
  projectKey?: string
  summary: string
  issueType?: string
  status?: string
  priority?: string
  assignee?: string
  reporter?: string
  labels: string[]
  createdAt?: string
  updatedAt?: string
  description?: unknown
  attachments: JiraAttachmentData[]
  url: string
}

export interface JiraCommentData {
  id: string
  author?: string
  createdAt?: string
  body?: unknown
}

export interface JiraSearchPage {
  issues: JiraIssueData[]
  total: number
}

export interface JiraCommentPage {
  comments: JiraCommentData[]
  total: number
  startAt: number
  maxResults: number
}

const ISSUE_FIELDS = [
  'summary',
  'description',
  'created',
  'updated',
  'project',
  'issuetype',
  'status',
  'priority',
  'assignee',
  'reporter',
  'labels',
  'attachment'
].join(',')

type JsonRecord = Record<string, any>

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonRecord) : {}
}

function personName(value: unknown): string | undefined {
  const person = asRecord(value)
  const name = [person.displayName, person.name, person.emailAddress].find(
    (v) => typeof v === 'string' && v.trim()
  ) as string | undefined
  return name?.trim() || undefined
}

export class KbJiraClient {
  private readonly http: KbConnectorHttpClient
  private readonly baseUrl: string

  constructor(http: KbConnectorHttpClient, baseUrl: string) {
    this.http = http
    this.baseUrl = baseUrl
  }

  private issueUrl(issueKey: string): string {
    return `${this.baseUrl.replace(/\/+$/, '')}/browse/${encodeURIComponent(issueKey)}`
  }

  private mapIssue(raw: JsonRecord): JiraIssueData {
    const fields = asRecord(raw.fields)
    const issueKey = String(raw.key ?? '').trim()
    const attachments = Array.isArray(fields.attachment)
      ? fields.attachment.map((item: unknown) => {
          const att = asRecord(item)
          return {
            id: String(att.id ?? ''),
            filename: String(att.filename ?? '').trim(),
            url: typeof att.content === 'string' && att.content.trim() ? att.content.trim() : undefined
          }
        })
      : []
    return {
      externalId: String(raw.id ?? ''),
      issueKey,
      projectKey: asRecord(fields.project).key ? String(asRecord(fields.project).key) : undefined,
      summary: String(fields.summary ?? '').trim(),
      issueType: asRecord(fields.issuetype).name ? String(asRecord(fields.issuetype).name) : undefined,
      status: asRecord(fields.status).name ? String(asRecord(fields.status).name) : undefined,
      priority: asRecord(fields.priority).name ? String(asRecord(fields.priority).name) : undefined,
      assignee: personName(fields.assignee),
      reporter: personName(fields.reporter),
      labels: Array.isArray(fields.labels) ? fields.labels.map((l: unknown) => String(l).trim()).filter(Boolean) : [],
      createdAt: typeof fields.created === 'string' ? fields.created : undefined,
      updatedAt: typeof fields.updated === 'string' ? fields.updated : undefined,
      description: fields.description ?? undefined,
      attachments,
      url: this.issueUrl(issueKey || String(raw.id ?? ''))
    }
  }

  public async testConnection(): Promise<{ user?: string }> {
    const data = await this.http.getJson<JsonRecord>('/rest/api/2/myself')
    const user = [data.displayName, data.name, data.emailAddress].find(
      (v) => typeof v === 'string' && v.trim()
    ) as string | undefined
    return { user: user?.trim() }
  }

  public async listProjects(): Promise<JiraProjectData[]> {
    const data = await this.http.getJson<unknown>('/rest/api/2/project')
    if (!Array.isArray(data)) return []
    return data
      .map((item) => asRecord(item))
      .map((raw) => ({
        key: String(raw.key ?? '').trim(),
        name: String(raw.name ?? raw.key ?? '').trim()
      }))
      .filter((p) => p.key)
  }

  public async search(
    jql: string,
    options: { startAt?: number; maxResults?: number } = {}
  ): Promise<JiraSearchPage> {
    const startAt = options.startAt ?? 0
    const maxResults = options.maxResults ?? 50
    const path = `/rest/api/2/search?jql=${encodeURIComponent(jql)}&fields=${encodeURIComponent(ISSUE_FIELDS)}&startAt=${startAt}&maxResults=${maxResults}`
    const data = asRecord(await this.http.getJson<unknown>(path))
    const issues = Array.isArray(data.issues) ? data.issues.map((i: unknown) => this.mapIssue(asRecord(i))) : []
    return { issues, total: typeof data.total === 'number' ? data.total : issues.length }
  }

  public async getIssue(idOrKey: string): Promise<JiraIssueData> {
    const path = `/rest/api/2/issue/${encodeURIComponent(idOrKey)}?fields=${encodeURIComponent(ISSUE_FIELDS)}`
    const raw = asRecord(await this.http.getJson<unknown>(path))
    return this.mapIssue(raw)
  }

  public async listComments(
    idOrKey: string,
    options: { startAt?: number; maxResults?: number } = {}
  ): Promise<JiraCommentPage> {
    const startAt = options.startAt ?? 0
    const maxResults = options.maxResults ?? 50
    const path = `/rest/api/2/issue/${encodeURIComponent(idOrKey)}/comment?startAt=${startAt}&maxResults=${maxResults}`
    const data = asRecord(await this.http.getJson<unknown>(path))
    const comments = Array.isArray(data.comments)
      ? data.comments.map((item: unknown) => {
          const c = asRecord(item)
          return {
            id: String(c.id ?? ''),
            author: personName(c.author),
            createdAt: typeof c.created === 'string' ? c.created : undefined,
            body: c.body
          }
        })
      : []
    return {
      comments,
      total: typeof data.total === 'number' ? data.total : comments.length,
      startAt: typeof data.startAt === 'number' ? data.startAt : startAt,
      maxResults: typeof data.maxResults === 'number' ? data.maxResults : maxResults
    }
  }
}
