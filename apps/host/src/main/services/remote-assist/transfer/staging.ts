import { lstatSync, mkdirSync, mkdtempSync, realpathSync, type BigIntStats } from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'

interface OwnedDirectory { path: string; identity: BigIntStats }

function allocateDirectory(parent: string, prefix: string): OwnedDirectory {
  const created = mkdtempSync(path.join(parent, prefix))
  return { path: created, identity: lstatSync(created, { bigint: true }) }
}

function stillOwns(entry: OwnedDirectory, parent: string): boolean {
  try {
    const info = lstatSync(entry.path, { bigint: true })
    return info.isDirectory() && info.dev === entry.identity.dev && info.ino === entry.identity.ino
      && path.dirname(realpathSync.native(entry.path)) === parent
  } catch { return false }
}

/** External session and transfer IDs are never interpreted as filesystem names. */
export class TransferStaging {
  private readonly base: string
  private session?: OwnedDirectory
  private jobs = new Map<string, OwnedDirectory>()
  private closed = false

  constructor(base: string) { this.base = path.resolve(base) }

  allocate(): string {
    if (this.closed) throw new Error('传输会话已关闭')
    mkdirSync(this.base, { recursive: true })
    if (lstatSync(this.base).isSymbolicLink()) throw new Error('无效的暂存目录')
    const base = realpathSync.native(this.base)
    this.session ??= allocateDirectory(base, 'session-')
    if (!stillOwns(this.session, base)) throw new Error('会话暂存目录已变更')
    const job = allocateDirectory(this.session.path, 'item-')
    this.jobs.set(job.path, job)
    return job.path
  }

  async release(target: string): Promise<void> {
    const job = this.jobs.get(target)
    if (!job || !this.session || !stillOwns(job, this.session.path)) return
    this.jobs.delete(target)
    await rm(job.path, { recursive: true, force: true })
  }

  async close(): Promise<void> {
    this.closed = true
    const session = this.session
    if (!session) return
    try {
      if (stillOwns(session, realpathSync.native(this.base))) {
        await rm(session.path, { recursive: true, force: true })
      }
    } finally {
      this.jobs.clear()
      this.session = undefined
    }
  }
}
