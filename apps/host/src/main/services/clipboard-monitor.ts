import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import type { ChangeMonitor, ClipboardChange } from './clipboard-history.ts'

export function watchClipboard(
  executable: string, withApplications: boolean, changed: (change: ClipboardChange) => Promise<void>, failed: () => void
): ChangeMonitor {
  const child = spawn(executable, withApplications ? ['--applications'] : [], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  const lines = createInterface({ input: child.stdout })
  const pending = new Map<number, (value: number) => void>()
  let stopped = false, next = 0
  function stop() {
    if (stopped) return
    stopped = true
    child.stdin.end()
    lines.close()
    if (child.exitCode === null) child.kill()
    for (const resolve of pending.values()) resolve(-1)
    pending.clear()
  }
  function lost() { if (!stopped) { stop(); failed() } }
  child.on('error', lost)
  child.on('exit', lost)
  child.stdin.on('error', lost)
  lines.on('line', line => {
    const [type, a, b = '', c = ''] = line.split(' ')
    if (type === 'current') pending.get(Number(a))?.(Number(b))
    if (type === 'change') {
      void changed({ sequence: Number(a), foreground: Buffer.from(b, 'hex').toString('utf8'), owner: Buffer.from(c, 'hex').toString('utf8') })
        .catch(() => console.warn('[剪贴板] 本次变更未保存'))
    }
  })
  return {
stop, current(sequence) {
      if (stopped) return Promise.resolve(false)
      const id = ++next
      return new Promise<boolean>(resolve => {
        const finish = (value: number) => { clearTimeout(timer); pending.delete(id); resolve(value === sequence) }
        const timer = setTimeout(() => finish(-1), 1000)
        pending.set(id, finish)
        child.stdin.write(String(id) + '\n', error => { if (error) finish(-1) })
      })
    }
}
}
