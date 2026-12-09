import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, unlink } from 'node:fs/promises'
import path from 'node:path'
import type { DiskCleanElevatedActionId } from '@doujiao/plugin-sdk'

export const ELEVATED_ACTION_META: Record<
  DiskCleanElevatedActionId,
  { name: string; warning?: string }
> = {
  'windows-temp': { name: '系统临时目录 (Windows\\Temp)' },
  'memory-dumps': { name: '系统蓝屏内存转储 (MEMORY.DMP / Minidump)' },
  'windows-update-download': {
    name: 'Windows 更新下载缓存',
    warning: '将短暂停止并重启 Windows Update 服务',
  },
  'delivery-optimization': { name: 'Windows 传递优化缓存' },
  'component-cleanup': {
    name: 'WinSxS 旧版系统组件 (DISM)',
    warning: '耗时可能较长（数分钟），执行后无法卸载已安装的旧更新',
  },
  'hibernate-off': {
    name: '关闭休眠并删除 hiberfil.sys',
    warning: '关闭休眠将同时关闭 Windows「快速启动」功能',
  },
}

const ALLOWED_SET = new Set<string>(Object.keys(ELEVATED_ACTION_META))

// 提权启动器总超时（含 UAC 等待与 DISM 等长耗时动作），超时后终止并释放写锁
const ELEVATED_TIMEOUT_MS = 30 * 60 * 1000

export function validateElevatedActionIds(actionIds: unknown): DiskCleanElevatedActionId[] {
  if (!Array.isArray(actionIds) || actionIds.length === 0) {
    throw new Error('请至少选择一项系统级清理动作')
  }
  const unique = new Set<DiskCleanElevatedActionId>()
  for (const id of actionIds) {
    if (typeof id !== 'string' || !ALLOWED_SET.has(id)) {
      throw new Error(`未登记的提权清理动作: ${String(id)}`)
    }
    unique.add(id as DiskCleanElevatedActionId)
  }
  return Array.from(unique)
}

function escapePsSingleQuote(value: string): string {
  return value.replace(/'/g, "''")
}

/**
 * 构建写死在宿主内的白名单提权 PowerShell 脚本（绝不写 .ps1 到 %TEMP%）。
 */
export function buildElevatedPowerShellScript(
  actionIds: DiskCleanElevatedActionId[],
  resultFilePath: string,
): string {
  // 纵深防御：即便调用方已校验，拼接脚本前仍在本函数入口复核白名单
  const validated = validateElevatedActionIds(actionIds)
  const safeResultFile = escapePsSingleQuote(resultFilePath)
  const actionsLiteral = validated.map((id) => `'${id}'`).join(',')

  return `
$ErrorActionPreference = 'Continue'
$results = @()
$actions = @(${actionsLiteral})

function Remove-OldContent($dirPath, $days) {
  $deleted = 0
  $skipped = @()
  if (-not (Test-Path -LiteralPath $dirPath)) { return @{ deleted = 0; skipped = @() } }
  $cutoff = (Get-Date).AddDays(-$days)
  # 自写递归删除（禁止 Remove-Item 的递归模式）：每层判断 ReparsePoint，
  # 联接仅删除链接本身绝不跟随；$days 年龄门槛只作用于顶层项
  function Remove-EntrySafe($fullPath, $checkAge) {
    $item = Get-Item -LiteralPath $fullPath -Force -ErrorAction Stop
    if ($checkAge -and $days -gt 0 -and $item.LastWriteTime -gt $cutoff) { return $false }
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
      # 只删链接本身：Remove-Item 删目录联接在 NonInteractive 下会尝试弹确认，
      # 故用 .NET Delete（目录联接用 Directory.Delete，文件链接用 File.Delete）
      if ($item.PSIsContainer) {
        [System.IO.Directory]::Delete($fullPath)
      } else {
        [System.IO.File]::Delete($fullPath)
      }
      return $true
    }
    if ($item.PSIsContainer) {
      $children = Get-ChildItem -LiteralPath $fullPath -Force -ErrorAction SilentlyContinue
      foreach ($child in $children) { $null = Remove-EntrySafe $child.FullName $false }
      Remove-Item -LiteralPath $fullPath -Force -ErrorAction Stop
    } else {
      Remove-Item -LiteralPath $fullPath -Force -ErrorAction Stop
    }
    return $true
  }
  $items = Get-ChildItem -LiteralPath $dirPath -Force -ErrorAction SilentlyContinue
  foreach ($it in $items) {
    try {
      $removed = Remove-EntrySafe $it.FullName $true
      if ($removed) { $deleted += 1 }
    } catch {
      $skipped += @{ path = $it.FullName; reason = '文件被占用或无权限' }
    }
  }
  return @{ deleted = $deleted; skipped = $skipped }
}

foreach ($act in $actions) {
  $entry = @{ actionId = $act; ok = $true; deleted = 0; skipped = @(); error = '' }
  try {
    switch ($act) {
      'windows-temp' {
        $r = Remove-OldContent "$env:SystemRoot\\Temp" 1
        $entry.deleted = $r.deleted
        $entry.skipped = $r.skipped
      }
      'memory-dumps' {
        $dmp = "$env:SystemRoot\\MEMORY.DMP"
        if (Test-Path -LiteralPath $dmp) {
          Remove-Item -LiteralPath $dmp -Force -ErrorAction Stop
          $entry.deleted += 1
        }
        $r = Remove-OldContent "$env:SystemRoot\\Minidump" 0
        $entry.deleted += $r.deleted
        $entry.skipped = $r.skipped
      }
      'windows-update-download' {
        $wasRunning = (Get-Service -Name wuauserv -ErrorAction SilentlyContinue).Status -eq 'Running'
        if ($wasRunning) { Stop-Service -Name wuauserv -Force -ErrorAction SilentlyContinue }
        try {
          $r = Remove-OldContent "$env:SystemRoot\\SoftwareDistribution\\Download" 0
          $entry.deleted = $r.deleted
          $entry.skipped = $r.skipped
        } finally {
          if ($wasRunning) { Start-Service -Name wuauserv -ErrorAction SilentlyContinue }
        }
      }
      'delivery-optimization' {
        Delete-DeliveryOptimizationCache -Force -ErrorAction Stop | Out-Null
        $entry.deleted = 1
      }
      'component-cleanup' {
        & dism.exe /Online /Cleanup-Image /StartComponentCleanup | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "DISM 退出码 $LASTEXITCODE" }
        $entry.deleted = 1
      }
      'hibernate-off' {
        & powercfg.exe /h off | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "powercfg 退出码 $LASTEXITCODE" }
        $entry.deleted = 1
      }
    }
  } catch {
    $entry.ok = $false
    $entry.error = $_.Exception.Message
  }
  $results += $entry
}

$payload = @{ actions = $results } | ConvertTo-Json -Depth 5 -Compress
[System.IO.File]::WriteAllText('${safeResultFile}', $payload, [System.Text.UTF8Encoding]::new($false))
`.trim()
}

export interface ElevatedActionResultItem {
  actionId: DiskCleanElevatedActionId
  ok: boolean
  deleted: number
  skipped: Array<{ path: string; reason: string }>
  error?: string
}

export interface ElevatedBatchResult {
  canceled: boolean
  items: ElevatedActionResultItem[]
  error?: string
}

/**
 * 通过内联 -EncodedCommand 触发一次合并 UAC 提权执行白名单系统清理动作。
 * 结果写入 userData 目录下的临时结果文件，读取校验后删除。
 */
export async function runElevatedActions(
  rawActionIds: unknown,
  dataDir: string,
): Promise<ElevatedBatchResult> {
  const actionIds = validateElevatedActionIds(rawActionIds)
  if (process.platform !== 'win32') {
    throw new Error('仅 Windows 支持系统级提权清理')
  }

  await mkdir(dataDir, { recursive: true })
  const resultFile = path.win32.join(dataDir, `elevated-result-${randomUUID()}.json`)
  const innerScript = buildElevatedPowerShellScript(actionIds, resultFile)
  const innerEncoded = Buffer.from(innerScript, 'utf16le').toString('base64')

  const launcherScript = `
$ErrorActionPreference = 'Stop'
try {
  $p = Start-Process -FilePath 'powershell.exe' -Verb RunAs -WindowStyle Hidden -PassThru -Wait -ArgumentList @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand','${innerEncoded}')
  Write-Output ("EXIT:" + $p.ExitCode)
} catch [System.ComponentModel.Win32Exception] {
  if ($_.Exception.NativeErrorCode -eq 1223) {
    Write-Output 'CANCELED'
    exit 0
  }
  Write-Error $_.Exception.Message
  exit 1
}
`.trim()

  const launcherEncoded = Buffer.from(launcherScript, 'utf16le').toString('base64')

  const launchOutcome = await new Promise<{ canceled: boolean; error?: string }>((resolve) => {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', launcherEncoded],
      { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (outcome: { canceled: boolean; error?: string }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(outcome)
    }
    // 总超时兜底：UAC 被忽略或 DISM 等内层操作卡死时不能无限期占用 service 写锁
    const timer = setTimeout(() => {
      try {
        if (child.pid) {
          spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
            shell: false,
            windowsHide: true,
            stdio: 'ignore',
          })
        } else {
          child.kill()
        }
      } catch {}
      finish({
        canceled: false,
        error: '提权清理执行超时（30 分钟），已终止等待；若系统清理仍在后台进行，请稍后再试',
      })
    }, ELEVATED_TIMEOUT_MS)
    child.stdout.on('data', (c) => {
      stdout += String(c)
    })
    child.stderr.on('data', (c) => {
      stderr += String(c)
    })
    child.on('error', (err) => finish({ canceled: false, error: err.message }))
    child.on('close', (code) => {
      if (stdout.includes('CANCELED')) {
        return finish({ canceled: true })
      }
      if (code !== 0) {
        return finish({ canceled: false, error: stderr.trim() || `提权启动失败 (退出码 ${code})` })
      }
      finish({ canceled: false })
    })
  })

  if (launchOutcome.canceled) {
    await unlink(resultFile).catch(() => {})
    return { canceled: true, items: [] }
  }
  if (launchOutcome.error) {
    await unlink(resultFile).catch(() => {})
    return { canceled: false, items: [], error: launchOutcome.error }
  }

  try {
    const raw = await readFile(resultFile, 'utf8')
    const parsed = JSON.parse(raw)
    if (!parsed || !Array.isArray(parsed.actions)) {
      return { canceled: false, items: [], error: '提权结果格式校验失败' }
    }
    const items: ElevatedActionResultItem[] = []
    for (const row of parsed.actions) {
      if (!row || typeof row.actionId !== 'string' || !ALLOWED_SET.has(row.actionId)) continue
      items.push({
        actionId: row.actionId as DiskCleanElevatedActionId,
        ok: Boolean(row.ok),
        deleted: typeof row.deleted === 'number' ? row.deleted : 0,
        skipped: Array.isArray(row.skipped)
          ? row.skipped.map((s: any) => ({
              path: String(s?.path ?? ''),
              reason: String(s?.reason ?? '已跳过'),
            }))
          : [],
        error: typeof row.error === 'string' && row.error ? row.error : undefined,
      })
    }
    return { canceled: false, items }
  } catch (err) {
    return {
      canceled: false,
      items: [],
      error: `读取提权清理结果失败: ${err instanceof Error ? err.message : String(err)}`,
    }
  } finally {
    await unlink(resultFile).catch(() => {})
  }
}
