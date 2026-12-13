import { spawn } from 'node:child_process'
import type { CommandRiskLevel } from '../../../shared/assistant.ts'
import { isProtectedPath, type ProtectedPathOptions } from '../../services/disk-cleaner/path-guard.ts'
import { buildSanitizedChildEnv, decodeOutputBytes, killWindowsProcessTree } from './shell-executor.ts'

export interface PythonExecutableInfo {
  command: string
  prefixArgs: string[]
  version: string
  executablePath: string
}

export interface PythonAstFacts {
  syntaxError?: string
  imports: string[]
  calls: string[]
  stringLiterals: string[]
  usedPythonAst: boolean
}

export type PythonAstAnalyzerFn = (code: string) => Promise<PythonAstFacts>

export interface PythonAnalysisResult {
  riskLevel: CommandRiskLevel
  imports: string[]
  calls: string[]
  reasons: string[]
  parseErrors: string[]
  usedPythonAst: boolean
}

let cachedPythonInfo: PythonExecutableInfo | null | undefined

export function clearPythonCacheForTests(): void {
  cachedPythonInfo = undefined
}

function runSubprocessCapture(
  cmd: string,
  args: string[],
  options: { stdinText?: string; timeoutMs?: number; env?: Record<string, string> }
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let settled = false
    const done = (code: number | null, stdout: string, stderr: string) => {
      if (settled) return
      settled = true
      resolve({ code, stdout, stderr })
    }

    const child = spawn(cmd, args, {
      shell: false,
      windowsHide: true,
      env: options.env ?? {
        ...buildSanitizedChildEnv(),
        PYTHONUTF8: '1',
        PYTHONIOENCODING: 'utf-8'
      },
      stdio: [options.stdinText !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe']
    })

    const timer = setTimeout(() => {
      killWindowsProcessTree(child.pid)
      done(null, '', 'timeout')
    }, options.timeoutMs ?? 4000)

    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    child.stdout?.on('data', (c: Buffer) => outChunks.push(c))
    child.stderr?.on('data', (c: Buffer) => errChunks.push(c))

    child.once('error', () => {
      clearTimeout(timer)
      done(null, '', '')
    })

    child.once('close', (code) => {
      clearTimeout(timer)
      done(
        code,
        decodeOutputBytes(Buffer.concat(outChunks)).trim(),
        decodeOutputBytes(Buffer.concat(errChunks)).trim()
      )
    })

    if (options.stdinText !== undefined && child.stdin) {
      child.stdin.write(options.stdinText, 'utf8')
      child.stdin.end()
    }
  })
}

export async function resolvePythonExecutable(
  env?: Record<string, string>
): Promise<PythonExecutableInfo | null> {
  if (cachedPythonInfo !== undefined && !env) {
    return cachedPythonInfo
  }

  const candidates =
    process.platform === 'win32'
      ? [
          { command: 'py', prefixArgs: ['-3'] },
          { command: 'python', prefixArgs: [] as string[] },
          { command: 'python3', prefixArgs: [] as string[] }
        ]
      : [
          { command: 'python3', prefixArgs: [] as string[] },
          { command: 'python', prefixArgs: [] as string[] }
        ]

  for (const cand of candidates) {
    const res = await runSubprocessCapture(
      cand.command,
      [...cand.prefixArgs, '-c', 'import sys; print(sys.version.split()[0]); print(sys.executable)'],
      { timeoutMs: 4000, env }
    )
    if (res.code !== 0 || !res.stdout) continue
    const lines = res.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    const version = lines[0] ?? ''
    const executablePath = lines[1] ?? ''
    if (!version.startsWith('3.') || !executablePath) continue
    if (/\\WindowsApps\\python/i.test(executablePath) && version === '') continue

    const info: PythonExecutableInfo = {
      command: cand.command,
      prefixArgs: cand.prefixArgs,
      version,
      executablePath
    }
    if (!env) cachedPythonInfo = info
    return info
  }

  if (!env) cachedPythonInfo = null
  return null
}

const PY_AST_INSPECT_SCRIPT = [
  'import ast, json, sys',
  'code = sys.stdin.read()',
  'out = {"syntaxError": None, "imports": [], "calls": [], "stringLiterals": [], "usedPythonAst": True}',
  'def dotted(node):',
  '    if isinstance(node, ast.Name): return node.id',
  '    if isinstance(node, ast.Attribute):',
  '        base = dotted(node.value)',
  '        return f"{base}.{node.attr}" if base else node.attr',
  '    return ""',
  'try:',
  '    tree = ast.parse(code)',
  'except SyntaxError as e:',
  '    out["syntaxError"] = f"line {e.lineno}: {e.msg}"',
  '    print(json.dumps(out, ensure_ascii=False))',
  '    sys.exit(0)',
  'imports, calls, strs = [], [], []',
  'for n in ast.walk(tree):',
  '    if isinstance(n, ast.Import):',
  '        for a in n.names: imports.append(a.name)',
  '    elif isinstance(n, ast.ImportFrom):',
  '        mod = n.module or ""',
  '        if mod: imports.append(mod)',
  '        for a in n.names:',
  '            if mod and a.name != "*": imports.append(f"{mod}.{a.name}")',
  '    elif isinstance(n, ast.Call):',
  '        d = dotted(n.func)',
  '        if d: calls.append(d)',
  '    elif isinstance(n, ast.Constant) and isinstance(n.value, str):',
  '        if len(n.value) <= 500: strs.append(n.value)',
  'out["imports"] = list(dict.fromkeys(imports))',
  'out["calls"] = list(dict.fromkeys(calls))',
  'out["stringLiterals"] = list(dict.fromkeys(strs))',
  'print(json.dumps(out, ensure_ascii=False))'
].join('\n')

function fallbackRegexAnalyze(code: string): PythonAstFacts {
  const imports = new Set<string>()
  const calls = new Set<string>()
  const stringLiterals = new Set<string>()

  const importRe = /^\s*(?:import|from)\s+([a-zA-Z_][a-zA-Z0-9_.]*)/gm
  let m: RegExpExecArray | null
  while ((m = importRe.exec(code)) !== null) imports.add(m[1])

  const callRe = /\b([a-zA-Z_][a-zA-Z0-9_.]*)\s*\(/g
  while ((m = callRe.exec(code)) !== null) calls.add(m[1])

  const strRe = /(["'])((?:\\.|(?!\1).){1,400})\1/g
  while ((m = strRe.exec(code)) !== null) stringLiterals.add(m[2])

  return {
    imports: [...imports],
    calls: [...calls],
    stringLiterals: [...stringLiterals],
    usedPythonAst: false
  }
}

async function runBuiltinPythonAst(code: string): Promise<PythonAstFacts> {
  const py = await resolvePythonExecutable()
  if (!py) return fallbackRegexAnalyze(code)

  const res = await runSubprocessCapture(py.command, [...py.prefixArgs, '-I', '-c', PY_AST_INSPECT_SCRIPT], {
    stdinText: code,
    timeoutMs: 5000
  })
  if (res.code !== 0 || !res.stdout) {
    return fallbackRegexAnalyze(code)
  }
  try {
    const parsed = JSON.parse(res.stdout) as Partial<PythonAstFacts>
    return {
      syntaxError: typeof parsed.syntaxError === 'string' ? parsed.syntaxError : undefined,
      imports: Array.isArray(parsed.imports) ? parsed.imports.map(String) : [],
      calls: Array.isArray(parsed.calls) ? parsed.calls.map(String) : [],
      stringLiterals: Array.isArray(parsed.stringLiterals) ? parsed.stringLiterals.map(String) : [],
      usedPythonAst: true
    }
  } catch {
    return fallbackRegexAnalyze(code)
  }
}

const HIGH_IMPORTS = new Set(['subprocess', 'ctypes', 'winreg', 'msvcrt', 'socket', 'pty', 'webbrowser'])

const HIGH_CALLS = new Set([
  'eval', 'exec', 'compile', '__import__',
  'builtins.eval', 'builtins.exec', 'builtins.__import__',
  'importlib.import_module',
  'os.system', 'os.popen', 'os.startfile', 'os.spawnl', 'os.spawnv', 'os.execl', 'os.execv',
  'os.remove', 'os.unlink', 'os.rmdir', 'os.removedirs',
  'shutil.rmtree'
])

const DESTRUCTIVE_FILE_CALLS = new Set([
  'os.remove', 'os.unlink', 'os.rmdir', 'os.removedirs',
  'shutil.rmtree', 'unlink', 'rmdir', 'open',
  'os.system', 'subprocess.run', 'subprocess.popen', 'subprocess.call'
])

const HARD_BLOCKED_LITERAL_RE =
  /\b(?:set-mppreference|disablerealtimemonitoring|diskpart|bcdedit|vssadmin\s+delete|cipher\s+\/w|format\s+[a-z]:)\b/i

const PROTECTED_WIN_PATH_RE =
  /(?:^[a-zA-Z]:[\\/](?:windows|program files|program files \(x86\)|programdata\\microsoft)(?:[\\/]|$)|\\system32\\|^(?:hklm|hkey_local_machine)\\)/i

const INTERNAL_URL_LITERAL_RE =
  /https?:\/\/(?:localhost|127\.\d+\.\d+\.\d+|169\.254\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[0-1])\.\d+\.\d+|\[::1\])/i

function isLiteralProtectedPath(lit: string, protectedPaths?: ProtectedPathOptions): boolean {
  const trimmed = lit.trim()
  if (PROTECTED_WIN_PATH_RE.test(trimmed)) return true
  if (/^[a-zA-Z]:[\\/]/.test(trimmed) || /^(?:\\\\|\/\/)/.test(trimmed)) {
    return isProtectedPath(trimmed, protectedPaths)
  }
  return false
}

export async function analyzePythonScript(
  code: string,
  options?: {
    protectedPaths?: ProtectedPathOptions
    pythonAstAnalyzer?: PythonAstAnalyzerFn
  }
): Promise<PythonAnalysisResult> {
  const facts = options?.pythonAstAnalyzer
    ? await options.pythonAstAnalyzer(code)
    : await runBuiltinPythonAst(code)

  const reasons: string[] = []
  const parseErrors: string[] = []
  let riskLevel: CommandRiskLevel = 'normal'

  const escalate = (level: CommandRiskLevel, reason: string) => {
    if (level === 'blocked') riskLevel = 'blocked'
    else if (level === 'high' && riskLevel !== 'blocked') riskLevel = 'high'
    if (!reasons.includes(reason)) reasons.push(reason)
  }

  if (facts.syntaxError) {
    parseErrors.push(facts.syntaxError)
    escalate('high', `Python 语法解析失败（${facts.syntaxError}），请人工审阅脚本`)
  }

  if (!facts.usedPythonAst) {
    reasons.push('未通过 Python AST 解析，已启用静态特征审查')
  }

  const lowerCalls = facts.calls.map((c) => c.toLowerCase())
  const hasDestructiveCall = lowerCalls.some(
    (c) => DESTRUCTIVE_FILE_CALLS.has(c) || c.endsWith('.unlink') || c.endsWith('.rmdir') || c.startsWith('subprocess.')
  )

  for (const imp of facts.imports) {
    const top = imp.split('.')[0].toLowerCase()
    if (HIGH_IMPORTS.has(top)) {
      escalate('high', `引入高危系统/进程/网络模块：${imp}`)
    }
  }

  for (const call of facts.calls) {
    const lc = call.toLowerCase()
    if (HIGH_CALLS.has(lc) || lc.startsWith('subprocess.') || lc.endsWith('.unlink') || lc.endsWith('.rmdir')) {
      escalate('high', `调用敏感函数或进程执行 API：${call}`)
    }
  }

  for (const lit of facts.stringLiterals) {
    if (HARD_BLOCKED_LITERAL_RE.test(lit)) {
      escalate('blocked', `脚本包含高危系统破坏指令特征：${lit.slice(0, 80)}`)
      continue
    }
    if (hasDestructiveCall && isLiteralProtectedPath(lit, options?.protectedPaths)) {
      escalate('blocked', `禁止对受保护系统或应用数据路径执行敏感写入/删除操作：${lit}`)
      continue
    }
    if (INTERNAL_URL_LITERAL_RE.test(lit)) {
      escalate('high', `脚本包含疑似内网/本机回环地址访问：${lit.slice(0, 120)}`)
    }
  }

  return {
    riskLevel,
    imports: facts.imports,
    calls: facts.calls,
    reasons,
    parseErrors,
    usedPythonAst: facts.usedPythonAst
  }
}
