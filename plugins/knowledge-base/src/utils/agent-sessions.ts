import type {
  KbAgentClaim,
  KbAgentKind,
  KbAgentPublish,
  KbAgentRef,
  KbAgentReview,
  KbAgentState,
  KbAgentTask
} from '@doujiao/plugin-sdk'

export const AGENT_KIND_LABELS: Record<KbAgentKind, string> = {
  codex: 'Codex',
  zcode: 'ZCode',
  antigravity: 'Antigravity',
  'claude-code': 'Claude Code',
  chatgpt: 'ChatGPT'
}

export const AGENT_BATCH_LIMIT = 200

export type AgentStatusFilter = KbAgentState | 'pending' | 'done-unpublished' | 'all'

export interface AgentTaskFilters {
  state?: AgentStatusFilter
  kind?: KbAgentKind | ''
  project?: string
  projectKey?: string
  query?: string
  archived?: 'archived' | 'active' | ''
  dateFrom?: string
  dateTo?: string
  includeChildren?: boolean
}

export interface AgentReviewDraft {
  review: KbAgentReview
  approved: ReadonlySet<string>
}

export function isAgentPending(task: KbAgentTask): boolean {
  return task.state === 'new' || task.state === 'updated' || task.state === 'failed'
}

export function agentTaskOutcome(task: KbAgentTask): NonNullable<KbAgentTask['outcome']> | undefined {
  if (task.state !== 'done') return undefined
  if (task.publishedCount || task.autoPublishedCount) return 'published'
  return task.outcome ?? (task.summaryOnly ? 'summary' : 'empty')
}

export function isAgentReprocessable(task: KbAgentTask): boolean {
  const outcome = agentTaskOutcome(task)
  return outcome !== undefined && outcome !== 'published'
}

export interface AgentProject {
  key: string
  name: string
  path?: string
  count: number
}

function projectsOf(task: KbAgentTask): Omit<AgentProject, 'count'>[] {
  const paths = task.projectPaths?.length ? task.projectPaths : task.projectPath ? [task.projectPath] : []
  if (!paths.length) return [task.project
    ? { key: 'name:' + task.project.toLowerCase(), name: task.project }
    : { key: 'unknown', name: '未归属项目' }]
  return paths.map((path) => {
    const clean = path.replace(/\\/g, '/').replace(/\/+$/, '')
    const key = /^[a-z]:|^\/\//i.test(clean) ? clean.toLowerCase() : clean
    return { key: 'path:' + key, name: clean.split('/').pop() || path, path }
  })
}

export function agentProjects(tasks: readonly KbAgentTask[], filters: AgentTaskFilters): AgentProject[] {
  const groups = new Map<string, AgentProject>()
  for (const task of filterAgentTasks(tasks, { ...filters, projectKey: undefined })) {
    const seen = new Set<string>()
    for (const project of projectsOf(task)) {
      if (seen.has(project.key)) continue
      seen.add(project.key)
      const previous = groups.get(project.key)
      if (previous) previous.count++
      else groups.set(project.key, { ...project, count: 1 })
    }
  }
  return [...groups.values()].sort((a, b) => Number(a.key === 'unknown') - Number(b.key === 'unknown')
    || b.count - a.count || a.name.localeCompare(b.name, 'zh-CN') || a.key.localeCompare(b.key))
}

export function agentBatches<T>(items: T[]): T[][] {
  const batches: T[][] = []
  for (let i = 0; i < items.length; i += AGENT_BATCH_LIMIT) batches.push(items.slice(i, i + AGENT_BATCH_LIMIT))
  return batches
}

export function filterAgentTasks(tasks: readonly KbAgentTask[], filters: AgentTaskFilters = {}): KbAgentTask[] {
  const state = filters.state ?? 'pending'
  const project = filters.project?.trim().toLowerCase()
  const query = filters.query?.trim().toLowerCase()
  const from = filters.dateFrom ? Date.parse(`${filters.dateFrom}T00:00:00`) : undefined
  const to = filters.dateTo ? Date.parse(`${filters.dateTo}T23:59:59.999`) : undefined

  return tasks.filter((task) => {
    if (state === 'pending' && !isAgentPending(task)) return false
    if (state === 'done-unpublished' && !isAgentReprocessable(task)) return false
    if (state !== 'all' && state !== 'pending' && state !== 'done-unpublished' && state !== task.state) return false
    if (filters.kind && task.kind !== filters.kind) return false
    if (filters.includeChildren === false && task.parentId) return false
    if (project && !task.project?.toLowerCase().includes(project)) return false
    if (filters.projectKey && !projectsOf(task).some(p => p.key === filters.projectKey)) return false
    if (query && ![task.title, task.project, task.projectPath, task.conversationId, ...(task.projectPaths ?? [])]
      .join(' ').toLowerCase().includes(query)) return false
    if (filters.archived && Boolean(task.archived) !== (filters.archived === 'archived')) return false
    if (from !== undefined || to !== undefined) {
      const timestamp = Date.parse(task.updatedAt ?? task.startedAt ?? '')
      if (!Number.isFinite(timestamp)) return false
      if ((from !== undefined && timestamp < from) || (to !== undefined && timestamp > to)) return false
    }
    return true
  })
}

export function agentRef({ key, revision }: KbAgentRef): KbAgentRef {
  return { key, revision }
}

export function toggleAgentPage(
  selected: ReadonlyMap<string, KbAgentRef>,
  tasks: readonly KbAgentTask[],
  checked: boolean
): Map<string, KbAgentRef> {
  const next = new Map(selected)
  for (const task of tasks) {
    if (!isAgentPending(task) && !isAgentReprocessable(task)) continue
    if (checked) next.set(task.key, agentRef(task))
    else next.delete(task.key)
  }
  return next
}

export function reconcileAgentSelection(
  selected: ReadonlyMap<string, KbAgentRef>,
  tasks: readonly KbAgentTask[]
): Map<string, KbAgentRef> {
  return new Map(tasks.flatMap((task) => {
    const previous = selected.get(task.key)
    return previous?.revision === task.revision && (isAgentPending(task) || isAgentReprocessable(task))
      ? [[task.key, previous] as const] : []
  }))
}

export function canPublishAgentClaim(claim: KbAgentClaim): boolean {
  return !claim.autoPublished && claim.kind !== 'unverified' && !claim.blockedReason && claim.evidence.length > 0
}

export function getAgentPublishItems(
  tasks: readonly KbAgentTask[],
  drafts: ReadonlyMap<string, AgentReviewDraft>
): KbAgentPublish[] {
  return tasks.flatMap((task) => {
    const draft = drafts.get(task.key)
    if (task.state !== 'review' || draft?.review.revision !== task.revision) return []
    const claimIds = draft.review.claims
      .filter((claim) => draft.approved.has(claim.id) && canPublishAgentClaim(claim))
      .map((claim) => claim.id)
    return claimIds.length ? [{ ...agentRef(task), claimIds }] : []
  })
}
