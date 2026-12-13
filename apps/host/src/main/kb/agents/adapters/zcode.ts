import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { AgentEvent, AgentRoot, AgentSourceRow } from '../adapter-types.ts'
import { safeModelText } from '../model-excerpts.ts'
import { absoluteProject, changed, cleanVisible, coveringIndex, digest, event, existingColumn, incomplete, indexOnly, iso, makeRow, MiB, obj, oversized,
  parseObj, project, readDb, safeId, selectColumns, SourceError, status, str, tableColumns, toolEvent, unsupported, yes,
  type Obj } from './common.ts'

const TASK_FIELDS = ['task_id', 'id', 'title', 'name', 'path', 'cwd', 'directory', 'workspace_path', 'created_at',
  'time_created', 'updated_at', 'time_updated', 'deleted', 'is_deleted', 'deleted_at', 'time_deleted', 'archived',
  'is_archived', 'archived_at', 'time_archived', 'parent_id', 'status']
const SESSION_FIELDS = ['id', 'parent_id', 'title', 'directory', 'project_id', 'time_created', 'time_updated', 'version',
  'task_type', 'time_archived', 'time_deleted', 'deleted', 'deleted_at', 'archived']

function listRows(db: DatabaseSync, table: 'session' | 'tasks', fields: string[], id?: string): Obj[] {
  const columns = tableColumns(db, table)
  const key = existingColumn(columns, 'id', 'task_id')
  if (!key) throw new SourceError(unsupported)
  const filter = id === undefined ? '' : ' WHERE "' + key + '" = ?'
  return db.prepare('SELECT ' + selectColumns(columns, fields) + ' FROM ' + table + filter + ' LIMIT 50000')
    .all(...(id === undefined ? [] : [id]))
}

function markers(db: DatabaseSync, id?: string): Map<string, Obj[]> {
  const out = new Map<string, Obj[]>()
  for (const table of ['message', 'part']) {
    const columns = tableColumns(db, table)
    if (!columns.has('session_id') || !columns.has('data')) throw new SourceError(unsupported)
    // Reading an unindexed part timestamp would touch every large body page.
    const index = coveringIndex(db, table, 'session_id', ['time_updated', 'sequence', 'time_created'])
    if (!index) continue
    const extra = index.fields.map(name => ', MAX("' + name + '") AS "' + name + '"').join('')
    const where = id === undefined ? '' : ' WHERE session_id = ?'
    const rows = db.prepare('SELECT session_id, COUNT(*) AS count' + extra + ' FROM ' + table + ' INDEXED BY "' + index.name + '"'
      + where + ' GROUP BY session_id LIMIT 50000')
      .iterate(...(id === undefined ? [] : [id]))
    for (const row of rows) {
      const key = safeId(row.session_id)
      if (!key) continue
      const current = out.get(key) ?? []
      current.push({ table, ...row })
      out.set(key, current)
    }
  }
  return out
}

function fingerprint(session: Obj, records: Obj[] | undefined): string {
  return digest([session.time_updated, session.version, session.task_type, session.deleted_at, session.time_deleted, records])
}

function removed(meta: Obj): boolean {
  return yes(meta.deleted) || yes(meta.is_deleted) || !!(meta.deleted_at || meta.time_deleted)
    || ['deleted', 'removed'].includes(str(meta.status)?.toLowerCase() ?? '')
}

export async function scanZcode(root: AgentRoot): Promise<AgentSourceRow[]> {
  const index = join(root.path, 'v2', 'tasks-index.sqlite')
  const database = join(root.path, 'cli', 'db', 'db.sqlite')
  const [desktop, cli] = await Promise.allSettled([
    readDb(root.path, index, db => listRows(db, 'tasks', TASK_FIELDS)),
    readDb(root.path, database, db => ({ sessions: listRows(db, 'session', SESSION_FIELDS), marks: markers(db) })),
  ])
  const desktopRows = desktop.status === 'fulfilled' ? desktop.value : undefined
  const cliData = cli.status === 'fulfilled' ? cli.value : undefined
  if (!desktopRows && !cliData && (desktop.status === 'rejected' || cli.status === 'rejected')) throw new SourceError(unsupported)
  const metadata = new Map((desktopRows ?? []).flatMap(row => {
    const id = safeId(row.task_id ?? row.id)
    return id ? [[id, row] as const] : []
  }))
  const sessions = new Map((cliData?.sessions ?? []).flatMap(row => {
    const id = safeId(row.id)
    return id ? [[id, row] as const] : []
  }))
  const rows: AgentSourceRow[] = []
  for (const id of new Set([...metadata.keys(), ...sessions.keys()])) {
    const task = metadata.get(id) ?? {}
    const session = sessions.get(id) ?? {}
    if (removed(task) || removed(session)) continue
    const dbMark = sessions.has(id) ? fingerprint(session, cliData?.marks.get(id)) : undefined
    const updatedAt = iso(session.time_updated, 'ms') ?? iso(task.time_updated, 'ms') ?? iso(task.updated_at)
    const workdir = str(session.directory, task.path, task.directory, task.cwd, task.workspace_path)
    rows.push(makeRow(root, id, {
      title: cleanVisible(str(task.title, task.name, session.title)).slice(0, 240) || id,
      project: project(workdir),
      startedAt: iso(session.time_created, 'ms') ?? iso(task.time_created, 'ms') ?? iso(task.created_at),
      updatedAt,
      parentId: safeId(session.parent_id ?? task.parent_id),
      archived: yes(task.archived) || yes(task.is_archived) || yes(session.archived)
        || !!(task.archived_at || task.time_archived || session.time_archived) || task.status === 'archived',
      hint: digest([updatedAt, dbMark]),
      unavailable: dbMark ? undefined : indexOnly,
      locator: { ...absoluteProject(workdir), ...(dbMark ? { database, dbMark, taskType: str(session.task_type) ?? '' } : {}) },
    }))
  }
  return rows
}

function records(db: DatabaseSync, table: 'message' | 'part', id: string): Iterable<Obj> {
  const cols = tableColumns(db, table)
  const sql = ' FROM ' + table + ' WHERE session_id = ?'
  const summary = db.prepare('SELECT COUNT(*) AS count, SUM(LENGTH(data)) AS size, MAX(LENGTH(data)) AS largest' + sql).get(id)
  if (Number(summary?.count) > 100_000 || Number(summary?.size) > 160 * MiB || Number(summary?.largest) > 12 * MiB) {
    throw new SourceError(oversized)
  }
  const selected = ['id', 'message_id', 'data', 'time_created', 'sequence']
  const order = selectColumns(cols, ['sequence', 'time_created', 'id'])
  return db.prepare('SELECT ' + selectColumns(cols, selected) + sql + (order ? ' ORDER BY ' + order : '')).iterate(id)
}

function publicRecord(data: Obj): boolean {
  const semantics = obj(data.semantics)
  const visibility = str(semantics.transcriptVisibility, semantics.transcript_visibility)?.toLowerCase()
  const origin = str(semantics.origin)?.toLowerCase()
  const kind = str(semantics.kind)?.toLowerCase()
  const visibleAnswer = data.role === 'assistant' && kind === 'assistant_response' && visibility === 'visible'
  return !yes(data.hidden) && !yes(data.synthetic) && visibility !== 'hidden' && visibility !== 'private'
    && (origin !== 'agent_runtime' || visibleAnswer) && !['system', 'developer'].includes(origin ?? '')
    && !['todo_reminder', 'background_notification', 'compact_summary', 'context_summary'].includes(kind ?? '')
}

function zcodeBody(db: DatabaseSync, row: AgentSourceRow): AgentEvent[] {
  const session = listRows(db, 'session', SESSION_FIELDS, row.id)[0]
  if (!session || removed(session) || fingerprint(session, markers(db, row.id).get(row.id)) !== row.locator.dbMark) {
    throw new SourceError(changed)
  }
  const parts = new Map<string, Array<{ value: Obj; id: string; at?: string }>>()
  for (const raw of records(db, 'part', row.id)) {
    const key = str(raw.message_id)
    if (!key) continue
    const value = parseObj(raw.data)
    if (!['text', 'tool', 'step-finish'].includes(str(value.type) ?? '') || !publicRecord(value)) continue
    const list = parts.get(key) ?? []
    list.push({ value, id: str(raw.id, value.id) ?? String(list.length), at: iso(raw.time_created, 'ms') })
    parts.set(key, list)
  }
  const events: AgentEvent[] = []
  let awaitingReply = false
  let pendingTool = false
  let sawMessage = false
  for (const raw of records(db, 'message', row.id)) {
    const message = parseObj(raw.data)
    const messageId = str(raw.id, message.id)
    const role = message.role
    sawMessage = true
    if (!messageId || !publicRecord(message) || (role !== 'user' && role !== 'assistant')) continue
    const workflow = ['subagent_child', 'workflow_child'].includes(row.locator.taskType)
    if (role === 'user' && !workflow) awaitingReply = true
    const messageTime = iso(raw.time_created, 'ms') ?? iso(obj(message.time).created, 'ms')
    const segments = parts.get(messageId) ?? []
    const finish = obj(message.time).completed || message.finish || message.error
      || segments.some(part => part.value.type === 'step-finish')
    if (role === 'assistant' && !finish) {
      // An abandoned step-start with no public parts may precede a completed retry.
      if (segments.length) throw new SourceError(incomplete)
      awaitingReply = true
      continue
    }
    const calledTools = segments.some(part => part.value.type === 'tool')
    const phase = str(message.phase)?.toLowerCase()
    const visibleSegments = segments.filter(part => part.value.type === 'text')
    const safeText = visibleSegments.length < 2 || safeModelText(
      visibleSegments.map(part => str(part.value.text) ?? '').join('\n')
    )
    for (const { value, id, at } of segments) {
      const time = at ?? messageTime
      if (value.type === 'text') {
        if (!safeText) continue
        if (role === 'user' && workflow) continue
        if (role === 'assistant' && (calledTools || message.finish === 'tool-calls' || message.error
          || (phase && !['final', 'final_answer'].includes(phase)))) continue
        const normalized = event(id, role, cleanVisible(value.text), time)
        if (normalized) events.push(normalized)
      } else if (value.type === 'tool') {
        const state = obj(value.state)
        const outcome = status(state.status)
        pendingTool ||= ['pending', 'running', 'in_progress'].includes(str(state.status) ?? '')
        if (outcome === 'unknown') continue
        const result = toolEvent(id, state.output ?? state.error, outcome, state.exitCode ?? state.exit_code ?? obj(state.metadata).exit,
          iso(obj(state.time).end, 'ms') ?? time)
        if (result) events.push(result)
      }
    }
    if (role === 'assistant' && !calledTools && message.finish !== 'tool-calls' && !message.error
      && (!phase || ['final', 'final_answer'].includes(phase))) {
      awaitingReply = false
    }
  }
  if (!sawMessage) throw new SourceError(indexOnly)
  if (awaitingReply || pendingTool) throw new SourceError(incomplete)
  return events
}

export async function readZcode(row: AgentSourceRow): Promise<AgentEvent[]> {
  if (!row.locator.database) throw new SourceError(indexOnly)
  const selected = await readDb(row.locator.root, row.locator.database, db => zcodeBody(db, row))
  if (!selected) throw new SourceError(changed)
  return selected
}
