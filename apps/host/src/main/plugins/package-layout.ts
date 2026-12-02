import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import semver from 'semver'
import { isSafeSegment, resolveChildPath } from '../security/local-path.ts'

export function validatePackageIdentity(id: unknown, version: unknown): void {
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(id) || !isSafeSegment(id)) throw new Error('插件标识无效')
  if (typeof version !== 'string' || !/^\d/.test(version) || !isSafeSegment(version) || !semver.valid(version)) throw new Error('插件版本无效')
}

function packageDigest(root: string): string {
  const hash = createHash('sha256')
  function visit(dir: string, prefix: string) {
    for (const name of readdirSync(dir).sort()) {
      const file = resolveChildPath(root, prefix + name)
      const stat = lstatSync(file)
      hash.update(JSON.stringify([prefix + name, stat.isDirectory() ? 'dir' : 'file', stat.isFile() ? stat.size : null]))
      if (stat.isDirectory()) visit(file, prefix + name + '/')
      else if (stat.isFile()) hash.update(readFileSync(file))
      else throw new Error('不支持的插件文件类型')
    }
  }
  visit(root, '')
  return hash.digest('hex')
}

export function commitPackage(root: string, unpacked: string, manifest: { id: string; version: string; entrypoints?: { ui?: string } }): string {
  validatePackageIdentity(manifest.id, manifest.version)
  const entry = resolveChildPath(unpacked, manifest.entrypoints?.ui ?? 'index.html')
  if (!lstatSync(entry).isFile()) throw new Error('插件缺少界面入口')
  const versions = resolveChildPath(root, join(manifest.id, 'versions'))
  mkdirSync(versions, { recursive: true })
  const target = resolveChildPath(root, join(manifest.id, 'versions', manifest.version))
  if (existsSync(target)) {
    if (packageDigest(unpacked) !== packageDigest(target)) throw new Error('此插件版本已存在且内容不同，请提高版本号')
  } else {
    renameSync(unpacked, target)
  }
  return target
}
