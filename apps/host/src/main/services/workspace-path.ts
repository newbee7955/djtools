import path from 'node:path'
import fs from 'node:fs'

export function ownWorkspace(id: string, requested?: string): string {
  if (requested !== undefined && requested !== id) throw Error('工作区未获授权')
  return id
}
export class DirectorySelections {
  private selected = new WeakMap<object, { scope: string; directory: string; expires: number }>()
  remember(frame: object, scope: string, directory: string): void {
    this.selected.set(frame, { scope, directory: fs.realpathSync(directory), expires: Date.now() + 120000 })
  }
  clear(frame: object): void {
    this.selected.delete(frame)
  }
  consume(frame: object, scope: string, directory: string): boolean {
    const match = this.selected.get(frame)
    if (!match || match.scope !== scope || match.expires < Date.now() || typeof directory !== 'string')
      return false
    let real: string
    try {
      real = fs.realpathSync(directory)
    } catch {
      return false
    }
    if (path.relative(match.directory, real) !== '' || !fs.statSync(real).isDirectory()) return false
    this.selected.delete(frame)
    return true
  }
}
export function workspaceChild(root: string, relative: string, internal = false): string {
  if (
    typeof relative !== 'string' ||
    !relative ||
    relative.length > 4096 ||
    path.isAbsolute(relative) ||
    path.win32.isAbsolute(relative)
  )
    throw Error('无效的工作区相对路径')
  const parts = relative.split(/[\\/]/)
  for (const part of parts) {
    if (
      !part ||
      part === '.' ||
      part === '..' ||
      /[:*?"<>|\u0000-\u001f]/.test(part) ||
      /[. ]$/.test(part) ||
      /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part) ||
      (!internal && /^(\.git|\.history)$/i.test(part))
    )
      throw Error('无效的工作区相对路径')
  }
  const canonicalRoot = fs.realpathSync(root)
  let current = canonicalRoot
  for (const part of parts) {
    current = path.join(current, part)
    let info
    try {
      info = fs.lstatSync(current)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    if (info.isSymbolicLink()) throw Error('工作区不支持链接路径')
    const checked = path.relative(canonicalRoot, fs.realpathSync(current))
    if (checked.startsWith('..' + path.sep) || checked === '..' || path.isAbsolute(checked))
      throw Error('路径不在工作区内')
  }
  return current
}
