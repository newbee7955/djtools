import { spawn, type ChildProcess } from 'node:child_process'
import dns from 'node:dns/promises'
import net from 'node:net'
import os from 'node:os'
import type { AssistantToolDefinition } from './registry.ts'
import { buildSanitizedChildEnv, decodeOutputBytes, killWindowsProcessTree } from '../safety/shell-executor.ts'
import { redactSensitiveText } from '../safety/redact.ts'

const PS_END_MARKER = '__DJ_PS_DIAG_END__'
const HOST_OR_IP_RE = /^[a-zA-Z0-9._:-]{1,253}$/
const SAFE_NAME_RE = /^[a-zA-Z0-9_.\-\\ ]{1,120}$/

const PERSISTENT_PS_LOOP =
  "$ProgressPreference='SilentlyContinue';" +
  "[Console]::InputEncoding=[System.Text.Encoding]::UTF8;" +
  "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;" +
  "$OutputEncoding=[System.Text.Encoding]::UTF8;" +
  "while($null -ne ($line=[Console]::In.ReadLine())){" +
  "  if(-not $line){continue};" +
  "  $parts=$line.Split('|',2);" +
  "  $id=$parts[0];" +
  "  try{" +
  "    $code=[System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($parts[1]));" +
  "    $res=(& ([scriptblock]::Create($code)) | Out-String);" +
  "    $b64=[Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($res));" +
  "    [Console]::Out.WriteLine(($id + '|OK|' + $b64 + '|" + PS_END_MARKER + "'))" +
  "  }catch{" +
  "    $eb64=[Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($_.Exception.Message));" +
  "    [Console]::Out.WriteLine(($id + '|ERR|' + $eb64 + '|" + PS_END_MARKER + "'))" +
  "  }" +
  "  [Console]::Out.Flush()" +
  "}"

export class PersistentReadOnlyPs {
  private child: ChildProcess | null = null
  private buffer = ''
  private queue: Promise<unknown> = Promise.resolve()
  private reqSeq = 0
  private pending: {
    id: string
    resolve: (text: string) => void
    reject: (err: Error) => void
    timer: ReturnType<typeof setTimeout>
  } | null = null

  private ensureStarted(): ChildProcess {
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return this.child
    }
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PERSISTENT_PS_LOOP], {
      shell: false,
      windowsHide: true,
      env: buildSanitizedChildEnv(),
      stdio: ['pipe', 'pipe', 'pipe']
    })
    this.buffer = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      this.buffer += decodeOutputBytes(chunk)
      const lines = this.buffer.split(/\r?\n/)
      this.buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (!this.pending) continue
        if (!line.endsWith(`|${PS_END_MARKER}`)) continue
        const [id, status, payloadB64] = line.split('|')
        if (id !== this.pending.id) continue
        const p = this.pending
        this.pending = null
        clearTimeout(p.timer)
        const text = Buffer.from(payloadB64 || '', 'base64').toString('utf8')
        if (status === 'OK') p.resolve(text)
        else p.reject(new Error(text || 'PowerShell 查询失败'))
      }
    })
    child.on('exit', () => {
      if (this.child === child) this.child = null
      if (this.pending) {
        const p = this.pending
        this.pending = null
        clearTimeout(p.timer)
        p.reject(new Error('常驻诊断 PowerShell 进程已退出'))
      }
    })
    child.on('error', (err) => {
      if (this.child === child) this.child = null
      if (this.pending) {
        const p = this.pending
        this.pending = null
        clearTimeout(p.timer)
        p.reject(err)
      }
    })
    this.child = child
    return child
  }

  public run(script: string, timeoutMs = 10_000, signal?: AbortSignal): Promise<string> {
    if (process.platform !== 'win32') {
      return Promise.reject(new Error('仅支持在 Windows 上执行系统诊断'))
    }
    const task = this.queue.then(
      () =>
        new Promise<string>((resolve, reject) => {
          if (signal?.aborted) {
            reject(new Error('诊断已取消'))
            return
          }
          const child = this.ensureStarted()
          const id = `q${++this.reqSeq}`
          const onAbort = () => {
            if (this.pending?.id === id) {
              clearTimeout(this.pending.timer)
              this.pending = null
              this.restart()
              reject(new Error('诊断已取消'))
            }
          }
          signal?.addEventListener('abort', onAbort, { once: true })

          const timer = setTimeout(() => {
            if (this.pending?.id === id) {
              signal?.removeEventListener('abort', onAbort)
              this.pending = null
              this.restart()
              reject(new Error('系统诊断查询超时'))
            }
          }, timeoutMs)

          this.pending = {
            id,
            timer,
            resolve: (text) => {
              signal?.removeEventListener('abort', onAbort)
              resolve(text)
            },
            reject: (err) => {
              signal?.removeEventListener('abort', onAbort)
              reject(err)
            }
          }
          const b64 = Buffer.from(script, 'utf8').toString('base64')
          child.stdin?.write(`${id}|${b64}\n`, 'utf8')
        })
    )
    this.queue = task.catch(() => undefined)
    return task
  }

  public restart(): void {
    const old = this.child
    this.child = null
    if (old?.pid) killWindowsProcessTree(old.pid)
  }

  public dispose(): void {
    if (this.pending) {
      clearTimeout(this.pending.timer)
      this.pending.reject(new Error('应用已关闭'))
      this.pending = null
    }
    this.restart()
  }
}

async function execNative(
  exe: string,
  args: string[],
  timeoutMs = 5000,
  signal?: AbortSignal
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return await new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('已取消'))
      return
    }
    const child = spawn(exe, args, {
      shell: false,
      windowsHide: true,
      env: buildSanitizedChildEnv(),
      stdio: ['ignore', 'pipe', 'pipe']
    })
    const out: Buffer[] = []
    const err: Buffer[] = []
    child.stdout?.on('data', (c: Buffer) => out.push(c))
    child.stderr?.on('data', (c: Buffer) => err.push(c))
    const timer = setTimeout(() => {
      killWindowsProcessTree(child.pid)
      reject(new Error(`${exe} 执行超时`))
    }, timeoutMs)
    const onAbort = () => {
      clearTimeout(timer)
      killWindowsProcessTree(child.pid)
      reject(new Error('已取消'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    child.on('error', (e) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      reject(e)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolve({
        code,
        stdout: decodeOutputBytes(Buffer.concat(out)),
        stderr: decodeOutputBytes(Buffer.concat(err))
      })
    })
  })
}

async function tcpProbe(host: string, port: number, timeoutMs = 4000): Promise<{ reachable: boolean; latencyMs: number; error?: string }> {
  const start = Date.now()
  return await new Promise((resolve) => {
    const socket = new net.Socket()
    let settled = false
    const finish = (reachable: boolean, error?: string) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve({ reachable, latencyMs: Date.now() - start, ...(error ? { error } : {}) })
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false, '连接超时'))
    socket.once('error', (e) => finish(false, e.message))
    socket.connect(port, host)
  })
}

export function createSystemDiagTools(psRunner: PersistentReadOnlyPs): AssistantToolDefinition[] {
  return [
    {
      name: 'sys_overview',
      title: '系统概览诊断',
      description: '采集 Windows 版本、CPU、内存、开机时长及各逻辑磁盘空间使用情况（只读）',
      pluginId: 'ai-assistant',
      riskClass: 'read',
      trustBoundary: 'trusted_meta',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      execute: async (_args, ctx) => {
        const totalMem = os.totalmem()
        const freeMem = os.freemem()
        const cpus = os.cpus()
        let drives: unknown[] = []
        try {
          const raw = await psRunner.run(
            "Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object { [PSCustomObject]@{ drive=$_.DeviceID; label=$_.VolumeName; totalGB=[Math]::Round($_.Size/1GB,2); freeGB=[Math]::Round($_.FreeSpace/1GB,2); usedPct=$(if($_.Size -gt 0){[Math]::Round((1-$_.FreeSpace/$_.Size)*100,1)}else{0}) } } | ConvertTo-Json -Compress",
            8000,
            ctx.signal
          )
          const parsed = raw.trim() ? JSON.parse(raw.trim()) : []
          drives = Array.isArray(parsed) ? parsed : [parsed]
        } catch {
          drives = []
        }
        return {
          hostname: os.hostname(),
          platform: os.platform(),
          release: os.release(),
          arch: os.arch(),
          uptimeHours: Number((os.uptime() / 3600).toFixed(1)),
          cpuModel: cpus[0]?.model ?? 'unknown',
          cpuCores: cpus.length,
          memoryTotalGB: Number((totalMem / 1024 ** 3).toFixed(2)),
          memoryFreeGB: Number((freeMem / 1024 ** 3).toFixed(2)),
          memoryUsedPct: Number((((totalMem - freeMem) / totalMem) * 100).toFixed(1)),
          drives
        }
      }
    },

    {
      name: 'sys_processes',
      title: '进程与端口占用诊断',
      description: '查询 CPU/内存占用最高的前 N 个进程，或按本地端口号反查监听进程 PID 与路径（只读）',
      pluginId: 'ai-assistant',
      riskClass: 'read',
      trustBoundary: 'untrusted_data',
      inputSchema: {
        type: 'object',
        properties: {
          sortBy: { type: 'string', enum: ['cpu', 'memory'] },
          limit: { type: 'integer', minimum: 1, maximum: 30 },
          port: { type: 'integer', minimum: 1, maximum: 65535 }
        },
        additionalProperties: false
      },
      execute: async (args, ctx) => {
        const limit = typeof args.limit === 'number' ? Math.min(30, Math.max(1, args.limit)) : 15
        const sortBy = args.sortBy === 'cpu' ? 'CPU' : 'WorkingSet64'

        if (typeof args.port === 'number') {
          const port = args.port
          const netOut = await execNative('netstat.exe', ['-ano'], 5000, ctx.signal)
          const matches: Array<{ protocol: string; localAddress: string; state: string; pid: number }> = []
          for (const line of netOut.stdout.split(/\r?\n/)) {
            const parts = line.trim().split(/\s+/)
            if (parts.length < 4) continue
            const proto = parts[0]
            if (proto !== 'TCP' && proto !== 'UDP') continue
            const local = parts[1]
            if (!local.endsWith(`:${port}`)) continue
            const pid = Number(parts[parts.length - 1])
            const state = proto === 'TCP' ? parts[3] : 'STATELESS'
            if (Number.isInteger(pid)) {
              matches.push({ protocol: proto, localAddress: local, state, pid })
            }
          }
          const pids = [...new Set(matches.map((m) => m.pid))].slice(0, 10)
          let procDetails: Record<string, unknown> = {}
          if (pids.length > 0) {
            const raw = await psRunner
              .run(
                `Get-Process -Id ${pids.join(',')} -ErrorAction SilentlyContinue | ForEach-Object { [PSCustomObject]@{ pid=$_.Id; name=$_.ProcessName; path=$_.Path } } | ConvertTo-Json -Compress`,
                6000,
                ctx.signal
              )
              .catch(() => '')
            if (raw.trim()) {
              const arr = JSON.parse(raw.trim())
              const list = Array.isArray(arr) ? arr : [arr]
              for (const item of list) procDetails[String(item.pid)] = item
            }
          }
          return { port, listeners: matches.slice(0, 30), processes: procDetails }
        }

        const raw = await psRunner.run(
          `Get-Process | Sort-Object ${sortBy} -Descending | Select-Object -First ${limit} | ForEach-Object { [PSCustomObject]@{ pid=$_.Id; name=$_.ProcessName; memMB=[Math]::Round($_.WorkingSet64/1MB,1); cpuSec=[Math]::Round(($_.CPU -as [double]),1); path=$_.Path } } | ConvertTo-Json -Compress`,
          8000,
          ctx.signal
        )
        const parsed = raw.trim() ? JSON.parse(raw.trim()) : []
        return {
          sortBy: args.sortBy === 'cpu' ? 'cpu' : 'memory',
          processes: Array.isArray(parsed) ? parsed : [parsed]
        }
      }
    },

    {
      name: 'sys_network_diag',
      title: '网络与代理诊断',
      description: '查看本机网卡 IP、DNS、Windows 系统代理配置，并可选做单目标 DNS/TCP 端口/Ping 连通性探测（只读）',
      pluginId: 'ai-assistant',
      riskClass: 'read',
      trustBoundary: 'untrusted_data',
      inputSchema: {
        type: 'object',
        properties: {
          host: { type: 'string', minLength: 1, maxLength: 253 },
          port: { type: 'integer', minimum: 1, maximum: 65535 },
          ping: { type: 'boolean' }
        },
        additionalProperties: false
      },
      execute: async (args, ctx) => {
        const ifaces = os.networkInterfaces()
        const adapters = Object.entries(ifaces).map(([name, addrs]) => ({
          name,
          addresses: (addrs ?? [])
            .filter((a) => !a.internal)
            .map((a) => ({ family: a.family, address: a.address, netmask: a.netmask }))
        })).filter((a) => a.addresses.length > 0)

        let proxy: unknown = null
        try {
          const rawProxy = await psRunner.run(
            "Get-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings' | Select-Object ProxyEnable,ProxyServer,AutoConfigURL | ConvertTo-Json -Compress",
            5000,
            ctx.signal
          )
          proxy = rawProxy.trim() ? JSON.parse(rawProxy.trim()) : null
        } catch {
          proxy = null
        }

        const probe: Record<string, unknown> = {}
        if (typeof args.host === 'string' && args.host.trim()) {
          const target = args.host.trim()
          if (!HOST_OR_IP_RE.test(target)) {
            throw new Error('目标主机名或 IP 格式无效')
          }
          try {
            probe.dns = await dns.lookup(target, { all: true })
          } catch (err: unknown) {
            probe.dnsError = err instanceof Error ? err.message : 'DNS 解析失败'
          }
          if (typeof args.port === 'number') {
            probe.tcp = await tcpProbe(target, args.port, 4000)
          }
          if (args.ping === true) {
            const pingRes = await execNative('ping.exe', ['-n', '3', '-w', '1500', target], 6000, ctx.signal).catch(
              (e) => ({ code: -1, stdout: '', stderr: e instanceof Error ? e.message : 'ping failed' })
            )
            probe.ping = {
              exitCode: pingRes.code,
              output: pingRes.stdout.slice(0, 1200) || pingRes.stderr.slice(0, 400)
            }
          }
        }

        return { adapters, proxy, ...(Object.keys(probe).length > 0 ? { probe } : {}) }
      }
    },

    {
      name: 'sys_event_logs',
      title: 'Windows 事件日志查询',
      description: '读取本机 Application 或 System 日志中最近的错误与警告事件（只读，最多 30 条）',
      pluginId: 'ai-assistant',
      riskClass: 'read',
      trustBoundary: 'untrusted_data',
      inputSchema: {
        type: 'object',
        properties: {
          logName: { type: 'string', enum: ['Application', 'System'] },
          hours: { type: 'integer', minimum: 1, maximum: 168 },
          keyword: { type: 'string', maxLength: 80 },
          limit: { type: 'integer', minimum: 1, maximum: 30 }
        },
        additionalProperties: false
      },
      execute: async (args, ctx) => {
        const logName = args.logName === 'Application' ? 'Application' : 'System'
        const hours = typeof args.hours === 'number' ? Math.min(168, Math.max(1, args.hours)) : 24
        const limit = typeof args.limit === 'number' ? Math.min(30, Math.max(1, args.limit)) : 20
        const keyword = typeof args.keyword === 'string' ? args.keyword.trim() : ''

        const raw = await psRunner.run(
          `$start=(Get-Date).AddHours(-${hours});` +
            `Get-WinEvent -FilterHashtable @{LogName='${logName}';Level=1,2,3;StartTime=$start} -MaxEvents 120 -ErrorAction SilentlyContinue | ` +
            `Select-Object -First 120 TimeCreated,Id,LevelDisplayName,ProviderName,Message | ` +
            `ForEach-Object { [PSCustomObject]@{ time=$_.TimeCreated.ToString('o'); id=$_.Id; level=$_.LevelDisplayName; source=$_.ProviderName; message=([string]$_.Message).Substring(0,[Math]::Min(500,([string]$_.Message).Length)) } } | ` +
            `ConvertTo-Json -Compress`,
          10_000,
          ctx.signal
        )
        let items: Array<Record<string, unknown>> = []
        if (raw.trim()) {
          const parsed = JSON.parse(raw.trim())
          items = Array.isArray(parsed) ? parsed : [parsed]
        }
        if (keyword) {
          const kw = keyword.toLowerCase()
          items = items.filter((e) =>
            `${e.source ?? ''} ${e.message ?? ''}`.toLowerCase().includes(kw)
          )
        }
        return {
          logName,
          hours,
          events: items.slice(0, limit).map((e) => ({
            ...e,
            message: redactSensitiveText(String(e.message ?? ''))
          }))
        }
      }
    },

    {
      name: 'sys_startup_and_env',
      title: '启动项、服务与环境诊断',
      description: '查询开机自启项、常用命令行工具位置、脱敏后的环境变量名或指定 Windows 服务状态（只读）',
      pluginId: 'ai-assistant',
      riskClass: 'read',
      trustBoundary: 'untrusted_data',
      inputSchema: {
        type: 'object',
        properties: {
          serviceName: { type: 'string', maxLength: 120 },
          commandName: { type: 'string', maxLength: 60 }
        },
        additionalProperties: false
      },
      execute: async (args, ctx) => {
        const rawStartup = await psRunner
          .run(
            "Get-CimInstance Win32_StartupCommand -ErrorAction SilentlyContinue | Select-Object -First 40 Name,Command,Location | ConvertTo-Json -Compress",
            8000,
            ctx.signal
          )
          .catch(() => '')
        const startupItems = rawStartup.trim()
          ? (() => {
              const p = JSON.parse(rawStartup.trim())
              return Array.isArray(p) ? p : [p]
            })()
          : []

        let serviceStatus: unknown = undefined
        if (typeof args.serviceName === 'string' && args.serviceName.trim()) {
          const svc = args.serviceName.trim()
          if (!SAFE_NAME_RE.test(svc)) throw new Error('服务名包含非法字符')
          const escaped = svc.replace(/'/g, "''")
          const rawSvc = await psRunner
            .run(
              `Get-Service -Name '*${escaped}*' -ErrorAction SilentlyContinue | Select-Object -First 20 Name,DisplayName,Status,StartType | ConvertTo-Json -Compress`,
              6000,
              ctx.signal
            )
            .catch(() => '')
          if (rawSvc.trim()) {
            const p = JSON.parse(rawSvc.trim())
            serviceStatus = Array.isArray(p) ? p : [p]
          } else {
            serviceStatus = []
          }
        }

        let whereLocations: string[] | undefined
        if (typeof args.commandName === 'string' && args.commandName.trim()) {
          const cmd = args.commandName.trim()
          if (!SAFE_NAME_RE.test(cmd)) throw new Error('命令名格式无效')
          const res = await execNative('where.exe', [cmd], 4000, ctx.signal).catch(() => ({
            code: 1,
            stdout: '',
            stderr: ''
          }))
          whereLocations = res.stdout
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean)
        }

        const safeEnv: Record<string, string> = {}
        for (const [k, v] of Object.entries(process.env)) {
          if (typeof v !== 'string') continue
          if (/(key|token|secret|pass|pwd|auth|cookie|credential)/i.test(k)) {
            safeEnv[k] = '[已隐藏]'
          } else {
            safeEnv[k] = v.length > 260 ? v.slice(0, 260) + '...' : v
          }
        }

        return {
          startupItems,
          ...(serviceStatus !== undefined ? { serviceStatus } : {}),
          ...(whereLocations !== undefined ? { whereLocations } : {}),
          envSummary: safeEnv
        }
      }
    }
  ]
}
