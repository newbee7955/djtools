import path from 'node:path'
import fs from 'node:fs'
import { promisify } from 'node:util'

// Match realpathSync's path representation when storing a selection. The native
// fs.promises.realpath expands a mapped drive letter to its UNC share on Windows.
const selectedPath = promisify(fs.realpath)

export function ownWorkspace(id: string, requested?: string): string {
  if (id === 'markdown-editor' && requested === 'knowledge-base') return 'knowledge-base'
  if (requested !== undefined && requested !== id) throw Error('工作区未获授权')
  return id
}
export class DirectorySelections {
  private selected = new WeakMap<object, { scope: string; directory: string; real: string; expires: number }>()
  async remember(frame: object, scope: string, directory: string): Promise<void> {
    const selection = { scope, directory, real: '', expires: 0 }
    this.selected.set(frame, selection)
    selection.real = await selectedPath(directory)
    selection.expires = Date.now() + 120000
  }
  clear(frame: object): void {
    this.selected.delete(frame)
  }
  async consume(frame: object, scope: string, directory: string): Promise<string | undefined> {
    const match = this.selected.get(frame)
    if (!match || match.scope !== scope || match.expires < Date.now() || match.directory !== directory) return
    let real: string
    try {
      real = await selectedPath(directory)
      if (path.relative(match.real, real) !== '' || !(await fs.promises.stat(real)).isDirectory()) return
    } catch {
      return
    }
    // A second request, new selection, or navigation may have invalidated this grant during I/O.
    if (this.selected.get(frame) !== match || match.expires < Date.now()) return
    this.selected.delete(frame)
    return real
  }
}

function childParts(relative: string, internal: boolean): string[] {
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
  return parts
}

function checkChild(root: string, real: string): void {
  const checked = path.relative(root, real)
  if (checked.startsWith('..' + path.sep) || checked === '..' || path.isAbsolute(checked))
    throw Error('路径不在工作区内')
}

// Reads require existing children. Keep the same component and link checks as mutations,
// but never wait for a mapped drive on Electron's main thread.
export async function workspaceChildForRead(root: string, relative: string, scannedRoot?: string): Promise<string> {
  const parts = childParts(relative, false)
  const canonicalRoot = scannedRoot ?? await fs.promises.realpath(root)
  // Keep using the selected drive. Each child must still resolve inside the share
  // we scanned, even if Windows has since remapped that drive letter.
  let current = scannedRoot ? root : canonicalRoot
  for (const part of parts) {
    current = path.join(current, part)
    if ((await fs.promises.lstat(current)).isSymbolicLink()) throw Error('工作区不支持链接路径')
    checkChild(canonicalRoot, await fs.promises.realpath(current))
  }
  return current
}

export function workspaceChild(root: string, relative: string, internal = false): string {
  const parts = childParts(relative, internal)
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
    checkChild(canonicalRoot, fs.realpathSync(current))
  }
  return current
}
