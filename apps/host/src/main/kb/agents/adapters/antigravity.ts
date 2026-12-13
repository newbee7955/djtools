import { opendir } from 'node:fs/promises'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { AgentEvent, AgentRoot, AgentSourceRow } from '../adapter-types.ts'
import { cleanMetadata } from '../core-material.ts'
import { absoluteProject, arr, assertMark, digest, event, fileMark, incomplete, indexOnly, iso, jsonLines, makeRow, num, obj,
  missingReply, oversized, project, readDb, safeId, safeStat, selectColumns, SourceError, status, str, tableColumns, toolEvent,
  unsupported, visibleText, yes, cleanVisible, lines, streamFile, parseObj, type Obj } from './common.ts'

const truncated = '会话正文明确标记为截断'
const SUMMARY_FIELDS = ['conversation_id', 'cascade_id', 'id', 'title', 'name', 'preview', 'parent_conversation_id',
  'parent_cascade_id', 'parent_id', 'created_at', 'start_time', 'started_at', 'updated_at', 'last_modified',
  'last_modified_at', 'last_modified_time', 'last_user_input_time', 'modified_at', 'step_count', 'num_steps',
  'cwd', 'workspace_path', 'project', 'project_name', 'deleted', 'deleted_at', 'archived', 'is_archived',
  'workspace_uris', 'project_id', 'not_fully_idle', 'status', 'killed']

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i
const promptCache = new Map<string, { mark: string; title?: string }>()

function displayText(value: unknown, id: string, max = 240): string | undefined {
  const text = cleanVisible(value).replace(/\s+/g, ' ')
  if (!text || text === id || uuid.test(text)) return
  const clean = cleanMetadata(text, max)
  return clean === '[已脱敏]' ? undefined : clean
}

// Read only a small prefix when both index fields are missing. Never cache raw prompts.
async function firstQuestion(root: string, id: string, path: string, mark: string): Promise<string | undefined> {
  const cached = promptCache.get(path)
  if (cached?.mark === mark) return cached.title
  async function* prefix() {
    let remaining = 128 * 1024
    for await (const chunk of streamFile(root, path, 160 * 1024 * 1024)) {
      yield chunk.subarray(0, remaining)
      remaining -= chunk.length
      if (remaining <= 0) break
    }
  }
  let title: string | undefined
  for await (const line of lines(prefix())) {
    if (!line) continue
    let record: Obj
    try { record = parseObj(line) } catch { continue }
    const type = str(record.step_type, record.type, record.role)?.toLowerCase()
    const source = str(record.source)?.toLowerCase()
    if (type !== 'user_input' && type !== 'user') continue
    if (source && !['user_explicit', 'user', 'operator'].includes(source)) continue
    if (yes(record.synthetic) || yes(record.hidden) || yes(record.thought) || isTruncated(record)) continue
    if (record.status && status(record.status) !== 'ok') continue
    title = displayText(visibleText(record.content ?? record.text), id, 90)
    if (title) break
  }
  await assertMark(root, path, mark)
  promptCache.set(path, { mark, title })
  const oldest = promptCache.keys().next().value
  if (promptCache.size > 5000 && oldest) promptCache.delete(oldest)
  return title
}

export function unnamedTitle(at?: string): string {
  if (!at) return '未命名会话'
  const date = new Date(at)
  const two = (n: number) => String(n).padStart(2, '0')
  return '未命名会话 · ' + date.getFullYear() + '-' + two(date.getMonth() + 1) + '-' + two(date.getDate()) +
    ' ' + two(date.getHours()) + ':' + two(date.getMinutes())
}

export function isConversationUuid(value: string): boolean {
  return uuid.test(value)
}

function workspacePaths(meta: Obj): string[] {
  let values: unknown = meta.workspace_uris
  if (typeof values === 'string' && values.trim().startsWith('[')) {
    try { values = JSON.parse(values) } catch { values = [] }
  }
  const paths = new Set<string>()
  for (const value of Array.isArray(values) ? values : [values]) {
    const path = absoluteProject(value).projectPath
    if (path) paths.add(path)
  }
  if (!paths.size) {
    const fallback = absoluteProject(str(meta.cwd, meta.workspace_path)).projectPath
    if (fallback) paths.add(fallback)
  }
  return [...paths]
}

function summaries(db: DatabaseSync): Obj[] {
  const columns = tableColumns(db, 'conversation_summaries')
  if (!['conversation_id', 'cascade_id', 'id'].some(name => columns.has(name))) throw new SourceError(unsupported)
  return db.prepare('SELECT ' + selectColumns(columns, SUMMARY_FIELDS) + ' FROM conversation_summaries LIMIT 50000').all()
}

export async function scanAntigravity(root: AgentRoot): Promise<AgentSourceRow[]> {
  const brain = join(root.path, 'brain')
  const dbPath = join(root.path, 'conversation_summaries.db')
  let dbProblem = false
  const index = await readDb(root.path, dbPath, summaries).catch(() => { dbProblem = true; return undefined })
  const rows = new Map<string, Obj>()
  for (const meta of index ?? []) {
    const id = safeId(meta.conversation_id ?? meta.cascade_id ?? meta.id)
    if (id) rows.set(id, meta)
  }
  if ((await safeStat(root.path, brain))?.isDirectory()) {
    const entries = await opendir(brain)
    let count = 0
    for await (const entry of entries) {
      if (++count > 50_000) throw new SourceError(oversized)
      const id = entry.isDirectory() ? safeId(entry.name) : undefined
      if (id && !rows.has(id)) rows.set(id, {})
    }
  }
  if (dbProblem && !rows.size) throw new SourceError(unsupported)
  const output: AgentSourceRow[] = []
  const byProject = new Map<string, Set<string>>()
  for (const meta of rows.values()) {
    const key = safeId(meta.project_id)
    if (!key || yes(meta.deleted) || meta.deleted_at || meta.status === 'deleted') continue
    const known = byProject.get(key) ?? new Set<string>()
    for (const path of workspacePaths(meta)) known.add(path)
    byProject.set(key, known)
  }
  for (const [id, meta] of rows) {
    if (yes(meta.deleted) || meta.deleted_at || meta.status === 'deleted') continue
    const dir = join(brain, id, '.system_generated', 'logs')
    const transcript = join(dir, 'transcript.jsonl')
    const full = join(dir, 'transcript_full.jsonl')
    const [mainMark, fullMark] = await Promise.all([
      fileMark(root.path, transcript).catch(() => undefined), fileMark(root.path, full).catch(() => undefined)
    ])
    if (!mainMark && !fullMark && !Object.keys(meta).length) continue
    const startedAt = iso(meta.created_at ?? meta.started_at ?? meta.start_time)
    const updatedAt = iso(meta.updated_at ?? meta.last_modified_at ?? meta.last_modified_time ?? meta.last_modified
      ?? meta.modified_at ?? meta.last_user_input_time)
    const busy = yes(meta.not_fully_idle) || ['running', 'active', 'in_progress'].includes(str(meta.status)?.toLowerCase() ?? '')
    const count = num(meta.step_count ?? meta.num_steps)
    const paths = workspacePaths(meta)
    const known = byProject.get(safeId(meta.project_id) ?? '')
    if (!paths.length && known?.size === 1) paths.push(...known)
    const projectPath = paths[0]
    const title = displayText(meta.title, id) ?? displayText(meta.name, id)
    const preview = title ? undefined : displayText(meta.preview, id)
    let question: string | undefined
    if (!title && !preview) {
      if (mainMark) question = await firstQuestion(root.path, id, transcript, mainMark).catch(() => undefined)
      if (!question && fullMark) question = await firstQuestion(root.path, id, full, fullMark).catch(() => undefined)
    }
    let fallbackTime = startedAt ?? updatedAt
    if (!title && !preview && !question && !fallbackTime && (mainMark || fullMark)) {
      const stat = await safeStat(root.path, mainMark ? transcript : full).catch(() => undefined)
      fallbackTime = stat?.mtime.toISOString()
    }
    output.push(makeRow(root, id, {
      title: title ?? preview ?? question ?? unnamedTitle(fallbackTime),
      titleSource: title ? 'title' : preview ? 'preview' : question ? 'prompt' : 'fallback',
      project: project(projectPath ?? str(meta.cwd, meta.workspace_path, meta.project_name, meta.project)),
      projectPaths: paths.length > 1 ? paths : undefined,
      parentId: safeId(meta.parent_conversation_id ?? meta.parent_cascade_id ?? meta.parent_id),
      startedAt, updatedAt,
      archived: yes(meta.archived) || yes(meta.is_archived),
      unavailable: !mainMark && !fullMark ? indexOnly : busy ? incomplete : undefined,
      hint: digest([updatedAt, mainMark, fullMark, busy, count]),
      locator: {
        ...(projectPath ? { projectPath } : {}),
        ...(mainMark ? { transcript, mainMark } : {}),
        ...(fullMark ? { full, fullMark } : {}),
      },
    }))
  }
  return output
}

function isTruncated(record: Obj, tool = false): boolean {
  const fields = record.truncated_fields ?? record.truncatedFields
  const names = typeof fields === 'string' ? [fields] : Array.isArray(fields) ? fields : Object.keys(obj(fields))
  if (names.some(name => tool || /^(?:content|text)(?:[.\[]|$)/i.test(String(name)))) return true
  if (yes(record.truncated) || yes(record.is_truncated) || yes(record.content_truncated) || yes(obj(record.metadata).truncated)) return true
  if ([record.type, record.step_type, record.status].some(value => str(value)?.toLowerCase() === 'truncated')) return true
  const text = str(record.content, record.text, record.output)?.slice(-220)
  return !!text && /(?:\[\s*truncated(?:\s+for\s+length)?\s*\]|<truncated\s*\/?>|…\s*\(\s*truncated\s*\))\s*$/i.test(text)
}

async function readTranscript(row: AgentSourceRow, path: string, mark: string): Promise<AgentEvent[]> {
  const { root } = row.locator
  await assertMark(root, path, mark)
  const steps: Array<{ record: Obj; order: number; seq: number }> = []
  for await (const record of jsonLines(root, path)) {
    if (yes(record.hidden) || yes(record.synthetic) || yes(record.thought) ||
        record.tool_call || record.function_call || ['analysis', 'commentary', 'reasoning', 'tool'].includes(str(record.channel)?.toLowerCase() ?? '')) continue
    const type = str(record.step_type, record.type, record.role)?.toLowerCase() ?? ''
    const tool = ['generic', 'tool', 'tool_result', 'run_command'].includes(type)
    if (isTruncated(record, tool)) {
      // Never treat partial stdout as successful evidence. Keep a recorded failure as counterevidence.
      if (!tool) throw new SourceError(truncated)
      if (status(record.status) !== 'failed' && !num(record.exit_code ?? record.exitCode ?? obj(record.result ?? record.tool_result).exit_code)) continue
      record.output = ''
    }
    const seq = steps.length
    steps.push({ record, seq, order: num(record.step_index) ?? seq })
  }
  await assertMark(root, path, mark)
  const events: AgentEvent[] = []
  let awaitingReply = false
  let partial = false
  let recognized = false
  for (const { record, order, seq } of steps.sort((a, b) => a.order - b.order || a.seq - b.seq)) {
    const type = str(record.step_type, record.type, record.role)?.toLowerCase()
    const source = str(record.source)?.toLowerCase()
    const rawStatus = str(record.status)?.toLowerCase()
    const outcome = status(rawStatus)
    const id = str(record.step_id, record.id) ?? 'step:' + order + ':' + seq
    const at = iso(record.created_at ?? record.timestamp)
    let value: AgentEvent | undefined
    if (type === 'user_input' || type === 'user') {
      recognized = true
      if (source && !['user_explicit', 'user', 'operator'].includes(source)) continue
      if (yes(record.synthetic) || rawStatus && outcome !== 'ok') continue
      value = event(id, 'user', visibleText(record.content ?? record.text), at)
      if (value) awaitingReply = true
    } else if (type === 'planner_response' || type === 'assistant' || type === 'agent_response') {
      recognized = true
      if (source && !['model', 'assistant', 'agent'].includes(source)) continue
      if (rawStatus && outcome === 'unknown') { partial = true; continue }
      if (rawStatus && outcome === 'failed') continue
      const phase = str(record.phase)?.toLowerCase()
      if (arr(record.tool_calls ?? record.toolCalls).length || phase && !['final', 'final_answer'].includes(phase)) continue
      value = event(id, 'assistant', visibleText(record.content ?? record.text), at)
      if (value) { awaitingReply = false; partial = false }
    } else if (['generic', 'tool', 'tool_result', 'run_command'].includes(type ?? '') && (!source || source === 'model' || source === 'tool')) {
      if (outcome === 'unknown') continue
      const result = obj(record.result ?? record.tool_result)
      value = toolEvent(id, record.output ?? result.output ?? record.content, outcome,
        record.exit_code ?? record.exitCode ?? result.exit_code, at)
    }
    if (value) events.push(value)
  }
  if (!recognized) throw new SourceError(unsupported)
  if (partial) throw new SourceError(incomplete)
  if (awaitingReply) throw new SourceError(missingReply)
  return events
}

export async function readAntigravity(row: AgentSourceRow): Promise<AgentEvent[]> {
  const { transcript, full, mainMark, fullMark } = row.locator
  if (transcript) {
    try {
      return await readTranscript(row, transcript, mainMark)
    } catch (error) {
      if (!(error instanceof SourceError) || ![truncated, missingReply, incomplete].includes(error.message) || !full) throw error
    }
  }
  if (full) return readTranscript(row, full, fullMark)
  throw new SourceError(indexOnly)
}
