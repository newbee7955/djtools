import { createHash } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import { lstat, open, opendir } from 'node:fs/promises'
import { basename, isAbsolute, join, parse, relative, resolve, sep, win32 } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Readable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createZstdDecompress } from 'node:zlib'
import type { AgentEvent, AgentRoot, AgentSourceRow } from '../adapter-types.ts'

export type Obj = Record<string, unknown>
export const MiB = 1024 * 1024
export const changed = '会话来源已变化，请刷新任务后重试'
export const incomplete = '会话正文不完整或仍在写入，请稍后刷新'
export const missingReply = '正文缺少最后一轮的最终答复，已跳过。来源补齐后重新扫描即可处理。'
export const indexOnly = '仅索引，找不到可读取的会话正文'
export const oversized = '会话来源超过读取上限'
export const unsupported = '会话来源格式不受支持或已损坏'

export class SourceError extends Error {}

export function obj(value: unknown): Obj {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Obj : {}
}

export function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

export function str(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === 'string' && value.length > 0)
}

export function num(value: unknown): number | undefined {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(value))) return undefined
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}

export function yes(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 'true'
}

export function iso(value: unknown, unit: 's' | 'ms' = 's'): string | undefined {
  const n = num(value)
  const date = n !== undefined ? new Date(unit === 's' && Math.abs(n) < 100_000_000_000 ? n * 1000 : n)
    : typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value) ? new Date(value) : undefined
  return date && Number.isFinite(date.valueOf()) ? date.toISOString() : undefined
}

export function digest(parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)
}

export function makeRow(root: AgentRoot, id: string, fields: Partial<AgentSourceRow>): AgentSourceRow {
  return {
    kind: root.kind,
    id,
    instance: digest([root.kind, process.platform === 'win32' ? root.path.toLowerCase() : root.path]),
    title: id,
    hint: '',
    ...fields,
    locator: { ...fields.locator, root: root.path },
  }
}

export function project(value: unknown): string | undefined {
  const path = str(value)?.replace(/[\\/]+$/, '')
  return path?.split(/[\\/]/).pop()?.slice(0, 180) || undefined
}

export function absoluteProject(value: unknown): { projectPath: string } | Record<string, never> {
  let path = str(value)
  if (path && /^file:/i.test(path)) {
    try {
      const uri = new URL(path)
      if (uri.search || uri.hash) return {}
      path = fileURLToPath(uri, { windows: !!uri.hostname || /^\/[a-z](?::|%3a)\//i.test(uri.pathname) })
    } catch { return {} }
  }
  if (!path || /[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/.test(path)) return {}
  path = path.replace(/^\\\\\?\\(?=[a-z]:)/i,'')
  if (/^(?:[a-z]:[\\/]|\\\\[^?.])/i.test(path)) {
    return { projectPath: win32.normalize(path).replace(/^[a-z]:/i, drive => drive.toUpperCase()) }
  }
  return isAbsolute(path) ? { projectPath: resolve(path) } : {}
}

export function safeId(value: unknown): string | undefined {
  const id = str(value)
  return id && /^[A-Za-z0-9_-]{1,200}$/.test(id) ? id : undefined
}

export function status(value: unknown): AgentEvent['status'] {
  const normalized = str(value)?.toLowerCase()
  if (normalized && ['completed', 'success', 'succeeded', 'ok', 'done', 'finished'].includes(normalized)) return 'ok'
  if (normalized && ['failed', 'failure', 'error', 'cancelled', 'canceled', 'aborted', 'rejected', 'denied'].includes(normalized)) return 'failed'
  return 'unknown'
}

export function parseObj(value: unknown, message = incomplete): Obj {
  if (value !== null && typeof value === 'object') return obj(value)
  if (typeof value !== 'string' || !value.length) throw new SourceError(message)
  try {
    const parsed: unknown = JSON.parse(value)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error()
    return obj(parsed)
  } catch {
    throw new SourceError(message)
  }
}

function within(root: string, path: string): boolean {
  const rel = relative(root, path)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}

/** Validate the authorized path and all existing components before opening it. */
export async function safeStat(root: string, path = root): Promise<Stats | undefined> {
  const target = resolve(path)
  if (!within(resolve(root), target)) throw new SourceError('会话来源路径越界')
  const base = parse(target).root
  let current = base
  let result: Stats | undefined
  try {
    for (const part of target.slice(base.length).split(sep).filter(Boolean)) {
      if (process.platform === 'win32' && /[:\u0000-\u001f]|[ .]$/.test(part)) throw new SourceError('会话来源路径无效')
      current = join(current, part)
      result = await lstat(current)
      if (result.isSymbolicLink()) throw new SourceError('会话来源含符号链接或目录联接')
    }
    return result ?? await lstat(base)
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined
    throw error
  }
}

export async function fileMark(root: string, path: string): Promise<string | undefined> {
  const info = await safeStat(root, path)
  return info?.isFile() ? infoMark(info) : undefined
}

function infoMark(info: Stats): string {
  return [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(':')
}

export async function assertMark(root: string, path: string, expected: string): Promise<void> {
  if (await fileMark(root, path) !== expected) throw new SourceError(changed)
}

export async function* walk(
  root: string,
  path: string,
  depth: number,
  accept: (name: string) => boolean,
  descend: (name: string) => boolean = name => !name.startsWith('.')
): AsyncGenerator<string> {
  const state = { entries: 0 }
  async function* visit(dir: string, remaining: number): AsyncGenerator<string> {
    if (!(await safeStat(root, dir))?.isDirectory()) return
    const entries = await opendir(dir)
    for await (const entry of entries) {
      if (++state.entries > 60_000) throw new SourceError(oversized)
      const next = join(dir, entry.name)
      if (entry.isDirectory() && remaining > 0 && descend(entry.name)) yield* visit(next, remaining - 1)
      else if (entry.isFile() && accept(entry.name)) yield next
    }
  }
  yield* visit(path, depth)
}

export async function* streamFile(root: string, path: string, limit: number, compressed = false): AsyncGenerator<Buffer> {
  const original = await safeStat(root, path)
  if (!original?.isFile()) throw new SourceError(indexOnly)
  if (original.size > limit) throw new SourceError(oversized)
  const handle = await open(path, constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW))
  let stream: Readable | undefined
  let source: Readable | undefined
  try {
    if (infoMark(await handle.stat()) !== infoMark(original)) throw new SourceError(changed)
    source = handle.createReadStream({ autoClose: false })
    if (compressed) {
      const decoder = createZstdDecompress()
      source.once('error', error => decoder.destroy(error))
      stream = source.pipe(decoder)
    } else stream = source
    yield* boundedBytes(stream, limit)
    await assertMark(root, path, infoMark(original))
  } finally {
    stream?.destroy()
    source?.destroy()
    await handle.close()
  }
}

export async function* boundedBytes(stream: AsyncIterable<Buffer>, limit: number): AsyncGenerator<Buffer> {
  let total = 0
  const deadline = Date.now() + 60_000
  for await (const chunk of stream) {
    total += chunk.length
    if (total > limit) throw new SourceError(oversized)
    if (Date.now() > deadline) throw new SourceError('会话来源读取超时')
    yield chunk
  }
}

export async function* lines(chunks: AsyncIterable<Buffer>, maxLineBytes = 12 * MiB): AsyncGenerator<string> {
  let pending: Buffer[] = []
  let length = 0
  for await (const chunk of chunks) {
    let offset = 0
    while (offset < chunk.length) {
      const end = chunk.indexOf(10, offset)
      const slice = chunk.subarray(offset, end < 0 ? chunk.length : end)
      length += slice.length
      if (length > maxLineBytes) throw new SourceError(oversized)
      pending.push(slice)
      if (end < 0) break
      yield Buffer.concat(pending, length).toString('utf8').trim()
      pending = []
      length = 0
      offset = end + 1
    }
  }
  if (length) yield Buffer.concat(pending, length).toString('utf8').trim()
}

export async function* jsonLines(root: string, path: string, compressed = false): AsyncGenerator<Obj> {
  let count = 0
  for await (const line of lines(streamFile(root, path, 160 * MiB, compressed))) {
    if (!line) continue
    if (++count > 150_000) throw new SourceError(oversized)
    yield parseObj(line)
  }
}

export function tableColumns(db: DatabaseSync, table: string): Set<string> {
  return new Set(db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map(row => String(row.name)))
}

export function selectColumns(columns: Set<string>, names: string[], alias?: string): string {
  return names.filter(name => columns.has(name)).map(name => (alias ? alias + '.' : '') + '"' + name + '"').join(', ')
}

export function existingColumn(columns: Set<string>, ...names: string[]): string | undefined {
  return names.find(name => columns.has(name))
}

export function coveringIndex(db: DatabaseSync, table: string, first: string, timestamps: string[]): { name: string; fields: string[] } | undefined {
  let best: { name: string; fields: string[] } | undefined
  for (const { name, partial } of db.prepare('SELECT name, partial FROM pragma_index_list(?)').iterate(table)) {
    if (typeof name !== 'string' || !/^[a-z0-9_]+$/i.test(name) || partial) continue
    const keys = db.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno').all(name).map(column => column.name)
    if (keys[0] !== first) continue
    const fields = timestamps.filter(column => keys.includes(column))
    if (!best || fields.length > best.fields.length) best = { name, fields }
  }
  return best
}

export async function readDb<T>(root: string, path: string, query: (db: DatabaseSync) => T): Promise<T | undefined> {
  const source = await safeStat(root, path)
  if (!source?.isFile()) return undefined
  if (source.size > 8 * 1024 * MiB) throw new SourceError(oversized)
  const sidecars = await Promise.all(['-wal', '-shm', '-journal'].map(suffix => safeStat(root, path + suffix)))
  for (const sidecar of sidecars) {
    if (sidecar && !sidecar.isFile()) throw new SourceError(unsupported)
    if ((sidecar?.size ?? 0) > 1024 * MiB) throw new SourceError(oversized)
  }
  const [wal, shm, journal] = sidecars
  // SQLite's normal read-only handle still creates missing WAL sidecars. An
  // immutable URI serves a closed/checkpointed DB without touching its directory.
  if (!!wal !== !!shm) throw new SourceError('会话来源数据库等待客户端完成恢复，请稍后刷新')
  const immutable = !wal && !shm && !journal
  const uri = pathToFileURL(path)
  if (immutable) uri.searchParams.set('immutable', '1')
  const db = new DatabaseSync(uri.href, { readOnly: true })
  let result: T
  try {
    db.exec('PRAGMA query_only = 1; PRAGMA trusted_schema = OFF; PRAGMA busy_timeout = 1000; BEGIN')
    result = query(db)
  } finally {
    db.close()
  }
  if (immutable) {
    await assertMark(root, path, infoMark(source))
    const appeared = await Promise.all(['-wal', '-shm', '-journal'].map(suffix => safeStat(root, path + suffix)))
    if (appeared.some(Boolean)) throw new SourceError(changed)
  }
  return result
}

export function cleanVisible(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value
    .replace(/<(system-reminder|system_prompt|thinking|analysis|command-name|command-message|command-args|local-command-caveat|local-command-stdout|local-command-stderr|environment_context|instructions|skills_instructions|permissions instructions|app-context|collaboration_mode|developer_message)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>[\s\S]*$/i, '$1')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
}

export function visibleText(value: unknown): string {
  if (typeof value === 'string') return cleanVisible(value)
  return cleanVisible(arr(value).map(raw => {
    const block = obj(raw)
    if (!['text', 'input_text', 'output_text'].includes(String(block.type))) return ''
    if (yes(block.synthetic) || yes(block.hidden) || yes(block.thought)) return ''
    return typeof block.text === 'string' ? block.text : ''
  }).filter(Boolean).join('\n'))
}

export function event(id: string, role: AgentEvent['role'], text: string, at?: string): AgentEvent | undefined {
  if (!text) return undefined
  if (text.length > 500_000) throw new SourceError(oversized)
  return { id, role, text, ...(at ? { at } : {}) }
}

function testSummary(output: unknown): string[] {
  if (typeof output !== 'string') return []
  const results = new Set<string>()
  const tail = output.slice(-64 * 1024).replace(/\x1b\[[\d;]*[A-Za-z]/g, '')
  for (const raw of tail.split(/\r?\n/)) {
    const line = raw.trim()
    const counts = line.match(/(?:\b\d{1,7}\s+(?:tests?\s+)?(?:failed|passed|skipped|errors?|pending|warnings?|passing|failing)\b)/gi)
    if (counts && (/^(?:[=\- ]|tests?:|test suites:|tests run:|\d)/i.test(line) || /^tests?\b/i.test(line))) {
      results.add(counts.join(', '))
    }
    const labeled = /^(?:ℹ|#)\s+(pass|fail|skipped|cancelled)\s+(\d{1,7})$/i.exec(line)
    if (labeled) results.add(labeled[1] + ' ' + labeled[2])
    const failure = /^(?:FAIL(?:ED)?|NOT OK)\s+([A-Za-z0-9_.$:/#@[\]-]{1,120})(?=\s|$)/i.exec(line)
    if (failure && !/^(?:to|error|because|due|with|at|the|test)$/i.test(failure[1])) results.add('FAILED ' + failure[1])
    if (results.size >= 6) break
  }
  return [...results]
}

export function toolEvent(
  id: string, output: unknown, outcome: AgentEvent['status'], exitCode?: unknown, at?: string
): AgentEvent | undefined {
  const code = num(exitCode)
  const validCode = code !== undefined && Number.isSafeInteger(code) && Math.abs(code) <= 2_147_483_647
  const summary = testSummary(output)
  if (validCode) summary.unshift('退出码 ' + code)
  if (!summary.length && outcome !== 'failed') return undefined
  const text = summary.join('\n') || '工具返回失败'
  return { id, role: 'tool', text, status: validCode && code !== 0 ? 'failed' : outcome ?? 'unknown', ...(at ? { at } : {}) }
}

export function fileSessionId(path: string): string | undefined {
  return safeId(basename(path).replace(/\.(?:jsonl|json)(?:\.(?:zst|zstd))?$/i, ''))
}
