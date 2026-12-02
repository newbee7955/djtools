import { createHash } from 'node:crypto'
import semver from 'semver'
import type { RegistryData, RegistryRelease } from './registry-client'
import type { PluginCapability, PluginEngines } from '@doujiao/plugin-sdk'
export interface BundledPlugin {
  id: string
  version: string
  publisher: string
  name: string
  description: string
  icon?: string
  changelog?: string
  permissions: PluginCapability[]
  engines: PluginEngines
  size: number
  sha256: string
}
export function verifyBundled(bytes: Buffer, record: BundledPlugin) {
  if (bytes.length !== record.size || createHash('sha256').update(bytes).digest('hex') !== record.sha256)
    throw Error('内置插件完整性校验失败')
}
export function needsBundledUpgrade(
  local: { id: string; version: string; publisher?: string; isDev?: boolean } | undefined,
  record: BundledPlugin,
) {
  return Boolean(
    local &&
      !local.isDev &&
      local.id === record.id &&
      local.publisher === record.publisher &&
      semver.valid(local.version) &&
      semver.lt(local.version, record.version),
  )
}
export function withBundled(input: RegistryData, bundled: BundledPlugin[]): RegistryData {
  const plugins = input.plugins.map((p) => ({ ...p, releases: [...p.releases] }))
  for (const b of bundled) {
    let item = plugins.find((p) => p.id === b.id)
    if (!item) {
      item = {
        id: b.id,
        name: b.name,
        publisher: b.publisher,
        description: b.description,
        icon: b.icon,
        releases: [],
      }
      plugins.push(item)
    }
    if (item.publisher !== b.publisher) continue
    const release: RegistryRelease = {
      version: b.version,
      channel: 'stable',
      publishedAt: '',
      changelog: b.changelog ?? '',
      engines: b.engines,
      permissions: b.permissions,
      artifacts: [{ platform: 'all', arch: 'all', url: '', size: b.size, sha256: b.sha256, signature: '' }],
    }
    item.releases = [...item.releases.filter((r) => r.version !== b.version), release].sort((a, c) =>
      semver.gt(a.version, c.version) ? -1 : semver.lt(a.version, c.version) ? 1 : 0,
    )
  }
  return { ...input, plugins }
}
