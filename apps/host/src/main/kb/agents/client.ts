import { createHash } from 'node:crypto'
import { Worker } from 'node:worker_threads'
import type { KbAgentApi, KbAgentKind, KbAgentProgress, KbAgentSnapshot } from '@doujiao/plugin-sdk'
import { mapAgentSummarizeError } from './summarize.ts'

type Operations = Omit<KbAgentApi, 'chooseRoot' | 'onProgress'> & {
  root(kind: KbAgentKind, path: string | null): Promise<KbAgentSnapshot>
}
export type AgentRequest = {
  [K in keyof Operations]: { id: number; op: K; args: Parameters<Operations[K]> }
}[keyof Operations]
export type AgentWorkerMessage =
  | { type: 'result'; id: number; value?: unknown; error?: string }
  | { type: 'progress'; event: KbAgentProgress }
  | { type: 'index'; path: string }
  | { type: 'summarize'; id: number; prompt: string }

interface Options {
  rootDir: string
  storageDir: string
  workerPath: string
  progress(event: KbAgentProgress): void
  changed(path: string): void
  model?(): string | undefined
  modelIdentity?(): string | undefined
  authorizeModel(): Promise<boolean>
  summarize(prompt: string, signal: AbortSignal, received: (characters: number) => void): Promise<string>
}

interface Pending {
  resolve(value: unknown): void
  reject(error: Error): void
}

/** The renderer cannot supply paths, SQL, evidence, model credentials or conversation bodies. */
export class AgentClient {
  private readonly options: Options
  private worker?: Worker
  private id = 0
  private pending = new Map<number, Pending>()
  private modelCall?: AbortController
  private approved?: { id: number; token: string }

  constructor(options: Options) {
    this.options = options
  }

  get busy(): boolean { return this.pending.size > 0 }

  private modelToken(): string | undefined {
    const identity = this.options.modelIdentity?.()
    return identity && this.options.model?.() ? createHash('sha256').update(identity).digest('hex') : undefined
  }

  private start(): Worker {
    const { rootDir, storageDir, workerPath } = this.options
    const worker = new Worker(workerPath, { workerData: { rootDir, storageDir } })
    this.worker = worker
    const failed = () => {
      if (this.worker !== worker) return
      this.worker = undefined
      this.abortPending()
    }
    worker.once('error', failed)
    worker.once('exit', failed)
    let current: KbAgentProgress | undefined
    worker.on('message', (msg: AgentWorkerMessage) => {
      if (this.worker !== worker) return
      if (msg.type === 'progress') {
        current = msg.event
        return this.options.progress(msg.event)
      }
      if (msg.type === 'index') return this.options.changed(msg.path)
      if (msg.type === 'summarize') {
        const call = new AbortController()
        this.modelCall = call
        const reply = (answer?: string, error?: string) => {
          if (this.worker === worker) worker.postMessage({ reply: msg.id, answer, error })
          if (this.modelCall === call) this.modelCall = undefined
        }
        const approval = this.approved
        if (!approval || approval.token !== this.modelToken()) return reply()
        // Host consent may show a native dialog. The user can switch models or stop the batch while it is open.
        void this.options.authorizeModel().then(allowed => {
          if (!allowed || call.signal.aborted || this.approved !== approval || approval.token !== this.modelToken()) {
            if (this.approved === approval) this.approved = undefined
            return undefined
          }
          const stage = current
          let lastUpdate = 0
          return this.options.summarize(msg.prompt, call.signal, receivedChars => {
            if (stage?.action !== 'parse' || this.modelCall !== call || call.signal.aborted) return
            const now = Date.now()
            if (now - lastUpdate < 250) return
            lastUpdate = now
            this.options.progress({ ...stage, receivedChars })
          })
        }).then(
          (answer) => reply(answer),
          (err) => reply(undefined, mapAgentSummarizeError(err))
        )
        return
      }
      const pending = this.pending.get(msg.id)
      if (!pending) return
      this.pending.delete(msg.id)
      if (this.approved?.id === msg.id) this.approved = undefined
      if (msg.error) pending.reject(new Error(msg.error))
      else {
        if (msg.value && typeof msg.value === 'object' && 'tasks' in msg.value) {
          Object.assign(msg.value, { model: this.options.model?.(), modelToken: this.modelToken() })
        }
        pending.resolve(msg.value)
      }
    })
    return worker
  }

  request<K extends keyof Operations>(op: K, ...args: Parameters<Operations[K]>): Promise<Awaited<ReturnType<Operations[K]>>> {
    if (op === 'cancel') {
      this.approved = undefined
      this.modelCall?.abort()
    }
    const worker = this.worker ?? this.start()
    const id = ++this.id
    if (op === 'parse' && args[1] === 'ai') {
      const token = args[2]
      if (this.approved || !token || token !== this.modelToken()) {
        return Promise.reject(Error('模型配置已变化或正在解析，请刷新后重新确认'))
      }
      // A simultaneous list request must never renew consent for the batch in progress.
      this.approved = { id, token }
    }
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: value => resolve(value as Awaited<ReturnType<Operations[K]>>), reject })
      worker.postMessage({ op, args, id })
    })
  }

  private abortPending(): void {
    this.approved = undefined
    this.modelCall?.abort()
    for (const p of this.pending.values()) p.reject(Error('AI 会话后台已停止，请重新扫描'))
    this.pending.clear()
  }

  async close(): Promise<void> {
    const worker = this.worker
    this.worker = undefined
    this.abortPending()
    if (worker) await worker.terminate()
  }
}
