import { basename, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { AgentEvent, AgentRoot, AgentSourceRow } from '../adapter-types.ts'
import { absoluteProject, assertMark, changed, cleanVisible, coveringIndex, digest, event, existingColumn, fileMark, incomplete, indexOnly, iso,
  jsonLines, makeRow, obj, parseObj, project, readDb, safeId, selectColumns, SourceError, status, str, tableColumns,
  toolEvent, unsupported, visibleText, walk, yes, num, safeStat, type Obj } from './common.ts'

const STATE_METADATA = ['id', 'title', 'cwd', 'created_at', 'updated_at', 'created_at_ms', 'updated_at_ms', 'archived',
  'source', 'parent_id', 'parent_thread_id', 'rollout_path', 'deleted', 'deleted_at', 'archived_at', 'attached_thread_parent_id']

type HistoryMark = { fingerprint: string; hasTurns: boolean; offset?: number }

async function recentDb(root: string, name: string): Promise<string | undefined> {
  const paths: string[] = []
  const re = new RegExp('^' + name + '_(\\d+)\\.sqlite$')
  for await (const path of walk(root, root, 0, filename => re.test(filename))) paths.push(path)
  return paths.sort((a, b) => Number(re.exec(basename(b))?.[1]) - Number(re.exec(basename(a))?.[1]))[0]
}

function indexRows(db: DatabaseSync): Obj[] {
  const cols = tableColumns(db, 'threads')
  if (!cols.has('id')) throw new SourceError(unsupported)
  const rows: Obj[] = db.prepare('SELECT ' + selectColumns(cols, STATE_METADATA) + ' FROM threads LIMIT 50000').all()
  for (const table of ['thread_spawn_edges', 'thread_spawn']) {
    const spawn = tableColumns(db, table)
    if (spawn.has('child_thread_id') && spawn.has('parent_thread_id')) {
      const parents = new Map(db.prepare('SELECT child_thread_id, parent_thread_id FROM ' + table + ' LIMIT 100000')
        .all().map(row => [str(row.child_thread_id), str(row.parent_thread_id)]))
      for (const row of rows) row.parent_thread_id ??= parents.get(str(row.id))
    }
  }
  return rows
}

function markerRows(db: DatabaseSync, id?: string): Map<string, HistoryMark> {
  const items = tableColumns(db, 'thread_items')
  if (!items.has('thread_id') || !items.has('item_json')) throw new SourceError(unsupported)
  const where = id === undefined ? '' : ' WHERE thread_id = ?'
  const params = id === undefined ? [] : [id]
  const turns = tableColumns(db, 'thread_turns')
  const markers = new Map<string, Obj>()
  if (turns.has('thread_id')) {
    const fields = ['started_at', 'completed_at', 'rollout_ordinal', 'updated_at_ordinal']
    const aggregates = fields.filter(field => turns.has(field)).map(field => ', MAX("' + field + '") AS "' + field + '"')
    if (turns.has('status')) aggregates.push(", SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed")
    const sql = 'SELECT thread_id, COUNT(*) AS count' + aggregates.join('') + ' FROM thread_turns' + where
      + ' GROUP BY thread_id LIMIT 50000'
    for (const row of db.prepare(sql).iterate(...params)) {
      const key = safeId(row.thread_id)
      if (key) markers.set(key, row)
    }
  }
  const projection = tableColumns(db, 'thread_history_projection_state')
  const projected = new Map<string, Obj>()
  if (projection.has('thread_id') && projection.has('next_rollout_byte_offset')) {
    const fields = selectColumns(projection, ['thread_id', 'next_rollout_byte_offset', 'next_rollout_ordinal'])
    for (const row of db.prepare('SELECT ' + fields + ' FROM thread_history_projection_state' + where + ' LIMIT 50000').iterate(...params)) {
      const key = safeId(row.thread_id)
      if (key) projected.set(key, row)
    }
  }
  // The real history store has a covering update index. Never read item_json
  // during discovery, including when the index is absent on older stores.
  const covering = coveringIndex(db, 'thread_items', 'thread_id', ['updated_at_ordinal'])
  const scanItems = id !== undefined || !!covering || !markers.size
  const revisions = new Map<string, Obj>()
  if (scanItems) {
    const updated = covering?.fields.includes('updated_at_ordinal') ? ', MAX(updated_at_ordinal) AS latest' : ''
    const indexed = covering ? ' INDEXED BY "' + covering.name + '"' : ''
    for (const row of db.prepare('SELECT thread_id, COUNT(*) AS count' + updated + ' FROM thread_items' + indexed + where
      + ' GROUP BY thread_id LIMIT 50000').iterate(...params)) {
      const key = safeId(row.thread_id)
      if (key) revisions.set(key, row)
    }
  }
  const result = new Map<string, HistoryMark>()
  for (const key of new Set([...markers.keys(), ...revisions.keys()])) {
    if (scanItems && !revisions.has(key)) continue
    const cursor = projected.get(key)
    const mark = [markers.get(key), cursor, covering || !turns.has('thread_id') ? revisions.get(key) : undefined]
    result.set(key, { fingerprint: digest(mark), hasTurns: markers.has(key), offset: num(cursor?.next_rollout_byte_offset) })
  }
  return result
}

function nativeParent(row: Obj): string | undefined {
  const parent = safeId(row.parent_thread_id ?? row.parent_id ?? row.attached_thread_parent_id)
  if (parent) return parent
  if (typeof row.source !== 'string' || !row.source.startsWith('{')) return undefined
  try {
    const raw = parseObj(row.source)
    const spawn = obj(obj(raw.subagent ?? raw.subAgent).thread_spawn ?? obj(raw.subagent ?? raw.subAgent).threadSpawn)
    return safeId(spawn.parent_thread_id ?? spawn.parentThreadId)
  } catch { return undefined }
}

async function rolloutPaths(root: string, known: Map<string, Obj>): Promise<Map<string, { path: string; archive: boolean }>> {
  const paths = new Map<string, { path: string; archive: boolean }>()
  const explicit = new Map([...known].flatMap(([id, row]) => typeof row.rollout_path === 'string' && row.rollout_path.length
    ? [[basename(row.rollout_path.replace(/\\/g, '/')), id] as const] : []))
  for (const folder of ['archived_sessions', 'sessions']) {
    for await (const path of walk(root, join(root, folder), 4, name => /\.jsonl(?:\.(?:zst|zstd))?$/i.test(name))) {
      const name = basename(path)
      const base = name.replace(/\.jsonl(?:\.(?:zst|zstd))?$/i, '')
      const uuid = base.match(/(?:^|-)([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})$/i)?.[1]
      const short = base.replace(/^rollout-/, '')
      const id = explicit.get(name) ?? uuid ?? (known.has(short) ? short : undefined)
      if (!id) continue
      const archive = folder === 'archived_sessions'
      const previous = paths.get(id)
      const archived = yes(known.get(id)?.archived)
      if (!previous || (previous.archive !== archived && archive === archived)
        || (archive === previous.archive && /\.jsonl$/.test(name))) paths.set(id, { path, archive })
    }
  }
  return paths
}

export async function scanCodex(root: AgentRoot): Promise<AgentSourceRow[]> {
  const [state, history] = await Promise.all([recentDb(root.path, 'state'), recentDb(root.path, 'thread_history')])
  const indexed = state ? await readDb(root.path, state, indexRows).catch(() => undefined) : undefined
  const markers = history ? await readDb(root.path, history, db => markerRows(db)).catch(() => undefined) : undefined
  const known = new Map((indexed ?? []).flatMap(row => {
    const id = safeId(row.id)
    return id ? [[id, row] as const] : []
  }))
  const paths = await rolloutPaths(root.path, known)
  if ((state && !indexed || history && !markers) && !known.size && !paths.size) throw new SourceError(unsupported)
  const ids = new Set([...known.keys(), ...paths.keys(), ...(!indexed ? markers?.keys() ?? [] : [])])
  const rows: AgentSourceRow[] = []
  for (const id of ids) {
    const meta = known.get(id) ?? {}
    if (yes(meta.deleted) || meta.deleted_at) continue
    const rollout = paths.get(id)
    const mark = rollout ? await fileMark(root.path, rollout.path).catch(() => undefined) : undefined
    const historyMark = markers?.get(id)
    const dbMark = historyMark?.fingerprint
    const rolloutSize = mark && rollout && /\.jsonl$/i.test(rollout.path)
      ? (await safeStat(root.path, rollout.path).catch(() => undefined))?.size : undefined
    const lagging = rolloutSize !== undefined && historyMark?.offset !== undefined && rolloutSize !== historyMark.offset
    const preferRollout = !!mark && (!historyMark?.hasTurns || lagging)
    const updatedAt = iso(meta.updated_at_ms, 'ms') ?? iso(meta.updated_at)
    rows.push(makeRow(root, id, {
      title: cleanVisible(meta.title).slice(0, 240) || id,
      project: project(meta.cwd),
      parentId: nativeParent(meta),
      startedAt: iso(meta.created_at_ms, 'ms') ?? iso(meta.created_at),
      updatedAt,
      archived: yes(meta.archived) || !!meta.archived_at || rollout?.archive,
      hint: digest([updatedAt, dbMark, mark]),
      unavailable: dbMark || mark ? undefined : indexOnly,
      locator: {
        ...absoluteProject(meta.cwd),
        ...(history && dbMark ? { history, dbMark } : {}),
        ...(rollout && mark ? { transcript: rollout.path, fileMark: mark } : {}),
        ...(preferRollout ? { preferRollout: '1' } : {}),
      },
    }))
  }
  return rows
}

function codexEvent(item: Obj, type: string, id: string, at?: string): AgentEvent | undefined {
  if (yes(item.hidden) || yes(item.synthetic) || yes(item.thought) ||
      item.tool_call || item.function_call || (Array.isArray(item.tool_calls) && item.tool_calls.length) ||
      ['analysis', 'commentary', 'reasoning', 'tool'].includes(str(item.channel)?.toLowerCase() ?? '')) return
  if (type === 'userMessage' || type === 'user_message') {
    return event(id, 'user', visibleText(item.content ?? item.text ?? item.message), at)
  }
  if (type === 'agentMessage' || type === 'agent_message') {
    if (item.phase !== null && item.phase !== undefined && !['final', 'final_answer'].includes(String(item.phase))) return
    return event(id, 'assistant', visibleText(item.text ?? item.content ?? item.message), at)
  }
  if (type === 'message' && (item.role === 'user' || item.role === 'assistant')) {
    if (item.role === 'assistant' && item.phase !== null && item.phase !== undefined
      && !['final', 'final_answer'].includes(String(item.phase))) return
    return event(id, item.role, visibleText(item.content), at)
  }
  if (type === 'commandExecution' || type === 'exec_command_end' || type === 'command_execution') {
    return toolEvent(id, item.aggregatedOutput ?? item.aggregated_output ?? item.output ?? item.stdout,
      status(item.status), item.exitCode ?? item.exit_code, at)
  }
  return undefined
}

function readHistory(db: DatabaseSync, id: string, dbMark: string): AgentEvent[] {
  if (markerRows(db, id).get(id)?.fingerprint !== dbMark) throw new SourceError(changed)
  const turnColumns = tableColumns(db, 'thread_turns')
  if (turnColumns.has('status') && turnColumns.has('thread_id')) {
    const turns = db.prepare('SELECT ' + selectColumns(turnColumns, ['turn_id', 'status', 'started_at', 'completed_at'])
      + ' FROM thread_turns WHERE thread_id = ? LIMIT 50001').all(id)
    if (turns.length > 50000 || turns.some(turn => typeof turn.status === 'string' && status(turn.status) === 'unknown')) {
      throw new SourceError(incomplete)
    }
  }
  const cols = tableColumns(db, 'thread_items')
  if (!cols.has('thread_id') || !cols.has('item_json')) throw new SourceError(unsupported)
  const summary = db.prepare('SELECT COUNT(*) AS count, SUM(LENGTH(item_json)) AS size, MAX(LENGTH(item_json)) AS largest FROM thread_items WHERE thread_id = ?').get(id)
  if (Number(summary?.count) > 100_000 || Number(summary?.size) > 160 * 1024 * 1024 || Number(summary?.largest) > 12 * 1024 * 1024) throw new SourceError('会话来源超过读取上限')
  const order = existingColumn(cols, 'rollout_ordinal', 'created_at_ms', 'item_id')
  const allowed = ['userMessage', 'agentMessage', 'commandExecution', 'user_message', 'agent_message', 'command_execution', 'message']
  const typeFilter = cols.has('item_type') ? ' AND (item_type IN (' + allowed.map(() => '?').join(', ') + ') OR item_type IS NULL)' : ''
  const inputs = cols.has('item_type') ? [id, ...allowed] : [id]
  const data = db.prepare('SELECT ' + selectColumns(cols, ['item_json', 'item_type', 'item_id', 'created_at_ms', 'rollout_ordinal'])
    + ' FROM thread_items WHERE thread_id = ?' + typeFilter + (order ? ' ORDER BY "' + order + '"' : '')).iterate(...inputs)
  const events: AgentEvent[] = []
  for (const record of data) {
    const item = parseObj(record.item_json)
    const type = str(item.type, record.item_type) ?? ''
    const value = codexEvent(item, type, str(item.id, record.item_id) ?? String(record.rollout_ordinal ?? events.length), iso(record.created_at_ms, 'ms'))
    if (value) events.push(value)
  }
  return events
}

async function readRollout(row: AgentSourceRow, path: string): Promise<AgentEvent[]> {
  const { root, fileMark: mark } = row.locator
  await assertMark(root, path, mark)
  let index = 0
  let explicitId = false
  let active = false
  type Indexed = { value: AgentEvent; index: number }
  let response: Indexed[] = []
  let fallback: Indexed[] = []
  const selected: Indexed[] = []
  function finishDialog() {
    // Actual prompt events distinguish entered user text from user-shaped
    // context in model history. Response items label the final-answer phase.
    for (const role of ['user', 'assistant']) {
      const preferred = (role === 'user' ? fallback : response).filter(entry => entry.value.role === role)
      const other = (role === 'user' ? response : fallback).filter(entry => entry.value.role === role)
      selected.push(...(preferred.length ? preferred : other))
    }
    response = []
    fallback = []
  }
  for await (const record of jsonLines(root, path, /\.(?:zst|zstd)$/i.test(path))) {
    const position = index++
    const payload = obj(record.payload)
    if (record.type === 'session_meta' && typeof payload.id === 'string') {
      if (payload.id !== row.id) throw new SourceError(unsupported)
      explicitId = true
    }
    const type = str(payload.type) ?? ''
    const id = str(payload.id, payload.call_id) ?? String(position)
    const at = iso(record.timestamp)
    if (record.type === 'event_msg') {
      if (['task_started', 'turn_started'].includes(type)) {
        if (fallback.some(entry => entry.value.role === 'assistant')
          || response.some(entry => entry.value.role === 'assistant')) finishDialog()
        active = true
      }
      if (['task_complete', 'turn_completed', 'turn_aborted'].includes(type)) {
        active = false
        if (!response.some(entry => entry.value.role === 'assistant') && !fallback.some(entry => entry.value.role === 'assistant')) {
          const value = event('event:' + id, 'assistant', visibleText(payload.last_agent_message), at)
          if (value) fallback.push({ value, index: position })
        }
        finishDialog()
      }
      if (type === 'agent_message' && payload.phase === 'commentary') continue
      const value = codexEvent(payload, type, 'event:' + id, at)
      if (value) (value.role === 'tool' ? selected : fallback).push({ value, index: position })
    } else if (record.type === 'response_item') {
      const value = codexEvent(payload, type, 'item:' + id, at)
      if (value) response.push({ value, index: position })
    }
  }
  if (active) throw new SourceError(incomplete)
  if (!explicitId) throw new SourceError(unsupported)
  await assertMark(root, path, mark)
  finishDialog()
  const events = selected.sort((a, b) => a.index - b.index).map(entry => entry.value)
  if (events.findLast(value => value.role !== 'tool')?.role === 'user') throw new SourceError(incomplete)
  return events
}

export async function readCodex(row: AgentSourceRow): Promise<AgentEvent[]> {
  const { root, history, dbMark, transcript, preferRollout } = row.locator
  if (transcript && preferRollout) return readRollout(row, transcript)
  if (transcript) await assertMark(root, transcript, row.locator.fileMark)
  if (history) {
    const items = await readDb(root, history, db => readHistory(db, row.id, dbMark))
    if (!items) throw new SourceError(changed)
    if (transcript) await assertMark(root, transcript, row.locator.fileMark)
    return items
  }
  if (transcript) return readRollout(row, transcript)
  throw new SourceError(indexOnly)
}
