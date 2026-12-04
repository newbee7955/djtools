import { spawn } from 'node:child_process'
import path from 'node:path'
import { createInterface } from 'node:readline'
import type { WorkspaceFileItem } from '@doujiao/plugin-sdk'

// Read directory entries in large Windows batches and deliver them as they arrive.
export async function listWindowsNetworkAlbum(
  reader: string,
  root: string,
  extensions: Set<string> | null,
  signal: AbortSignal,
  onFile: (file: WorkspaceFileItem) => void
): Promise<WorkspaceFileItem[] | null> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const files: WorkspaceFileItem[] = []
    const child = spawn(reader, [root], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      signal,
    })
    // Limit periods with no response, not the total duration of a large scan.
    const idle = setTimeout(() => {
      child.kill()
      reject(Error('网络相册目录长时间无响应'))
    }, 120_000)
    child.stdout.on('data', () => idle.refresh())
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    lines.on('line', line => {
      const [size, mtime, relativePath] = line.split('|')
      if (!relativePath || (extensions && !extensions.has(path.extname(relativePath).toLowerCase()))) return
      const file = {
        name: path.posix.basename(relativePath), relativePath, size: Number(size),
        updatedAt: Number(mtime), isDirectory: false,
      }
      files.push(file)
      onFile(file)
    })
    child.once('error', (err: NodeJS.ErrnoException) => {
      clearTimeout(idle)
      // Dev builds without the helper can still use the portable scanner.
      if (err.code === 'ENOENT' || err.code === 'EACCES') resolve(null)
      else reject(err)
    })
    child.once('close', code => {
      clearTimeout(idle)
      if (code === 0) resolve(files.sort((a, b) => b.updatedAt - a.updatedAt))
      else reject(Error('无法读取网络相册目录'))
    })
  })
}
