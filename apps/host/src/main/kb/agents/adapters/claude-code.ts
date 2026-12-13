import { basename, dirname, join } from 'node:path'
import type { AgentEvent, AgentRoot, AgentSourceRow } from '../adapter-types.ts'
import { absoluteProject, arr, assertMark, cleanVisible, digest, event, fileMark, fileSessionId, incomplete, indexOnly, iso,
  jsonLines, lines, makeRow, MiB, obj, oversized, parseObj, project, safeId, SourceError, str, streamFile,
  toolEvent, unsupported, visibleText, walk, yes, type Obj } from './common.ts'

// Repeated background checks only need file metadata while the file identity and timestamps are unchanged.
const headerCache = new Map<string, { mark: string; meta: Obj }>()

function hidden(record: Obj): boolean {
  return yes(record.isMeta) || yes(record.isCompactSummary) || yes(record.isVisibleInTranscriptOnly)
    || yes(record.synthetic)
}

async function header(root: string, path: string): Promise<Obj> {
  let size = 0
  const base = streamFile(root, path, 160 * MiB)
  async function* prefix(): AsyncGenerator<Buffer> {
    for await (const buffer of base) {
      const remaining = 128 * 1024 - size
      const keep = buffer.subarray(0, remaining)
      size += keep.length
      yield keep
      if (size >= 128 * 1024) break
    }
  }
  const result: Obj = {}
  for await (const line of lines(prefix())) {
    if (!line) continue
    let record: Obj
    try {
      record = parseObj(line)
    } catch (error) {
      if (size >= 128 * 1024) break
      throw error
    }
    result.id ??= safeId(record.sessionId)
    result.at ??= iso(record.timestamp)
    result.cwd ??= str(record.cwd)
    result.title ??= str(record.customTitle)
    if (record.type === 'user' && !hidden(record)) {
      result.title ??= visibleText(obj(record.message).content).slice(0, 240) || undefined
      if (result.title) break
    }
  }
  return result
}

export async function scanClaude(root: AgentRoot): Promise<AgentSourceRow[]> {
  const projects = basename(root.path) === 'projects' ? root.path : join(root.path, 'projects')
  const rows: AgentSourceRow[] = []
  for await (const path of walk(root.path, projects, 4, name => /\.jsonl$/i.test(name),
    name => !name.startsWith('.') && !/^(?:memory|archives?|backups?)$/i.test(name))) {
    const isChild = basename(dirname(path)) === 'subagents'
    if (isChild && !/^agent-[\da-z_-]+\.jsonl$/i.test(basename(path))) continue
    const mark = await fileMark(root.path, path).catch(() => undefined)
    if (!mark) continue
    let meta: Obj = {}
    let unavailable: string | undefined
    try {
      const cached = headerCache.get(path)
      if (cached?.mark === mark) meta = cached.meta
      else {
        meta = await header(root.path, path)
        await assertMark(root.path, path, mark)
        headerCache.set(path, { mark, meta })
        const oldest = headerCache.keys().next().value
        if (headerCache.size > 50000 && oldest) headerCache.delete(oldest)
      }
    } catch (error) {
      unavailable = error instanceof SourceError ? error.message : incomplete
    }
    const fileId = fileSessionId(path)
    const parentId = isChild ? safeId(basename(dirname(dirname(path)))) : undefined
    const id = isChild ? fileId : safeId(meta.id) ?? fileId
    if (!id) continue
    if (!isChild && meta.id && meta.id !== fileId) unavailable = unsupported
    rows.push(makeRow(root, id, {
      title: cleanVisible(isChild ? undefined : meta.title).slice(0, 240) || id,
      project: project(meta.cwd),
      parentId,
      startedAt: iso(meta.at),
      hint: digest([mark]),
      unavailable,
      locator: { ...absoluteProject(meta.cwd), transcript: path, mark, ...(isChild ? { child: '1' } : {}) },
    }))
  }
  return rows
}

type Frame = {
  key: string
  parent?: string | null
  events: AgentEvent[]
  awaiting: boolean
  final: boolean
  truncated: boolean
}

function claudeFrame(record: Obj, index: number, child: boolean): Frame {
  const message = obj(record.message)
  const role = record.type
  const key = str(record.uuid) ?? 'line:' + index
  const frame: Frame = {
    key,
    parent: record.parentUuid === null ? null : str(record.parentUuid),
    events: [], awaiting: false, final: false, truncated: false,
  }
  if (hidden(record) || (role !== 'assistant' && role !== 'user') || (message.role && message.role !== role)) return frame
  const at = iso(record.timestamp)
  const parts = arr(message.content)
  if (role === 'user') {
    if (!child && !yes(record.isSidechain)) {
      const value = event(key, role, visibleText(message.content), at)
      if (value) { frame.awaiting = true; frame.events.push(value) }
    }
    for (const [index, raw] of parts.entries()) {
      const block = obj(raw)
      if (block.type !== 'tool_result') continue
      const output = visibleText(block.content)
      const result = obj(record.toolUseResult)
      const exit = result.exitCode ?? result.exit_code
      const failed = yes(block.is_error) || yes(result.interrupted)
      const value = toolEvent(key + ':tool:' + index, output, failed ? 'failed' : 'unknown', exit, at)
      if (value) frame.events.push(value)
    }
    return frame
  }
  if (yes(record.isApiErrorMessage) || message.error) {
    const value = toolEvent(key + ':error', undefined, 'failed', undefined, at)
    if (value) frame.events.push(value)
    return frame
  }
  const finish = str(message.stop_reason)?.toLowerCase()
  if (finish && ['max_tokens', 'context_window_exceeded', 'model_context_window_exceeded', 'incomplete'].includes(finish)) {
    frame.truncated = true
    return frame
  }
  if (parts.some(raw => ['tool_use', 'server_tool_use'].includes(String(obj(raw).type))) || finish === 'tool_use') {
    frame.awaiting = true
    return frame
  }
  const phase = str(record.phase, message.phase)
  if (phase && !['final', 'final_answer'].includes(phase)) return frame
  if (['streaming', 'running', 'in_progress'].includes(str(message.status, record.status) ?? '')) {
    frame.awaiting = true
    return frame
  }
  const value = event(key, role, visibleText(message.content), at)
  frame.final = !!value || finish === 'end_turn'
  if (value) frame.events.push(value)
  return frame
}

export async function readClaude(row: AgentSourceRow): Promise<AgentEvent[]> {
  const { root, transcript, mark, child } = row.locator
  if (!transcript) throw new SourceError(indexOnly)
  await assertMark(root, transcript, mark)
  const entries: Frame[] = []
  let leaf: Frame | undefined
  let index = 0
  let recognized = false
  for await (const record of jsonLines(root, transcript)) {
    const recordId = safeId(record.sessionId)
    if (recordId && recordId !== (child ? row.parentId : row.id)) throw new SourceError(unsupported)
    if (!child && yes(record.isSidechain)) continue
    const frame = claudeFrame(record, index++, !!child)
    if (record.type === 'assistant' || record.type === 'user') {
      recognized = true
      leaf = frame
    }
    if (leaf || frame.parent !== undefined) entries.push(frame)
  }
  await assertMark(root, transcript, mark)
  if (!recognized || !leaf) throw new SourceError(unsupported)
  let chain = entries
  if (leaf.parent !== undefined) {
    const keyed = new Map(entries.map(frame => [frame.key, frame]))
    const seen = new Set<string>()
    chain = []
    let current: Frame | undefined = leaf
    while (current) {
      if (seen.has(current.key)) throw new SourceError(unsupported)
      seen.add(current.key)
      chain.push(current)
      const parent: string | null | undefined = current.parent
      current = parent ? keyed.get(parent) : undefined
      if (parent && !current && !child) throw new SourceError(incomplete)
    }
    chain.reverse()
  }
  let awaiting = false
  for (const frame of chain) {
    if (frame.truncated) throw new SourceError('会话正文明确标记为截断')
    if (frame.awaiting) awaiting = true
    if (frame.final) awaiting = false
  }
  if (awaiting) throw new SourceError(incomplete)
  const events = chain.flatMap(frame => frame.events)
  if (events.reduce((size, value) => size + value.text.length, 0) > 8 * MiB) throw new SourceError(oversized)
  return events
}
