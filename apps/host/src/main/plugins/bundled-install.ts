import { app } from 'electron'
import { readPluginArchive } from './plugin-archive.ts'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { PluginManager } from './plugin-manager'
import records from './bundled-plugins.json'
import { needsBundledUpgrade, verifyBundled, type BundledPlugin } from './bundled-policy.ts'
export const bundledPlugins = records as unknown as BundledPlugin[]
export async function installBundled(entry: BundledPlugin) {
  if (!bundledPlugins.some((p) => p === entry)) throw Error('未登记的内置插件')
  const file = entry.id + '-v' + entry.version + '.zip'
  const paths = app.isPackaged
    ? [join(process.resourcesPath, 'registry', 'bundled', file)]
    : [
        resolve(app.getAppPath(), '../../registry/bundled', file),
        resolve(process.cwd(), 'registry/bundled', file),
      ]
  const location = paths.find(existsSync)
  if (!location) throw Error('内置插件文件缺失')
  const bytes = await readPluginArchive(location)
  verifyBundled(bytes, entry)
  const pm = PluginManager.getInstance(),
    wasDisabled = pm.getPluginState(entry.id)?.enabled === false
  try {
    return await pm.installFromZip(bytes, entry)
  } finally {
    if (wasDisabled && pm.getPluginState(entry.id)?.enabled === true) pm.togglePlugin(entry.id, false)
  }
}
export async function upgradeInstalledBundles() {
  const installed = PluginManager.getInstance().listAllPlugins()
  for (const record of bundledPlugins) {
    if (
      !needsBundledUpgrade(
        installed.find((p) => p.id === record.id),
        record,
      )
    )
      continue
    try {
      await installBundled(record)
    } catch {
      console.warn('[Plugins] 内置升级未完成，下次启动时重试', record.id)
    }
  }
}
