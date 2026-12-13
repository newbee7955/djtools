import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { analyzePythonScript, resolvePythonExecutable } from '../src/main/assistant/safety/python-guard.ts'
import { createPythonRunTool } from '../src/main/assistant/tools/python-tool.ts'
import { AssistantToolRegistry } from '../src/main/assistant/tools/registry.ts'

test('analyzePythonScript classifies normal, high-risk, syntax-error, and blocked scripts accurately', async () => {
  // Deterministic AST-fact analyzer tests (independent of local Python installation)
  const normal = await analyzePythonScript('import json\nprint(json.dumps({"ok": True}))', {
    pythonAstAnalyzer: async () => ({
      imports: ['json'],
      calls: ['print', 'json.dumps'],
      stringLiterals: ['ok'],
      usedPythonAst: true
    })
  })
  assert.equal(normal.riskLevel, 'normal')

  const highSubprocess = await analyzePythonScript('import subprocess\nsubprocess.run(["whoami"])', {
    pythonAstAnalyzer: async () => ({
      imports: ['subprocess'],
      calls: ['subprocess.run'],
      stringLiterals: ['whoami'],
      usedPythonAst: true
    })
  })
  assert.equal(highSubprocess.riskLevel, 'high')

  const highEval = await analyzePythonScript('eval("1+1")', {
    pythonAstAnalyzer: async () => ({
      imports: [],
      calls: ['eval'],
      stringLiterals: ['1+1'],
      usedPythonAst: true
    })
  })
  assert.equal(highEval.riskLevel, 'high')

  const highSyntax = await analyzePythonScript('def broken(:', {
    pythonAstAnalyzer: async () => ({
      syntaxError: 'line 1: invalid syntax',
      imports: [],
      calls: [],
      stringLiterals: [],
      usedPythonAst: true
    })
  })
  assert.equal(highSyntax.riskLevel, 'high')
  assert.equal(highSyntax.parseErrors.length, 1)

  const blockedProtected = await analyzePythonScript('import os\nos.remove("C:\\\\Windows\\\\win.ini")', {
    protectedPaths: { userDataDir: 'D:\\SafeApp\\UserData' },
    pythonAstAnalyzer: async () => ({
      imports: ['os'],
      calls: ['os.remove'],
      stringLiterals: ['C:\\Windows\\win.ini'],
      usedPythonAst: true
    })
  })
  assert.equal(blockedProtected.riskLevel, 'blocked')

  const blockedUserData = await analyzePythonScript('import shutil\nshutil.rmtree("D:\\\\SafeApp\\\\UserData\\\\db")', {
    protectedPaths: { userDataDir: 'D:\\SafeApp\\UserData' },
    pythonAstAnalyzer: async () => ({
      imports: ['shutil'],
      calls: ['shutil.rmtree'],
      stringLiterals: ['D:\\SafeApp\\UserData\\db'],
      usedPythonAst: true
    })
  })
  assert.equal(blockedUserData.riskLevel, 'blocked')
})

test('real Python 3 AST check & python_run execution when Python 3 is installed on machine', async (t) => {
  const py = await resolvePythonExecutable()
  if (!py) {
    t.skip('本机未安装 Python 3，跳过真实 Python 子进程执行测试')
    return
  }

  // Real Python AST analysis check
  const realNormal = await analyzePythonScript('import math\nprint(math.sqrt(16))')
  assert.equal(realNormal.riskLevel, 'normal')
  assert.equal(realNormal.usedPythonAst, true)

  const realHigh = await analyzePythonScript('import ctypes\nprint(ctypes.windll)')
  assert.equal(realHigh.riskLevel, 'high')
  assert.equal(realHigh.usedPythonAst, true)

  const root = await mkdtemp(path.join(tmpdir(), 'dj-pytool-'))
  const workDir = path.join(root, 'work')
  const logsDir = path.join(root, 'logs')
  await mkdir(workDir, { recursive: true })
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })

  // Inject fake secret into parent env to ensure buildSanitizedChildEnv filters it out
  process.env.OPENAI_API_KEY = 'sk-secret-parent-leak-test'
  t.after(() => {
    delete process.env.OPENAI_API_KEY
  })

  let seq = 0
  const reg = new AssistantToolRegistry({ isPluginEnabled: () => true })
  reg.register(
    createPythonRunTool({
      getAuthorizedDirs: () => [workDir],
      getLogsDir: () => logsDir,
      nextSeq: () => ++seq
    })
  )

  const res = await reg.executeDirect(
    'python_run',
    {
      purpose: '生成统计结果文件并检查环境变量隔离',
      cwd: workDir,
      code: [
        'import json, os',
        'has_secret = "OPENAI_API_KEY" in os.environ',
        'with open("out.json", "w", encoding="utf-8") as f:',
        '    json.dump({"sum": 15, "has_secret": has_secret}, f)',
        'print("DONE", has_secret)'
      ].join('\n')
    },
    { runId: 'run-py', stepId: 's1' }
  )

  assert.equal(res.output.exitCode, 0)
  assert.match(res.output.stdout, /DONE False/)
  assert.equal(res.artifacts?.length, 1)
  assert.ok(res.artifacts?.[0].path.endsWith('out.json'))
  const outJson = JSON.parse(await readFile(path.join(workDir, 'out.json'), 'utf8'))
  assert.deepEqual(outJson, { sum: 15, has_secret: false })
})
