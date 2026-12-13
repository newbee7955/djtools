import { basename, join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import yauzl, { type Entry } from 'yauzl'
import type { AgentEvent, AgentRoot, AgentSourceRow } from '../adapter-types.ts'
import { arr, assertMark, boundedBytes, changed, cleanVisible, digest, event, fileMark, incomplete, iso, makeRow, MiB,
  obj, oversized, parseObj, safeId, safeStat, SourceError, str, streamFile, unsupported, walk, yes, type Obj } from './common.ts'

const ENTRY_LIMIT = 512 * MiB
const OBJECT_LIMIT = 32 * MiB
const ZIP_LIMIT = 2 * 1024 * MiB
const MAX_CONVERSATIONS = 50_000
const exportInstance = digest(['chatgpt', 'official-conversation-id'])
const exportFiles = /^conversations(?:[-_.]\d+)?\.json$|\.zip$/i
const conversationFile = /^conversations(?:[-_.]\d+)?\.json$/i
const cache = new Map<string, { mark: string; rows: AgentSourceRow[] }>()

/** Stream a single object or an array of objects, retaining at most one conversation. */
async function* conversations(chunks: AsyncIterable<Buffer>): AsyncGenerator<{ data: Obj; revision: string }> {
  const decoder = new StringDecoder('utf8')
  let mode: 'start' | 'array-first' | 'array-next' | 'after' | 'end' = 'start'
  let inArray = false
  let scope = 0
  let quoting = false
  let escaped = false
  let text: string[] = []
  let length = 0
  let count = 0
  const complete = () => mode === 'end'
  function* parseChunk(chunk: string): Generator<{ data: Obj; revision: string }> {
    let offset = scope ? 0 : -1
    for (let index = 0; index < chunk.length; index++) {
      const char = chunk[index]
      if (scope) {
        if (quoting) {
          if (escaped) escaped = false
          else if (char === '\\') escaped = true
          else if (char === '"') quoting = false
        } else if (char === '"') quoting = true
        else if (char === '{' || char === '[') {
          if (++scope > 300) throw new SourceError(unsupported)
        } else if (char === '}' || char === ']') {
          if (--scope === 0) {
            const tail = chunk.slice(offset, index + 1)
            if (length + tail.length > OBJECT_LIMIT || ++count > MAX_CONVERSATIONS) throw new SourceError(oversized)
            text.push(tail)
            const raw = text.join('')
            yield { data: parseObj(raw, unsupported), revision: digest([raw]) }
            text = []
            length = 0
            offset = -1
            mode = inArray ? 'after' : 'end'
          }
        }
        continue
      }
      if (char === ' ' || char === '\n' || char === '\r' || char === '\t' || (char === '\uFEFF' && mode === 'start')) continue
      if (mode === 'start' && char === '[') {
        inArray = true
        mode = 'array-first'
      } else if ((mode === 'array-first' || mode === 'after') && char === ']') {
        mode = 'end'
      } else if (mode === 'after' && char === ',') {
        mode = 'array-next'
      } else if ((mode === 'start' || mode === 'array-first' || mode === 'array-next') && char === '{') {
        scope = 1
        offset = index
      } else throw new SourceError(unsupported)
    }
    if (scope) {
      const tail = chunk.slice(offset)
      length += tail.length
      if (length > OBJECT_LIMIT) throw new SourceError(oversized)
      text.push(tail)
    }
  }
  for await (const chunk of chunks) yield* parseChunk(decoder.write(chunk))
  yield* parseChunk(decoder.end())
  if (scope || !complete()) throw new SourceError(incomplete)
}

function admissibleEntry(entry: Entry): boolean {
  // UNIX format type bits describe ZIP symlinks and devices. Only regular data is read.
  const type = (entry.externalFileAttributes >>> 16) & 0o170000
  return (type === 0 || type === 0o100000) && conversationFile.test(basename(entry.fileName))
}

async function* zipConversations(
  root: string, path: string, mark: string, targetEntry?: string
): AsyncGenerator<{ data: Obj; revision: string; entry: string }> {
  await assertMark(root, path, mark)
  if (((await safeStat(root, path))?.size ?? 0) > ZIP_LIMIT) throw new SourceError(oversized)
  const zip = await yauzl.openPromise(path, { lazyEntries: true, autoClose: false, strictFileNames: true, validateEntrySizes: true })
  try {
    await assertMark(root, path, mark)
    if (zip.entryCount > 25_000) throw new SourceError(oversized)
    let total = 0
    let count = 0
    const names = new Set<string>()
    for await (const entry of zip.eachEntry()) {
      if (!admissibleEntry(entry) || (targetEntry && entry.fileName !== targetEntry)) continue
      total += entry.uncompressedSize
      if (total > 1024 * MiB || entry.uncompressedSize > ENTRY_LIMIT || ++count > 100
        || (entry.uncompressedSize > MiB && entry.uncompressedSize / Math.max(entry.compressedSize, 1) > 200)) throw new SourceError(oversized)
      if (names.has(entry.fileName)) throw new SourceError(unsupported)
      names.add(entry.fileName)
      const stream = await zip.openReadStreamPromise(entry)
      try {
        for await (const item of conversations(boundedBytes(stream, ENTRY_LIMIT))) yield { ...item, entry: entry.fileName }
      } finally { stream.destroy() }
    }
    await assertMark(root, path, mark)
    if (!count) throw new SourceError(targetEntry ? changed : unsupported)
  } finally {
    zip.close()
  }
}

async function* exportConversations(
  root: string, path: string, mark: string, targetEntry?: string
): AsyncGenerator<{ data: Obj; revision: string; entry?: string }> {
  if (/\.zip$/i.test(path)) {
    yield* zipConversations(root, path, mark, targetEntry)
    return
  }
  await assertMark(root, path, mark)
  yield* conversations(streamFile(root, path, ENTRY_LIMIT))
  await assertMark(root, path, mark)
}

function nativeId(data: Obj): string | undefined {
  return safeId(data.conversation_id ?? data.id)
}

async function scanFile(root: AgentRoot, path: string): Promise<AgentSourceRow[]> {
  const mark = await fileMark(root.path, path)
  if (!mark) return []
  const key = root.path + '\0' + path
  const memo = cache.get(key)
  if (memo?.mark === mark) {
    cache.delete(key)
    cache.set(key, memo)
    return memo.rows
  }
  const rows: AgentSourceRow[] = []
  let recognized = 0
  for await (const { data, revision, entry } of exportConversations(root.path, path, mark)) {
    const id = nativeId(data)
    if (!id || !Object.keys(obj(data.mapping)).length) continue
    if (++recognized > MAX_CONVERSATIONS) throw new SourceError(oversized)
    if (yes(data.is_deleted) || data.deleted_at) continue
    rows.push(makeRow(root, id, {
      instance: exportInstance,
      title: cleanVisible(data.title).slice(0, 240) || id,
      startedAt: iso(data.create_time),
      updatedAt: iso(data.update_time),
      archived: yes(data.is_archived),
      hint: revision,
      locator: { path, mark, ...(entry ? { entry } : {}) },
    }))
  }
  if (!recognized) throw new SourceError(unsupported)
  cache.set(key, { mark, rows })
  while (cache.size > 16 || [...cache.values()].reduce((size, entry) => size + entry.rows.length, 0) > 70_000) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
  return rows
}

export async function scanChatgpt(root: AgentRoot): Promise<AgentSourceRow[]> {
  const stat = await safeStat(root.path)
  if (stat?.isFile()) {
    if (!/\.(?:zip|json)$/i.test(root.path)) throw new SourceError(unsupported)
    return scanFile(root, root.path)
  }
  if (!stat?.isDirectory()) return []
  const paths: string[] = []
  for await (const path of walk(root.path, root.path, 2, name => exportFiles.test(name),
    name => !name.startsWith('.') && !/^(?:media|attachments|archives?|backups?)$/i.test(name))) {
    paths.push(path)
    if (paths.length > 500) throw new SourceError(oversized)
  }
  const rows = new Map<string, AgentSourceRow>()
  let failure: unknown
  for (const path of paths.sort()) {
    try {
      for (const row of await scanFile(root, path)) {
        const previous = rows.get(row.id)
        if (!previous || (row.updatedAt ?? '') > (previous.updatedAt ?? '')) rows.set(row.id, row)
      }
    } catch (error) { failure ??= error }
  }
  if (failure && !rows.size) throw failure
  return [...rows.values()]
}

function chainNodes(data: Obj): Obj[] {
  const mapping = obj(data.mapping)
  let current = str(data.current_node)
  if (!current) {
    const parents = new Set(Object.values(mapping).map(node => obj(node).parent))
    const leaves = Object.keys(mapping).filter(key => !parents.has(key))
    if (leaves.length !== 1) throw new SourceError('会话的当前分支无法确定')
    current = leaves[0]
  }
  const ancestry: Obj[] = []
  const seen = new Set<string>()
  while (current) {
    if (seen.has(current)) throw new SourceError(unsupported)
    if (!Object.hasOwn(mapping, current)) throw new SourceError(incomplete)
    seen.add(current)
    const node = obj(mapping[current])
    ancestry.push(node)
    current = str(node.parent)
  }
  return ancestry.reverse()
}

function chatEvents(data: Obj): AgentEvent[] {
  let awaiting = false
  let active = false
  const events: AgentEvent[] = []
  for (const [index, node] of chainNodes(data).entries()) {
    const message = obj(node.message)
    const author = obj(message.author)
    const role = author.role
    const metadata = obj(message.metadata)
    if (yes(metadata.is_visually_hidden_from_conversation) || yes(metadata.is_user_system_message)
      || yes(metadata.is_system_message) || (role !== 'user' && role !== 'assistant')) continue
    if (message.channel && message.channel !== 'final') continue
    if (message.recipient && message.recipient !== 'all') continue
    const content = obj(message.content)
    if (!['text', 'multimodal_text'].includes(String(content.content_type))) continue
    const text = arr(content.parts).map(part => typeof part === 'string'
      ? cleanVisible(part)
      : obj(part).content_type === 'text' ? cleanVisible(obj(part).text) : '').filter(Boolean).join('\n')
    if (!text) continue
    if (role === 'assistant' && (message.end_turn === false
      || message.status && message.status !== 'finished_successfully')) {
      active = true
      continue
    }
    const value = event(str(message.id, node.id) ?? 'message:' + index, role, text, iso(message.create_time))
    if (!value) continue
    events.push(value)
    awaiting = role === 'user'
    active = false
  }
  if (awaiting || active) throw new SourceError(incomplete)
  return events
}

export async function readChatgpt(row: AgentSourceRow): Promise<AgentEvent[]> {
  const { root, path, mark, entry } = row.locator
  for await (const { data, revision } of exportConversations(root, path, mark, entry)) {
    if (nativeId(data) !== row.id) continue
    if (revision !== row.hint) throw new SourceError(changed)
    const result = chatEvents(data)
    await assertMark(root, path, mark)
    return result
  }
  throw new SourceError(changed)
}
