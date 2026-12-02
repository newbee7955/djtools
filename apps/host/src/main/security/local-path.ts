import { lstatSync, realpathSync } from 'node:fs'
import path from 'node:path'

const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i

export function isSafeSegment(name: string): boolean {
  return Boolean(name && !/[\x00-\x1f<>:"/\\|?*]/.test(name) && !/[. ]$/.test(name) && !reserved.test(name))
}

/** Return a path under the actual selected directory. Links/junctions in child paths are never followed. */
export function resolveChildPath(root: string, child: string): string {
  if (typeof child !== 'string') throw new Error('无效的相对路径')
  const parts = child.split(/[\\/]/)
  if (!parts.every(isSafeSegment) || lstatSync(root).isSymbolicLink()) throw new Error('路径不在授权目录内')
  let current = realpathSync.native(root)
  for (const part of parts) {
    current = path.join(current, part)
    try {
      if (lstatSync(current).isSymbolicLink()) throw new Error('路径包含未授权链接')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
  }
  return current
}
