import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const KB_SHELL_REG_KEY = 'HKCU\\Software\\Classes\\*\\shell\\DoujiaoKB'
export const KB_SHELL_CMD_KEY = `${KB_SHELL_REG_KEY}\\command`
export const KB_SHELL_DIR_REG_KEY = 'HKCU\\Software\\Classes\\Directory\\shell\\DoujiaoKB'
export const KB_SHELL_DIR_CMD_KEY = `${KB_SHELL_DIR_REG_KEY}\\command`
export const KB_SHELL_BG_REG_KEY = 'HKCU\\Software\\Classes\\Directory\\Background\\shell\\DoujiaoKB'
export const KB_SHELL_BG_CMD_KEY = `${KB_SHELL_BG_REG_KEY}\\command`

export type ExecRegFn = (file: string, args: string[]) => Promise<unknown>

function sanitizeExePath(exePath: string): string {
  return String(exePath ?? '')
    .replace(/[\u0000-\u001f"]/g, '')
    .trim()
}

/** Build `reg.exe` argument arrays for registering or removing the HKCU Explorer context menu entries (files, folders, and folder background). */
export function buildContextMenuRegCommands(exePath: string): {
  addLabel: string[]
  addIcon: string[]
  addCommand: string[]
  deleteKey: string[]
  addDirLabel: string[]
  addDirIcon: string[]
  addDirCommand: string[]
  deleteDirKey: string[]
  addBgLabel: string[]
  addBgIcon: string[]
  addBgCommand: string[]
  deleteBgKey: string[]
} {
  const safeExe = sanitizeExePath(exePath)
  return {
    addLabel: ['add', KB_SHELL_REG_KEY, '/ve', '/t', 'REG_SZ', '/d', '收录到豆角知识库', '/f'],
    addIcon: ['add', KB_SHELL_REG_KEY, '/v', 'Icon', '/t', 'REG_SZ', '/d', `"${safeExe}",0`, '/f'],
    addCommand: ['add', KB_SHELL_CMD_KEY, '/ve', '/t', 'REG_SZ', '/d', `"${safeExe}" --kb-ingest="%1"`, '/f'],
    deleteKey: ['delete', KB_SHELL_REG_KEY, '/f'],
    addDirLabel: ['add', KB_SHELL_DIR_REG_KEY, '/ve', '/t', 'REG_SZ', '/d', '收录到豆角知识库', '/f'],
    addDirIcon: ['add', KB_SHELL_DIR_REG_KEY, '/v', 'Icon', '/t', 'REG_SZ', '/d', `"${safeExe}",0`, '/f'],
    addDirCommand: ['add', KB_SHELL_DIR_CMD_KEY, '/ve', '/t', 'REG_SZ', '/d', `"${safeExe}" --kb-ingest="%1"`, '/f'],
    deleteDirKey: ['delete', KB_SHELL_DIR_REG_KEY, '/f'],
    addBgLabel: ['add', KB_SHELL_BG_REG_KEY, '/ve', '/t', 'REG_SZ', '/d', '收录到豆角知识库', '/f'],
    addBgIcon: ['add', KB_SHELL_BG_REG_KEY, '/v', 'Icon', '/t', 'REG_SZ', '/d', `"${safeExe}",0`, '/f'],
    addBgCommand: ['add', KB_SHELL_BG_CMD_KEY, '/ve', '/t', 'REG_SZ', '/d', `"${safeExe}" --kb-ingest="%V"`, '/f'],
    deleteBgKey: ['delete', KB_SHELL_BG_REG_KEY, '/f']
  }
}

const defaultExecReg: ExecRegFn = async (file, args) => {
  if (process.platform !== 'win32') return undefined
  return execFileAsync(file, args, { windowsHide: true })
}

/** Synchronize the Explorer HKCU context menu entries for ingesting files and directories into the knowledge base. */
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
    await execFn('reg', cmds.addDirLabel)
    await execFn('reg', cmds.addDirIcon)
    await execFn('reg', cmds.addDirCommand)
    await execFn('reg', cmds.addBgLabel)
    await execFn('reg', cmds.addBgIcon)
    await execFn('reg', cmds.addBgCommand)
  } else {
    for (const delCmd of [cmds.deleteKey, cmds.deleteDirKey, cmds.deleteBgKey]) {
      try {
        await execFn('reg', delCmd)
      } catch {
        // Key may already be absent
      }
    }
  }
}
