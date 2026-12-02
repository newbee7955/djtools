import { lstat, open, stat, unlink } from 'node:fs/promises'
import { basename } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { ZipArchive } from 'archiver'

export async function writeShelfZip(files: string[], destination: string): Promise<void> {
  const inputs = await Promise.all(
    files.map(async (file) => ({ file, directory: (await stat(file)).isDirectory() }))
  )
  const handle = await open(destination, 'wx', 0o600)
  const identity = await handle.stat({ bigint: true })
  const archive = new ZipArchive({ zlib: { level: 8 } })
  archive.on('warning', (error) => archive.destroy(error))
  const writing = pipeline(archive, handle.createWriteStream())
  try {
    for (const { file, directory } of inputs) {
      const name = basename(file)
      if (directory) {
        archive.append(Buffer.alloc(0), { name: name + '/', type: 'directory' })
        archive.directory(file, name)
      } else {
        archive.file(file, { name })
      }
    }
    await Promise.all([writing, archive.finalize()])
  } catch (error) {
    archive.destroy()
    await writing.catch(() => {})
    await handle.close()
    const current = await lstat(destination, { bigint: true }).catch(() => null)
    if (current && current.dev === identity.dev && current.ino === identity.ino) await unlink(destination)
    throw error
  }
}
