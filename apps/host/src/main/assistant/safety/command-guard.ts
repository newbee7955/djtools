import { spawn } from 'node:child_process'
import type { CommandAnalysisResult, CommandRiskLevel } from '../../../shared/assistant.ts'
import { isProtectedPath, type ProtectedPathOptions } from '../../services/disk-cleaner/path-guard.ts'

export interface ParsedAstCommand {
  name: string | null
  rawText: string
  args: string[]
  dynamicInvocation: boolean
}

export interface PowerShellAstSummary {
  commands: ParsedAstCommand[]
  hasRedirection: boolean
  hasScriptBlockCreate: boolean
  parseErrors: string[]
}

export type PowerShellAstParserFn = (script: string) => Promise<PowerShellAstSummary>

const PS_ALIASES: Record<string, string> = {
  rm: 'remove-item',
  ri: 'remove-item',
  del: 'remove-item',
  rd: 'remove-item',
  rmdir: 'remove-item',
  erase: 'remove-item',
  iex: 'invoke-expression',
  irm: 'invoke-restmethod',
  iwr: 'invoke-webrequest',
  curl: 'invoke-webrequest',
  wget: 'invoke-webrequest',
  sc: 'set-content',
  sp: 'set-itemproperty',
  rp: 'remove-itemproperty',
  si: 'set-item',
  ni: 'new-item',
  rni: 'rename-item',
  ren: 'rename-item',
  mi: 'move-item',
  mv: 'move-item',
  move: 'move-item',
  cpi: 'copy-item',
  cp: 'copy-item',
  copy: 'copy-item',
  clc: 'clear-content',
  sasv: 'start-service',
  spsv: 'stop-service',
  rsv: 'restart-service',
  spps: 'stop-process',
  kill: 'stop-process',
  saps: 'start-process',
  start: 'start-process',
  icm: 'invoke-command'
}

const DESTRUCTIVE_COMMANDS = new Set([
  'remove-item',
  'clear-content',
  'set-content',
  'out-file',
  'move-item',
  'rename-item',
  'set-item',
  'del',
  'erase',
  'rd',
  'rmdir',
  'move',
  'ren',
  'rename'
])

const DOWNLOAD_COMMANDS = new Set([
  'invoke-webrequest',
  'invoke-restmethod',
  'curl',
  'wget',
  'bitsadmin',
  'certutil'
])

const PS_AST_SCRIPT =
  "$ProgressPreference='SilentlyContinue';" +
  "[Console]::InputEncoding=[System.Text.Encoding]::UTF8;" +
  "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;" +
  "$raw=[Console]::In.ReadToEnd();" +
  "$tokens=$null;$errors=$null;" +
  "$ast=[System.Management.Automation.Language.Parser]::ParseInput($raw,[ref]$tokens,[ref]$errors);" +
  "$cmds=@();" +
  "if($ast){" +
  "  $cmdNodes=$ast.FindAll({param($n) $n -is [System.Management.Automation.Language.CommandAst]},$true);" +
  "  foreach($c in $cmdNodes){" +
  "    $elems=@($c.CommandElements);$cmdName=$null;$dynamic=$false;" +
  "    if($elems.Count -gt 0){" +
  "      $first=$elems[0];" +
  "      if($first -is [System.Management.Automation.Language.StringConstantExpressionAst]){$cmdName=$first.Value}else{$dynamic=$true}" +
  "    }" +
  "    $args=@();for($i=1;$i -lt $elems.Count;$i++){$args+=$elems[$i].Extent.Text};" +
  "    $cmds+=[PSCustomObject]@{name=$cmdName;rawText=$c.Extent.Text;args=$args;dynamicInvocation=$dynamic}" +
  "  }" +
  "  $hasRedir=@($ast.FindAll({param($n) $n -is [System.Management.Automation.Language.RedirectionAst]},$true)).Count -gt 0;" +
  "  $hasSbCreate=@($ast.FindAll({param($n) $n -is [System.Management.Automation.Language.InvokeMemberExpressionAst] -and $n.Member.Extent.Text -eq 'Create' -and $n.Expression.Extent.Text -match 'scriptblock'},$true)).Count -gt 0" +
  "}else{$hasRedir=$false;$hasSbCreate=$false}" +
  "$errMsgs=@();foreach($e in $errors){$errMsgs+=$e.Message};" +
  "[PSCustomObject]@{commands=$cmds;hasRedirection=$hasRedir;hasScriptBlockCreate=$hasSbCreate;parseErrors=$errMsgs} | ConvertTo-Json -Depth 5 -Compress"

export async function parsePowerShellAst(script: string, timeoutMs = 6000): Promise<PowerShellAstSummary> {
  if (process.platform !== 'win32') {
    return {
      commands: [],
      hasRedirection: false,
      hasScriptBlockCreate: false,
      parseErrors: ['非 Windows 环境无法调用 PowerShell Parser']
    }
  }
  return await new Promise<PowerShellAstSummary>((resolve) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS_AST_SCRIPT], {
      shell: false,
      windowsHide: true,
      env: {
        SystemRoot: process.env.SystemRoot || 'C:\\Windows',
        WINDIR: process.env.WINDIR || 'C:\\Windows',
        PATH: process.env.PATH || '',
        TEMP: process.env.TEMP || '',
        TMP: process.env.TMP || ''
      },
      stdio: ['pipe', 'pipe', 'pipe']
    })

    const outChunks: Buffer[] = []
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        spawn('taskkill.exe', ['/pid', String(child.pid), '/T', '/F'], { shell: false, windowsHide: true })
      } catch {}
      resolve({
        commands: [],
        hasRedirection: false,
        hasScriptBlockCreate: false,
        parseErrors: ['PowerShell 语法解析超时']
      })
    }, timeoutMs)

    child.stdout.on('data', (chunk: Buffer) => outChunks.push(chunk))
    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({
        commands: [],
        hasRedirection: false,
        hasScriptBlockCreate: false,
        parseErrors: [`PowerShell 启动失败：${err.message}`]
      })
    })
    child.on('close', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        const text = Buffer.concat(outChunks).toString('utf8').trim()
        const parsed = JSON.parse(text) as {
          commands?: Array<{ name?: string | null; rawText?: string; args?: string[]; dynamicInvocation?: boolean }>
          hasRedirection?: boolean
          hasScriptBlockCreate?: boolean
          parseErrors?: string[]
        }
        const rawCmds = parsed.commands
        const cmdList = Array.isArray(rawCmds) ? rawCmds : rawCmds ? [rawCmds] : []
        const rawErrs = parsed.parseErrors
        const errList = Array.isArray(rawErrs) ? rawErrs : rawErrs ? [rawErrs] : []
        resolve({
          commands: cmdList.map((c) => ({
            name: typeof c.name === 'string' ? c.name : null,
            rawText: typeof c.rawText === 'string' ? c.rawText : '',
            args: Array.isArray(c.args) ? c.args.map(String) : c.args ? [String(c.args)] : [],
            dynamicInvocation: Boolean(c.dynamicInvocation)
          })),
          hasRedirection: Boolean(parsed.hasRedirection),
          hasScriptBlockCreate: Boolean(parsed.hasScriptBlockCreate),
          parseErrors: errList.map(String)
        })
      } catch {
        resolve({
          commands: [],
          hasRedirection: false,
          hasScriptBlockCreate: false,
          parseErrors: ['PowerShell 语法解析返回格式异常']
        })
      }
    })

    child.stdin.end(script, 'utf8')
  })
}

function normalizeCmdName(name: string): string {
  const lower = name.trim().toLowerCase()
  const base = lower.replace(/\.exe$/i, '')
  return PS_ALIASES[base] ?? base
}

function stripQuotes(token: string): string {
  const t = token.trim()
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1)
  }
  return t
}

function looksLikePathToken(token: string): boolean {
  const unquoted = stripQuotes(token)
  if (!unquoted || unquoted.startsWith('-')) return false
  return /^[a-zA-Z]:[\\/]?/.test(unquoted) || unquoted.startsWith('\\\\') || /%userprofile%|%windir%|%systemdrive%/i.test(unquoted)
}

function checkProtectedTarget(token: string, pathOpts: ProtectedPathOptions): boolean {
  const unquoted = stripQuotes(token)
  if (/^%systemdrive%\\?$/i.test(unquoted) || /^%windir%/i.test(unquoted) || /^%userprofile%\\?$/i.test(unquoted)) {
    return true
  }
  if (/^\$env:(?:systemdrive|windir|systemroot|userprofile)(?:\\?)$/i.test(unquoted)) {
    return true
  }
  if (!looksLikePathToken(unquoted)) return false
  return isProtectedPath(unquoted, pathOpts)
}

function elevate(current: CommandRiskLevel, target: CommandRiskLevel): CommandRiskLevel {
  const rank: Record<CommandRiskLevel, number> = { normal: 1, high: 2, blocked: 3 }
  return rank[target] > rank[current] ? target : current
}

function tokenizeSimpleCmd(line: string): string[] {
  const out: string[] = []
  let cur = ''
  let inQuotes = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === '"') {
      inQuotes = !inQuotes
      cur += ch
    } else if (!inQuotes && /\s/.test(ch)) {
      if (cur) {
        out.push(cur)
        cur = ''
      }
    } else {
      cur += ch
    }
  }
  if (cur) out.push(cur)
  return out
}

export async function analyzeCommand(
  shell: 'powershell' | 'cmd',
  command: string,
  options?: {
    astParser?: PowerShellAstParserFn
    protectedPaths?: ProtectedPathOptions
  }
): Promise<CommandAnalysisResult> {
  const trimmed = typeof command === 'string' ? command.trim() : ''
  const pathOpts = options?.protectedPaths ?? {}
  if (!trimmed) {
    return {
      shell,
      riskLevel: 'blocked',
      commands: [],
      reasons: ['命令内容不能为空'],
      parseErrors: ['空命令'],
      normalizedScript: ''
    }
  }

  let riskLevel: CommandRiskLevel = 'normal'
  const reasons: string[] = []
  const normalizedCommands: string[] = []

  const flag = (level: CommandRiskLevel, reason: string) => {
    riskLevel = elevate(riskLevel, level)
    if (!reasons.includes(reason)) reasons.push(reason)
  }

  if (shell === 'cmd') {
    const hasMetaChars = /[\r\n%^&|><]/.test(trimmed)
    if (hasMetaChars) {
      flag('high', 'CMD 命令包含环境变量展开、转义、管道、连接符或重定向字符，按高危处理')
    }
    const tokens = tokenizeSimpleCmd(trimmed)
    const cmdName = normalizeCmdName(tokens[0] ?? '')
    const args = tokens.slice(1)
    if (cmdName) normalizedCommands.push(cmdName)

    if (
      cmdName === 'format' ||
      cmdName === 'format.com' ||
      cmdName === 'diskpart' ||
      cmdName === 'bcdedit' ||
      (cmdName === 'vssadmin' && /\bdelete\b/i.test(trimmed) && /\bshadows\b/i.test(trimmed)) ||
      (cmdName === 'wbadmin' && /\bdelete\b/i.test(trimmed))
    ) {
      flag('blocked', `命令 "${cmdName}" 属于禁止执行的磁盘或系统引导破坏操作`)
    }

    if (cmdName === 'sc' && /\b(stop|delete|config)\b/i.test(trimmed) && /\b(windefend|mpssvc)\b/i.test(trimmed)) {
      flag('blocked', '禁止停止或破坏系统安全防护服务')
    }

    if (DESTRUCTIVE_COMMANDS.has(cmdName)) {
      for (const arg of args) {
        if (checkProtectedTarget(arg, pathOpts)) {
          flag('blocked', `禁止对受保护系统或应用路径执行写/删操作：${arg}`)
        }
      }
      if (args.some((a) => /^\/(?:s|q)$/i.test(a))) {
        flag('high', '包含递归或静默删除参数 (/s 或 /q)')
      }
    }

    if (cmdName === 'reg' && args.some((a) => /^(?:add|delete|import)$/i.test(a))) {
      flag('high', '涉及注册表写入或删除操作')
    }
    if (['icacls', 'takeown', 'schtasks'].includes(cmdName)) {
      flag('high', `涉及系统权限或计划任务变更（${cmdName}）`)
    }
    if (cmdName === 'net' && args.some((a) => /^(?:user|localgroup)$/i.test(a))) {
      flag('high', '涉及本地账号或用户组变更')
    }
    if (cmdName === 'netsh' && args.some((a) => /firewall/i.test(a))) {
      flag('high', '涉及系统防火墙配置变更')
    }
    if (DOWNLOAD_COMMANDS.has(cmdName)) {
      flag('high', '包含外部网络下载命令，请确认来源与用途')
    }
    if (/\b(?:powershell|pwsh)\b/i.test(trimmed) && /(?:^|\s)-e(?:nc(?:odedcommand)?)?\b/i.test(trimmed)) {
      flag('high', '包含编码执行参数 (-EncodedCommand)')
    }

    return {
      shell,
      riskLevel,
      commands: normalizedCommands,
      reasons,
      parseErrors: [],
      normalizedScript: trimmed
    }
  }

  // PowerShell AST 路径
  const parser = options?.astParser ?? parsePowerShellAst
  const ast = await parser(trimmed)

  if (ast.parseErrors.length > 0) {
    flag('high', `PowerShell 语法解析未通过，按高危处理：${ast.parseErrors[0]}`)
  }
  if (ast.hasScriptBlockCreate) {
    flag('high', '检测到动态脚本块构造 ([scriptblock]::Create)')
  }

  let hasDownloadCmd = false
  let hasExecOrWriteAfterDownload = ast.hasRedirection

  for (const cmd of ast.commands) {
    if (cmd.dynamicInvocation || !cmd.name) {
      flag('high', '检测到动态命令调用（如 & $var 或表达式调用）')
      continue
    }
    const norm = normalizeCmdName(cmd.name)
    normalizedCommands.push(norm)
    const argsText = cmd.args.join(' ')

    // 硬拒绝检查
    if (
      norm === 'format' ||
      norm === 'format.com' ||
      norm === 'format-volume' ||
      norm === 'diskpart' ||
      norm === 'clear-disk' ||
      norm === 'initialize-disk' ||
      norm === 'bcdedit' ||
      (norm === 'vssadmin' && /\bdelete\b/i.test(argsText) && /\bshadows\b/i.test(argsText)) ||
      (norm === 'wbadmin' && /\bdelete\b/i.test(argsText))
    ) {
      flag('blocked', `命令 "${norm}" 属于禁止执行的磁盘或引导破坏操作`)
    }

    if (norm === 'set-mppreference' && /disablerealtimemonitoring/i.test(argsText)) {
      flag('blocked', '禁止关闭 Windows Defender 实时防护')
    }

    if ((norm === 'stop-service' || norm === 'set-service') && /\b(windefend|mpssvc)\b/i.test(argsText)) {
      flag('blocked', '禁止停用或修改系统安全防护服务')
    }

    if (norm === 'start-process' && /-verb\s+['"]?runas['"]?/i.test(argsText)) {
      flag('blocked', '禁止在 shell_exec 中静默请求 RunAs 管理员提权')
    }

    if (DESTRUCTIVE_COMMANDS.has(norm)) {
      for (const arg of cmd.args) {
        if (checkProtectedTarget(arg, pathOpts)) {
          flag('blocked', `禁止对受保护系统或应用路径执行写/删操作：${arg}`)
        }
      }
      if (cmd.args.some((a) => /^-(?:r(?:ecurse)?|fo(?:rce)?)$/i.test(a))) {
        flag('high', `命令 "${norm}" 包含递归或强制删除参数`)
      }
    }

    // 高危检查
    if (norm === 'invoke-expression') {
      flag('high', '检测到 Invoke-Expression (iex) 动态执行')
      hasExecOrWriteAfterDownload = true
    }

    if (
      (norm === 'powershell' || norm === 'pwsh') &&
      cmd.args.some((a) => /^-e(?:nc(?:odedcommand)?)?$/i.test(a) || /^-ec$/i.test(a))
    ) {
      flag('high', '检测到 -EncodedCommand 编码执行参数')
      hasExecOrWriteAfterDownload = true
    }

    if (
      norm === 'reg' &&
      cmd.args.some((a) => /^(?:add|delete|import)$/i.test(a))
    ) {
      flag('high', '涉及注册表写入或删除操作')
    }

    if (
      ['set-itemproperty', 'new-itemproperty', 'remove-itemproperty'].includes(norm) &&
      /(?:hklm|hkcu|registry):/i.test(argsText)
    ) {
      flag('high', '涉及注册表项修改')
    }

    if (['stop-service', 'set-service', 'new-service', 'remove-service'].includes(norm)) {
      flag('high', `涉及系统服务变更（${norm}）`)
    }

    if (norm === 'netsh' && /firewall/i.test(argsText)) {
      flag('high', '涉及防火墙规则修改')
    }

    if (
      (norm === 'net' && cmd.args.some((a) => /^(?:user|localgroup)$/i.test(a))) ||
      ['icacls', 'takeown', 'schtasks', 'register-scheduledtask', 'unregister-scheduledtask'].includes(norm)
    ) {
      flag('high', `涉及账号、文件权限或计划任务修改（${norm}）`)
    }

    if (DOWNLOAD_COMMANDS.has(norm)) {
      hasDownloadCmd = true
      if (cmd.args.some((a) => /^-outfile$/i.test(a)) && /\.(?:exe|ps1|bat|cmd|vbs|msi)\b/i.test(argsText)) {
        hasExecOrWriteAfterDownload = true
      }
    }

    if (norm === 'powershell' || norm === 'pwsh' || norm === 'cmd' || norm === 'start-process') {
      hasExecOrWriteAfterDownload = true
    }
  }

  if (ast.hasRedirection) {
    // 校验输出重定向路径是否触及受保护位置
    const tokens = trimmed.split(/\s+/)
    for (let i = 0; i < tokens.length; i++) {
      if (/^(?:>|>>|1>|2>)$/.test(tokens[i]) && tokens[i + 1]) {
        if (checkProtectedTarget(tokens[i + 1], pathOpts)) {
          flag('blocked', `禁止向受保护路径输出重定向：${tokens[i + 1]}`)
        }
      }
    }
  }

  if (hasDownloadCmd && hasExecOrWriteAfterDownload) {
    flag('high', '检测到网络下载与脚本执行或可执行文件落地组合')
  }

  return {
    shell,
    riskLevel,
    commands: normalizedCommands,
    reasons,
    parseErrors: ast.parseErrors,
    normalizedScript: trimmed
  }
}
