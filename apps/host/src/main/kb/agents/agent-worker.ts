import { parentPort, workerData } from 'node:worker_threads'
import { existsSync, watch, type FSWatcher } from 'node:fs'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import type { KbAgentKind, KbAgentSettings, KbAgentSnapshot } from '@doujiao/plugin-sdk'
import { isKbAgentKind } from '../../../shared/kb.ts'
import type { AgentRequest, AgentWorkerMessage } from './client.ts'
import { defaultAgentRoots, readAgentSession, scanAgentRoot } from './adapters.ts'
import type { AgentRoot, AgentSourceRow } from './adapter-types.ts'
import { AgentSessionService } from './session-service.ts'
import { publishAgentClaim, suspendAgentEntries } from './publication.ts'

const port = parentPort!
const { rootDir, storageDir } = workerData as { rootDir: string; storageDir: string }
const send = (message: AgentWorkerMessage) => port.postMessage(message)
const sourceFile = join(storageDir, 'sources.json')
interface Settings extends KbAgentSettings { overrides: Partial<Record<KbAgentKind, string>> }
let settings: Settings = { enabled: [], autoScan: true, overrides: {} }
let warnings: string[] = []
let lastScan: string | undefined
let initialized = false
let busy = false
let cancelled = false
let modelId = 0
let modelReply: ((answer?: string, error?: string) => void) | undefined

const service = new AgentSessionService(join(storageDir, 'sessions.sqlite'), {
  read: readAgentSession,
  summarize: prompt => new Promise<string>((resolve, reject) => {
    if (cancelled) return reject(Error('已停止解析'))
    modelReply = (answer, error) => {
      modelReply = undefined
      if (!answer || cancelled) reject(Error(cancelled ? '已停止解析' : error || 'AI 摘要失败或已取消，请检查模型设置'))
      else resolve(answer)
    }
    send({ type: 'summarize', id: ++modelId, prompt })
  }),
  async publish(task, claim, privacy, previous) {
    const path = await publishAgentClaim(rootDir, task, claim, privacy, previous)
    for (const updated of [path, ...previous]) send({type: 'index', path: updated})
    return path
  },
  async suspend(paths) {
    await suspendAgentEntries(rootDir, paths)
    for (const path of paths) send({ type: 'index', path })
  }
})

function roots(): AgentRoot[] {
  const defaults = defaultAgentRoots()
  return settings.enabled.flatMap(kind => {
    const path = settings.overrides[kind]
    return path ? [{ kind, path }] : defaults.filter(r => r.kind === kind && existsSync(r.path))
  })
}

function snapshot(): KbAgentSnapshot {
  return {
    enabled: settings.enabled, autoScan: settings.autoScan, warnings, lastScan,
    roots: roots().map(({kind, path}) => ({kind, name: basename(path)})),
    tasks: service.list().filter(task => settings.enabled.includes(task.kind))
  }
}

async function scan(): Promise<void> {
  const list = roots()
  const rows: AgentSourceRow[] = []
  warnings = []
  for (let i = 0; i < list.length; i++) {
    if (cancelled) return
    const root = list[i]
    send({ type: 'progress', event: {action: 'scan', done: i, total: list.length} })
    try {
      const result = await scanAgentRoot(root)
      for (const row of result) rows.push(row)
    } catch {
      warnings.push(root.kind + ' 扫描失败。请检查来源目录、文件权限或客户端版本。')
    }
  }
  if (cancelled) return
  for (const kind of settings.enabled) {
    if (!list.some(r => r.kind === kind)) warnings.push(kind + ' 未找到可用目录，请选择来源。')
  }
  service.discover(rows)
  lastScan = new Date().toISOString()
  send({ type: 'progress', event: { action: 'scan', done: list.length, total: list.length } })
}

let timer: NodeJS.Timeout | undefined
let debounce: NodeJS.Timeout | undefined
const watchers: FSWatcher[] = []
function refreshInBackground() {
  if (busy || !settings.autoScan || !settings.enabled.length) return
  busy = true
  cancelled = false
  void scan().catch(() => { warnings = ['后台核对失败，请手动刷新'] }).finally(() => { busy = false })
}

function observeSources() {
  clearInterval(timer)
  clearTimeout(debounce)
  for (const watcher of watchers.splice(0)) watcher.close()
  if (!settings.autoScan || !settings.enabled.length) return
  // Avoid recursive watches in CODEX_HOME (worktrees, credentials, caches) and arbitrary export directories.
  timer = setInterval(refreshInBackground, 180_000)
  for (const {kind, path} of roots()) {
    const folders = kind === 'codex' ? ['.', 'sessions','archived_sessions'] :
      kind === 'zcode' ? ['cli/db', 'v2'] : kind === 'claude-code' ? ['projects'] :
      kind === 'antigravity' ? ['.', 'brain'] : ['.']
    for (const name of folders) {
      try {
        const watcher = watch(join(path, name), {recursive: ['sessions','projects','brain'].includes(name)}, (_, file) => {
          if (file && !/\.(?:db|sqlite)(?:-wal)?$|\.(?:jsonl|zst|json|zip)$/i.test(file)) return
          clearTimeout(debounce)
          debounce = setTimeout(refreshInBackground, 2500)
        })
        watcher.on('error', () => watcher.close())
        watchers.push(watcher)
      } catch { /* A periodic metadata check covers missing folders and unsupported watchers. */ }
    }
  }
}

async function configure(next: Settings) {
  await writeFile(sourceFile + '.tmp', JSON.stringify(next), { mode: 0o600 })
  await rename(sourceFile + '.tmp', sourceFile)
  settings = next
  observeSources()
  await scan()
  return snapshot()
}

async function initialize() {
  if (initialized) return
  if (existsSync(sourceFile)) {
    const saved: Settings = JSON.parse(await readFile(sourceFile, 'utf8'))
    if (!Array.isArray(saved.enabled) || !saved.enabled.every(isKbAgentKind) ||
        typeof saved.autoScan !== 'boolean' || !saved.overrides ||
        Object.entries(saved.overrides).some(([kind,path]) => !isKbAgentKind(kind) || !isAbsolute(path))) {
      throw Error('会话来源设置无效')
    }
    settings = saved
  }
  observeSources()
  initialized = true
}

async function execute(req: AgentRequest) {
  await initialize()
  if (req.op === 'settings') return configure({ ...settings, ...req.args[0] })
  if (req.op === 'root') {
    const [kind, path] = req.args
    const overrides = { ...settings.overrides }
    if (path) overrides[kind] = path
    else delete overrides[kind]
    const enabled = new Set(settings.enabled)
    if (path) enabled.add(kind)
    else if (kind === 'chatgpt') enabled.delete(kind)
    return configure({ ...settings, overrides, enabled: [...enabled] })
  }
  if (req.op === 'list') {
    if (!lastScan && settings.autoScan && settings.enabled.length) await scan()
    return snapshot()
  }
  if (req.op === 'review') return service.review(req.args[0])
  if (req.op === 'ignore') {
    for (const ref of req.args[0]) service.ignore(ref,req.args[1])
    return snapshot()
  }
  if (req.op === 'parse') send({ type:'progress', event:{action:'parse', done:0, total:req.args[0].length, stage:'prepare'} })
  await scan()
  if (req.op === 'undo') {
    if (!cancelled) await service.undo(req.args[0])
    return snapshot()
  }
  if (req.op === 'parse' || req.op === 'publish') {
    const total = req.args[0].length
    let done = 0
    for (let i = 0; i < total && !cancelled; i++) {
      const item = req.args[0][i]
      send({ type: 'progress', event: { action: req.op, key: item.key, done, total } })
      try {
        if (req.op === 'parse') await service.parse(item, req.args[1], detail => {
          send({type: 'progress', event: {action: 'parse', done, total, key: item.key, ...detail}})
        }, () => cancelled)
        else await service.publish(item, req.args[0][i].claimIds, req.args[1])
      } catch (e) {
        // Service messages are deliberately free of raw source text and storage paths.
        const message = e instanceof Error && /^[\u4e00-\u9fffA-Z]/.test(e.message) && !/[\\/:]/.test(e.message)
          ? e.message.slice(0,120) : '处理失败，请重新核对来源'
        warnings.push('第 ' + (i+1) + ' 项 · ' + message)
      }
      done++
    }
    send({ type: 'progress', event: { action: req.op, done, total, stage: 'complete' } })
  }
  if (cancelled) warnings.push('已停止，未处理项会保留在列表中。')
  return snapshot()
}

port.on('message', (req: AgentRequest | { reply: number; answer?: string; error?: string }) => {
  if ('reply' in req) {
    if (req.reply === modelId) modelReply?.(req.answer, req.error)
    return
  }
  const id = req.id
  if (req.op === 'cancel') {
    cancelled = true
    modelReply?.()
    send({ type: 'result', id })
    return
  }
  if (busy) {
    if (req.op === 'list') send({ type:'result', id, value:snapshot() })
    else send({ type: 'result', id, error: '有会话任务正在运行，请完成后再试' })
    return
  }
  busy = true
  cancelled = false
  void execute(req).then(
    value => send({ type: 'result', id, value }),
    () => send({ type: 'result', id, error: '该会话版本不可用或处理失败，请刷新列表后重试' })
  ).finally(() => { busy = false })
})
