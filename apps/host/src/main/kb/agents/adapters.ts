import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { AgentEvent, AgentRoot, AgentSourceRow } from './adapter-types.ts'
import { scanAntigravity, readAntigravity } from './adapters/antigravity.ts'
import { scanChatgpt, readChatgpt } from './adapters/chatgpt.ts'
import { scanClaude, readClaude } from './adapters/claude-code.ts'
import { scanCodex, readCodex } from './adapters/codex.ts'
import { scanZcode, readZcode } from './adapters/zcode.ts'
import { incomplete, oversized, safeStat, SourceError, unsupported } from './adapters/common.ts'

const kinds = {
  codex: { scan: scanCodex, read: readCodex },
  zcode: { scan: scanZcode, read: readZcode },
  antigravity: { scan: scanAntigravity, read: readAntigravity },
  'claude-code': { scan: scanClaude, read: readClaude },
  chatgpt: { scan: scanChatgpt, read: readChatgpt },
}

export function defaultAgentRoots(): AgentRoot[] {
  const user = homedir()
  return [
    { kind: 'codex', path: resolve(process.env.CODEX_HOME || join(user, '.codex')) },
    { kind: 'zcode', path: join(user, '.zcode') },
    ...['antigravity', 'antigravity-cli', 'antigravity-ide'].map(path => ({ kind: 'antigravity' as const, path: join(user, '.gemini', path) })),
    { kind: 'claude-code', path: resolve(process.env.CLAUDE_CONFIG_DIR || join(user, '.claude')) },
  ]
}

function publicError(error: unknown): SourceError {
  if (error instanceof SourceError) return error
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (code === 'EACCES' || code === 'EPERM') return new SourceError('没有读取会话来源的权限')
  if (code === 'EBUSY' || code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED'
    || [5, 6, 8].includes(Number((error as { errcode?: number } | null)?.errcode) & 255)) {
    return new SourceError('会话来源正被客户端占用，请稍后刷新')
  }
  return new SourceError(unsupported)
}

export async function scanAgentRoot(input: AgentRoot): Promise<AgentSourceRow[]> {
  if (!input.path) return []
  const root = { ...input, path: resolve(input.path) }
  try {
    const stat = await safeStat(root.path)
    if (!stat || (root.kind !== 'chatgpt' && !stat.isDirectory())) return []
    if (!Object.hasOwn(kinds, root.kind)) throw new SourceError(unsupported)
    const rows = await kinds[root.kind].scan(root)
    return rows.sort((a, b) => (b.updatedAt ?? b.startedAt ?? '').localeCompare(a.updatedAt ?? a.startedAt ?? '') || a.id.localeCompare(b.id))
  } catch (error) { throw publicError(error) }
}

export async function readAgentSession(row: AgentSourceRow): Promise<AgentEvent[]> {
  if (!Object.hasOwn(kinds, row.kind)) throw new SourceError(unsupported)
  if (row.unavailable) throw new SourceError(row.unavailable)
  try {
    const events = await kinds[row.kind].read(row)
    if (events.length > 50_000 || events.reduce((size, value) => size + value.text.length, 0) > 8 * 1024 * 1024) {
      throw new SourceError(oversized)
    }
    if (!events.length) throw new SourceError(incomplete)
    return events
  } catch (error) { throw publicError(error) }
}
