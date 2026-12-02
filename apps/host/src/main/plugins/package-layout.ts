import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, readdir, rename } from 'node:fs/promises'
import { join } from 'node:path'
import semver from 'semver'
import { isSafeSegment, resolveChildPath } from '../security/local-path.ts'

export function validatePackageIdentity(id: unknown, version: unknown): void {
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id) || !isSafeSegment(id)) throw new Error('插件标识无效')
  if (typeof version !== 'string' || !/^\d/.test(version) || !isSafeSegment(version) || !semver.valid(version)) throw new Error('插件版本无效')
}

async function packageDigest(root: string): Promise<string> {
  const hash = createHash('sha256')
  async function visit(dir: string, prefix: string): Promise<void> {
    for (const name of (await readdir(dir)).sort()) {
      const file = resolveChildPath(root, prefix + name)
      const stat = await lstat(file)
      hash.update(JSON.stringify([prefix + name, stat.isDirectory() ? 'dir' : 'file', stat.isFile() ? stat.size : null]))
      if (stat.isDirectory()) await visit(file, prefix + name + '/')
      else if (stat.isFile()) { for await (const chunk of createReadStream(file)) hash.update(chunk) }
      else throw new Error('不支持的插件文件类型')
    }
  }
  await visit(root, '')
  return hash.digest('hex')
}

export async function commitPackage(root: string, unpacked: string, manifest: { id: string; version: string; entrypoints?: { ui?: string } }): Promise<string> {
  validatePackageIdentity(manifest.id, manifest.version)
  const entry = resolveChildPath(unpacked, manifest.entrypoints?.ui ?? 'index.html')
  if (!(await lstat(entry)).isFile()) throw new Error('插件缺少界面入口')
  const versions = resolveChildPath(root, join(manifest.id, 'versions'))
  await mkdir(versions, { recursive: true })
  const target = resolveChildPath(root, join(manifest.id, 'versions', manifest.version))
  try {
    await rename(unpacked, target)
  } catch (error) {
    if (!['EEXIST','ENOTEMPTY','EPERM','EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    if (!(await lstat(target)).isDirectory()) throw error
    const [source, installed] = await Promise.all([packageDigest(unpacked), packageDigest(target)])
    if (source !== installed) throw new Error('此插件版本已存在且内容不同，请提高版本号')
  }
  return target
}
