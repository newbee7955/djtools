import { app } from 'electron'
import { spawn } from 'node:child_process'
import { createWriteStream, existsSync } from 'node:fs'
import { mkdir, rename, stat, unlink } from 'node:fs/promises'
import path from 'node:path'
import { safeFetch } from '../assistant/safety/net-guard.ts'
import {
  buildSanitizedChildEnv,
  decodeOutputBytes,
  killWindowsProcessTree
} from '../assistant/safety/shell-executor.ts'

const YTDLP_RELEASE_URL_WIN32 = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe'
const YTDLP_RELEASE_URL_UNIX = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp'

function probeCommand(cmd: string, args: string[], timeoutMs = 4000): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve) => {
    let settled = false
    const done = (code: number | null, stdout: string) => {
      if (settled) return
      settled = true
      resolve({ code, stdout })
    }
    const timer = setTimeout(() => {
      killWindowsProcessTree(child.pid)
      done(null, '')
    }, timeoutMs)

    const child = spawn(cmd, args, {
      shell: false,
      windowsHide: true,
      env: buildSanitizedChildEnv()
    })
    const chunks: Buffer[] = []
    child.stdout?.on('data', (d: Buffer) => chunks.push(d))
    child.once('error', () => {
      clearTimeout(timer)
      done(null, '')
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      done(code, Buffer.concat(chunks).toString('utf8').trim())
    })
  })
}

export class YtDlpManager {
  private static instance: YtDlpManager | null = null
  private readonly managedPath: string
  private installPromise: Promise<string> | null = null

  private constructor() {
    const dir = path.join(app.getPath('userData'), 'bin', 'yt-dlp')
    this.managedPath = path.join(dir, process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp')
  }

  public static getInstance(): YtDlpManager {
    if (!YtDlpManager.instance) {
      YtDlpManager.instance = new YtDlpManager()
    }
    return YtDlpManager.instance
  }

  public async getExecutablePath(): Promise<string | null> {
    if (existsSync(this.managedPath)) {
      const st = await stat(this.managedPath).catch(() => null)
      if (st && st.isFile() && st.size > 100 * 1024) {
        return this.managedPath
      }
    }

    const locator = process.platform === 'win32' ? 'where.exe' : 'which'
    const probe = await probeCommand(locator, ['yt-dlp'])
    if (probe.code === 0 && probe.stdout) {
      const firstLine = probe.stdout.split(/\r?\n/)[0]?.trim()
      if (firstLine && existsSync(firstLine)) {
        return firstLine
      }
    }
    return null
  }

  public async ensureInstalled(options?: {
    onProgress?: (text: string) => void
    signal?: AbortSignal
  }): Promise<string> {
    const existing = await this.getExecutablePath()
    if (existing) return existing

    if (this.installPromise) {
      return await this.installPromise
    }

    this.installPromise = (async () => {
      const url = process.platform === 'win32' ? YTDLP_RELEASE_URL_WIN32 : YTDLP_RELEASE_URL_UNIX
      await mkdir(path.dirname(this.managedPath), { recursive: true })
      const partPath = `${this.managedPath}.part-${Date.now()}`
      options?.onProgress?.('[yt-dlp] 本地未检测到 yt-dlp，正在从官方仓库下载便携程序...\n')

      try {
        const { response } = await safeFetch(url, {
          timeoutMs: 120_000,
          maxRedirects: 5,
          signal: options?.signal
        })
        if (!response.ok || !response.body) {
          throw new Error(`下载 yt-dlp 失败: HTTP ${response.status}`)
        }

        const totalBytes = Number(response.headers.get('content-length') || 0)
        const ws = createWriteStream(partPath, { mode: 0o755 })
        const reader = response.body.getReader()
        let downloaded = 0
        let lastEmit = 0

        try {
          while (true) {
            if (options?.signal?.aborted) throw new Error('yt-dlp 下载已取消')
            const { done, value } = await reader.read()
            if (done) break
            if (!value) continue
            downloaded += value.byteLength
            await new Promise<void>((resolve, reject) => {
              const ok = ws.write(value, (err) => (err ? reject(err) : resolve()))
              if (!ok) ws.once('drain', resolve)
            })
            const now = Date.now()
            if (now - lastEmit >= 800) {
              lastEmit = now
              const pct = totalBytes > 0 ? ` (${Math.round((downloaded / totalBytes) * 100)}%)` : ''
              options?.onProgress?.(`[yt-dlp] 下载组件中: ${Math.round(downloaded / 1024)} KB${pct}\n`)
            }
          }
          await new Promise<void>((resolve, reject) => {
            ws.end((err?: Error | null) => (err ? reject(err) : resolve()))
          })
          await rename(partPath, this.managedPath)
          options?.onProgress?.('[yt-dlp] 组件下载就绪。\n')
          return this.managedPath
        } catch (err) {
          ws.destroy()
          reader.releaseLock()
          await unlink(partPath).catch(() => {})
          throw err
        }
      } catch (err: unknown) {
        await unlink(partPath).catch(() => {})
        throw new Error(
          `自动下载 yt-dlp 失败（可检查网络或代理后重试）：${err instanceof Error ? err.message : String(err)}`
        )
      }
    })().finally(() => {
      this.installPromise = null
    })

    return await this.installPromise
  }

  public async run(
    args: string[],
    options?: {
      cwd?: string
      timeoutSec?: number
      signal?: AbortSignal
      onStdoutLine?: (line: string) => void
      onStderrLine?: (line: string) => void
    }
  ): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
    const exePath = await this.ensureInstalled({
      onProgress: (text) => options?.onStderrLine?.(text),
      signal: options?.signal
    })

    const timeoutMs = Math.max(5, Math.min(options?.timeoutSec ?? 300, 1800)) * 1000
    return await new Promise((resolve, reject) => {
      if (options?.signal?.aborted) {
        reject(new Error('视频任务已取消'))
        return
      }

      const child = spawn(exePath, args, {
        shell: false,
        windowsHide: true,
        cwd: options?.cwd,
        env: {
          ...buildSanitizedChildEnv(),
          PYTHONUTF8: '1',
          PYTHONIOENCODING: 'utf-8'
        }
      })

      const stdoutChunks: Buffer[] = []
      const stderrChunks: Buffer[] = []
      let stdoutLineBuf = ''
      let stderrLineBuf = ''
      let settled = false

      const cleanup = () => {
        clearTimeout(timer)
        options?.signal?.removeEventListener('abort', onAbort)
      }

      const onAbort = () => {
        killWindowsProcessTree(child.pid)
        if (!settled) {
          settled = true
          cleanup()
          reject(new Error('视频任务已取消'))
        }
      }

      const timer = setTimeout(() => {
        killWindowsProcessTree(child.pid)
        if (!settled) {
          settled = true
          cleanup()
          reject(new Error(`yt-dlp 执行超时（>${Math.round(timeoutMs / 1000)} 秒）`))
        }
      }, timeoutMs)

      options?.signal?.addEventListener('abort', onAbort, { once: true })

      child.stdout?.on('data', (chunk: Buffer) => {
        stdoutChunks.push(chunk)
        if (options?.onStdoutLine) {
          stdoutLineBuf += decodeOutputBytes(chunk)
          const lines = stdoutLineBuf.split(/\r?\n/)
          stdoutLineBuf = lines.pop() ?? ''
          for (const line of lines) {
            if (line.trim()) options.onStdoutLine(line)
          }
        }
      })

      child.stderr?.on('data', (chunk: Buffer) => {
        stderrChunks.push(chunk)
        if (options?.onStderrLine) {
          stderrLineBuf += decodeOutputBytes(chunk)
          const lines = stderrLineBuf.split(/\r?\n/)
          stderrLineBuf = lines.pop() ?? ''
          for (const line of lines) {
            if (line.trim()) options.onStderrLine(line)
          }
        }
      })

      child.once('error', (err) => {
        if (settled) return
        settled = true
        cleanup()
        reject(err)
      })

      child.once('close', (code) => {
        if (settled) return
        settled = true
        cleanup()
        if (stdoutLineBuf.trim()) options?.onStdoutLine?.(stdoutLineBuf.trim())
        if (stderrLineBuf.trim()) options?.onStderrLine?.(stderrLineBuf.trim())
        resolve({
          exitCode: code,
          stdout: decodeOutputBytes(Buffer.concat(stdoutChunks)),
          stderr: decodeOutputBytes(Buffer.concat(stderrChunks))
        })
      })
    })
  }
}
