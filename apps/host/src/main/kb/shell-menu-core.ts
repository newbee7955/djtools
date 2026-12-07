import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const KB_SHELL_REG_KEY = 'HKCU\\Software\\Classes\\*\\shell\\DoujiaoKB'
export const KB_SHELL_CMD_KEY = `${KB_SHELL_REG_KEY}\\command`

export type ExecRegFn = (file: string, args: string[]) => Promise<unknown>

function sanitizeExePath(exePath: string): string {
  return String(exePath ?? '')
    .replace(/[\u0000-\u001f"]/g, '')
    .trim()
}

/** Build `reg.exe` argument arrays for registering or removing the HKCU Explorer context menu entry. */
export function buildContextMenuRegCommands(exePath: string): {
  addLabel: string[]
  addIcon: string[]
  addCommand: string[]
  deleteKey: string[]
} {
  const safeExe = sanitizeExePath(exePath)
  return {
    addLabel: ['add', KB_SHELL_REG_KEY, '/ve', '/t', 'REG_SZ', '/d', '收录到豆角知识库', '/f'],
    addIcon: ['add', KB_SHELL_REG_KEY, '/v', 'Icon', '/t', 'REG_SZ', '/d', `"${safeExe}",0`, '/f'],
    addCommand: ['add', KB_SHELL_CMD_KEY, '/ve', '/t', 'REG_SZ', '/d', `"${safeExe}" --kb-ingest="%1"`, '/f'],
    deleteKey: ['delete', KB_SHELL_REG_KEY, '/f']
  }
}

const defaultExecReg: ExecRegFn = async (file, args) => {
  if (process.platform !== 'win32') return undefined
  return execFileAsync(file, args, { windowsHide: true })
}

/** Synchronize the Explorer HKCU context menu entry for ingesting files into the knowledge base. */
export async function syncContextMenuRegistry(
  enabled: boolean,
  exePath: string,
  execFn: ExecRegFn = defaultExecReg
): Promise<void> {
  const safeExe = sanitizeExePath(exePath)
  const cmds = buildContextMenuRegCommands(safeExe)
  if (enabled) {
    if (!safeExe) {
      throw new Error('可执行文件路径不能为空')
    }
    await execFn('reg', cmds.addLabel)
    await execFn('reg', cmds.addIcon)
    await execFn('reg', cmds.addCommand)
  } else {
    try {
      await execFn('reg', cmds.deleteKey)
    } catch {
      // Key may already be absent
    }
  }
}
