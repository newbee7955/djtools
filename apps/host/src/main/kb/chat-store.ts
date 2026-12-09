import { randomUUID } from 'node:crypto'
import { mkdir, open, readdir, readFile, rename, unlink } from 'node:fs/promises'
import path from 'node:path'
import type { KbChatMessage, KbChatScope, KbChatSession, KbChatSessionSummary } from '../../shared/kb.ts'

const CHAT_SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_TITLE_LEN = 80

/** Validate that a chat session ID is a strict UUID to prevent path traversal. */
export function assertValidChatSessionId(sessionId: string): string {
  if (typeof sessionId !== 'string' || !CHAT_SESSION_UUID_RE.test(sessionId)) {
    throw new Error('无效的对话 ID')
  }
  return sessionId
}

function sanitizeScope(scope?: KbChatScope): KbChatScope | undefined {
  if (!scope || typeof scope !== 'object') return undefined
  const space = typeof scope.space === 'string' ? scope.space.trim() : ''
  const categoryPrefix = typeof scope.categoryPrefix === 'string' ? scope.categoryPrefix.trim().replace(/^\/+|\/+$/g, '') : ''
  if (!space && !categoryPrefix) return undefined
  return {
    ...(space ? { space } : {}),
    ...(categoryPrefix ? { categoryPrefix } : {})
  }
}

function normalizeTitle(raw: string, fallback = '新对话'): string {
  const cleaned = String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TITLE_LEN)
  return cleaned || fallback
}

function isValidSessionPayload(raw: unknown): raw is KbChatSession {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const obj = raw as Record<string, unknown>
  if (typeof obj.id !== 'string' || !CHAT_SESSION_UUID_RE.test(obj.id)) return false
  if (typeof obj.title !== 'string') return false
  if (typeof obj.createdAt !== 'string' || typeof obj.updatedAt !== 'string') return false
  if (!Array.isArray(obj.messages)) return false
  return true
}

/** Strip transient base64 image previews before persisting chat history. */
function stripCitationImagePreviews(messages: KbChatMessage[]): KbChatMessage[] {
  return messages.map((message) => {
    if (!message || !Array.isArray(message.citations) || message.citations.length === 0) return message
    return {
      ...message,
      citations: message.citations.map((citation) => {
        if (!citation || citation.imageDataUrl === undefined) return citation
        const { imageDataUrl: _imageDataUrl, ...rest } = citation
        return rest
      })
    }
  })
}

async function atomicWriteJson(targetPath: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(targetPath), { recursive: true })
  const tempPath = `${targetPath}.${randomUUID()}.tmp`
  const handle = await open(tempPath, 'wx', 0o600)
  try {
    await handle.writeFile(Buffer.from(JSON.stringify(data, null, 2), 'utf8'))
    await handle.sync()
    await handle.close()
    await rename(tempPath, targetPath)
  } finally {
    await handle.close().catch(() => {})
    await unlink(tempPath).catch(() => {})
  }
}

/**
 * Persistent JSON store for multi-turn RAG chat sessions under `<rootDir>/.kb/chats/<sessionId>.json`.
 * Strictly validates UUID session IDs, performs atomic fsync+rename writes, and serializes mutations.
 */
export class KbChatStore {
  private readonly rootDir: string
  private writeQueue: Promise<unknown> = Promise.resolve()

  constructor(rootDir: string) {
    this.rootDir = rootDir
  }

  private chatsDir(): string {
    return path.join(this.rootDir, '.kb', 'chats')
  }

  private sessionPath(sessionId: string): string {
    return path.join(this.chatsDir(), `${assertValidChatSessionId(sessionId)}.json`)
  }

  private serializeWrite<T>(task: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(task, task)
    this.writeQueue = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  private async readSessionFile(filePath: string): Promise<KbChatSession | null> {
    try {
      const raw = await readFile(filePath, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (!isValidSessionPayload(parsed)) return null
      const scope = sanitizeScope(parsed.scope)
      return {
        id: parsed.id,
        title: normalizeTitle(parsed.title),
        ...(scope ? { scope } : {}),
        createdAt: parsed.createdAt,
        updatedAt: parsed.updatedAt,
        messages: parsed.messages
      }
    } catch {
      return null
    }
  }

  /** List all valid chat sessions sorted by `updatedAt DESC`, skipping corrupt JSON files gracefully. */
  public async listSessions(): Promise<KbChatSessionSummary[]> {
    let entries
    try {
      entries = await readdir(this.chatsDir(), { withFileTypes: true })
    } catch {
      return []
    }

    const summaries: KbChatSessionSummary[] = []
    for (const ent of entries) {
      if (ent.isSymbolicLink() || !ent.isFile() || !ent.name.endsWith('.json')) continue
      const stem = ent.name.slice(0, -5)
      if (!CHAT_SESSION_UUID_RE.test(stem)) continue
      const session = await this.readSessionFile(path.join(this.chatsDir(), ent.name))
      if (!session || session.id.toLowerCase() !== stem.toLowerCase()) continue
      summaries.push({
        id: session.id,
        title: session.title,
        ...(session.scope ? { scope: session.scope } : {}),
        messageCount: session.messages.length,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt
      })
    }

    summaries.sort((a, b) => {
      if (a.updatedAt !== b.updatedAt) return b.updatedAt.localeCompare(a.updatedAt)
      return b.id.localeCompare(a.id)
    })
    return summaries
  }

  /** Read a single chat session by UUID, returning `null` if missing or unreadable. */
  public async getSession(sessionId: string): Promise<KbChatSession | null> {
    const filePath = this.sessionPath(sessionId)
    return this.readSessionFile(filePath)
  }

  /** Create and atomically persist a new empty chat session. */
  public async createSession(title: string, scope?: KbChatScope): Promise<KbChatSession> {
    return this.serializeWrite(async () => {
      const now = new Date().toISOString()
      const cleanScope = sanitizeScope(scope)
      const session: KbChatSession = {
        id: randomUUID(),
        title: normalizeTitle(title),
        ...(cleanScope ? { scope: cleanScope } : {}),
        createdAt: now,
        updatedAt: now,
        messages: []
      }
      await atomicWriteJson(this.sessionPath(session.id), session)
      return session
    })
  }

  /** Atomically persist an existing or newly constructed chat session. */
  public async saveSession(session: KbChatSession): Promise<KbChatSession> {
    assertValidChatSessionId(session?.id)
    return this.serializeWrite(async () => {
      const now = new Date().toISOString()
      const cleanScope = sanitizeScope(session.scope)
      const normalized: KbChatSession = {
        id: session.id,
        title: normalizeTitle(session.title),
        ...(cleanScope ? { scope: cleanScope } : {}),
        createdAt: typeof session.createdAt === 'string' && session.createdAt ? session.createdAt : now,
        updatedAt: typeof session.updatedAt === 'string' && session.updatedAt ? session.updatedAt : now,
        messages: Array.isArray(session.messages) ? session.messages : []
      }
      await atomicWriteJson(this.sessionPath(normalized.id), {
        ...normalized,
        messages: stripCitationImagePreviews(normalized.messages)
      })
      return normalized
    })
  }

  /**
   * Atomically append messages to an existing chat session on disk, preserving any concurrent
   * rename or messages written while a stream was in flight. Returns `null` if the session no
   * longer exists on disk (never resurrects a deleted session).
   */
  public async appendMessages(
    sessionId: string,
    messages: KbChatMessage[],
    options?: { scope?: KbChatScope; fallbackTitle?: string }
  ): Promise<KbChatSession | null> {
    const validId = assertValidChatSessionId(sessionId)
    return this.serializeWrite(async () => {
      const filePath = this.sessionPath(validId)
      const existing = await this.readSessionFile(filePath)
      if (!existing) {
        return null
      }
      const nextScope =
        options && Object.prototype.hasOwnProperty.call(options, 'scope')
          ? sanitizeScope(options.scope)
          : existing.scope
      const nextTitle = existing.title || normalizeTitle(options?.fallbackTitle ?? '')
      const next: KbChatSession = {
        id: existing.id,
        title: nextTitle,
        ...(nextScope ? { scope: nextScope } : {}),
        createdAt: existing.createdAt,
        updatedAt: new Date().toISOString(),
        messages: [...existing.messages, ...(Array.isArray(messages) ? messages : [])]
      }
      await atomicWriteJson(filePath, {
        ...next,
        messages: stripCitationImagePreviews(next.messages)
      })
      return next
    })
  }

  /** Rename an existing chat session atomically and bump its `updatedAt` timestamp. */
  public async renameSession(sessionId: string, title: string): Promise<KbChatSession> {
    const validId = assertValidChatSessionId(sessionId)
    const trimmedTitle = String(title ?? '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_TITLE_LEN)
    if (!trimmedTitle) {
      throw new Error('对话标题不能为空')
    }
    return this.serializeWrite(async () => {
      const filePath = this.sessionPath(validId)
      const existing = await this.readSessionFile(filePath)
      if (!existing) {
        throw new Error('未找到该对话')
      }
      const next: KbChatSession = {
        ...existing,
        title: trimmedTitle,
        updatedAt: new Date().toISOString()
      }
      await atomicWriteJson(filePath, next)
      return next
    })
  }

  /** Delete a chat session file by UUID, returning `false` if it did not exist. */
  public async deleteSession(sessionId: string): Promise<boolean> {
    const filePath = this.sessionPath(sessionId)
    return this.serializeWrite(async () => {
      try {
        await unlink(filePath)
        return true
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          return false
        }
        throw err
      }
    })
  }
}
