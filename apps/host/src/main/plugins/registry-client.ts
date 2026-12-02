import {bundledPlugins,installBundled} from './bundled-install'
import {withBundled} from './bundled-policy.ts'
import { app, net } from 'electron'
import { resolve } from 'path'
import { createHash } from 'node:crypto'
import { validatePackageIdentity } from './package-layout.ts'
import { readPluginArchive, readPluginResponse } from './plugin-archive.ts'
import { requestUpdate } from '../services/app-update-transport.ts'
import { existsSync, readFileSync } from 'fs'
import semver from 'semver'
import { PluginManager } from './plugin-manager'
import { verifyEd25519Signature } from '../security/keys'
import type { PluginCapability, PluginEngines } from '@doujiao/plugin-sdk'

export interface RegistryArtifact {
  platform: string
  arch: string
  url: string
  size: number
  sha256: string
  signature: string
}

export interface RegistryRelease {
  version: string
  channel: 'stable' | 'beta'
  publishedAt: string
  changelog: string
  engines: PluginEngines
  permissions: PluginCapability[]
  artifacts: RegistryArtifact[]
}

export interface RegistryPluginItem {
  id: string
  publisher: string
  name: string
  description: string
  icon?: string
  releases: RegistryRelease[]
}

export interface RegistryData {
  schemaVersion: number
  registryVersion: number
  updatedAt: string
  plugins: RegistryPluginItem[]
}

export interface MarketPluginView {
  id: string
  publisher: string
  name: string
  description: string
  icon?: string
  latestVersion: string
  changelog: string
  size: number
  permissions: PluginCapability[]
  isInstalled: boolean
  installedVersion?: string
  hasUpdate: boolean
  isDev?: boolean
  enabled?: boolean
}

export interface MarketFetchResult {
  plugins: MarketPluginView[]
  fromRemote: boolean
  registryVersion: number
  error?: string
}

const GITHUB_OFFICIAL_REGISTRY_URLS = [
  'https://raw.githubusercontent.com/newbee7955/djtools/main/registry/plugins-registry.json',
  'https://github.com/newbee7955/djtools/raw/main/registry/plugins-registry.json'
]

export class RegistryClient {
  private static instance: RegistryClient
  private cachedRegistry: RegistryData | null = null
  private lastFetchTime = 0
  private lastSyncFromRemote = false
  private lastSyncError: string | null = null
  private constructor() {}

  public static getInstance(): RegistryClient {
    if (!RegistryClient.instance) {
      RegistryClient.instance = new RegistryClient()
    }
    return RegistryClient.instance
  }

  /**
   * 本地索引候选探测（0ms 极速加载）
   */
  private loadLocalRegistry(): RegistryData | null {
    const candidates = [
      resolve(process.resourcesPath || '', 'registry/plugins-registry.json'),
      resolve(process.resourcesPath || '', 'plugins-registry.json'),
      resolve(process.cwd(), 'registry/plugins-registry.json'),
      resolve(app.getAppPath(), '../../registry/plugins-registry.json'),
      resolve(app.getAppPath(), '../registry/plugins-registry.json'),
      resolve(app.getAppPath(), 'registry/plugins-registry.json')
    ]

    for (const file of candidates) {
      if (existsSync(file)) {
        try {
          const raw = readFileSync(file, 'utf-8')
          const data = JSON.parse(raw) as RegistryData
          if (data && data.plugins) {
            return data
          }
        } catch {}
      }
    }
    return null
  }

  /**
   * 获取中心市场数据（直连 GitHub 官方源，15s 超时与容错）
   */
  public async fetchRegistry(forceRefresh = false): Promise<RegistryData> {
    return withBundled(await this.fetchUpstreamRegistry(forceRefresh),bundledPlugins)
  }

  private async fetchUpstreamRegistry(forceRefresh = false): Promise<RegistryData> {
    const now = Date.now()

    // 60s 内存缓存命中（非强制），直接返回
    if (!forceRefresh && this.cachedRegistry && now - this.lastFetchTime < 60000) {
      return this.cachedRegistry
    }

    const localData = this.loadLocalRegistry()

    // 非强制刷新：本地数据立即返回，后台异步拉取远端更新内存缓存
    if (!forceRefresh && (localData || this.cachedRegistry)) {
      const base = localData || this.cachedRegistry!
      if (!this.cachedRegistry) {
        this.cachedRegistry = base
        this.lastFetchTime = now
      }
      // 后台静默刷新，下次 60s 缓存过期后生效
      this.fetchRemoteInBackground()
      return base
    }

    // 强制刷新（或无任何本地数据）：同步等待远端
    this.lastSyncFromRemote = false
    this.lastSyncError = null

    for (const registryUrl of GITHUB_OFFICIAL_REGISTRY_URLS) {
      try {
        console.log(`[RegistryClient] Fetching: ${registryUrl}`)
        const resp = await net.fetch(registryUrl, {
          headers: { 'User-Agent': 'Doujiao-Host/0.2.0' },
          signal: AbortSignal.timeout(60000)
        })
        if (resp.ok) {
          const data = (await resp.json()) as RegistryData
          if (data && Array.isArray(data.plugins)) {
            const currentVer = Math.max(this.cachedRegistry?.registryVersion || 0, localData?.registryVersion || 0)
            if ((data.registryVersion || 0) >= currentVer) {
              this.cachedRegistry = data
              this.lastFetchTime = Date.now()
              this.lastSyncFromRemote = true
              console.log(`[RegistryClient] Synced registry v${data.registryVersion} from remote`)
              return data
            } else {
              console.log(`[RegistryClient] Remote registry v${data.registryVersion} < local v${currentVer}, keeping local`)
            }
          }
        } else {
          this.lastSyncError = `HTTP ${resp.status}`
        }
      } catch (err: any) {
        this.lastSyncError = err?.message || 'timeout'
        console.warn(`[RegistryClient] Fetch failed (${this.lastSyncError}): ${registryUrl}`)
      }
    }

    // 远端全部失败或版本较低，回退本地
    if (localData) {
      console.log('[RegistryClient] Using local registry fallback')
      this.cachedRegistry = localData
      this.lastFetchTime = Date.now()
      return localData
    }

    return this.cachedRegistry || { schemaVersion: 2, registryVersion: 0, updatedAt: '', plugins: [] }
  }

  /** 后台静默拉取远端 registry，成功后更新内存缓存（不阻塞调用方） */
  private fetchRemoteInBackground(): void {
    ;(async () => {
      for (const registryUrl of GITHUB_OFFICIAL_REGISTRY_URLS) {
        try {
          const resp = await net.fetch(registryUrl, {
            headers: { 'User-Agent': 'Doujiao-Host/0.2.0' },
            signal: AbortSignal.timeout(60000)
          })
          if (resp.ok) {
            const data = (await resp.json()) as RegistryData
            if (data && Array.isArray(data.plugins)) {
              const localData = this.loadLocalRegistry()
              const currentVer = Math.max(this.cachedRegistry?.registryVersion || 0, localData?.registryVersion || 0)
              if ((data.registryVersion || 0) >= currentVer) {
                this.cachedRegistry = data
                this.lastFetchTime = Date.now()
                this.lastSyncFromRemote = true
                console.log(`[RegistryClient] Background sync done: v${data.registryVersion}`)
              } else {
                console.log(`[RegistryClient] Remote registry v${data.registryVersion} < current v${currentVer}, skipping overwrite`)
              }
              return
            }
          }
        } catch {}
      }
    })()
  }


  /**
   * 获取面向渲染层的市场插件聚合视图（整合本地安装状态与更新提示）
   */
  public async getMarketPlugins(forceRefresh = false): Promise<MarketFetchResult> {
    const registry = await this.fetchRegistry(forceRefresh)
    const pluginManager = PluginManager.getInstance()
    const installed = pluginManager.listAllPlugins()
    const hostVersion = app.getVersion() || '0.2.0'

    const views: MarketPluginView[] = []

    for (const plugin of registry.plugins) {
      // 筛选与当前宿主版本兼容的最高版本
      const compatibleRelease = plugin.releases.find((r) => {
        if (!r.engines?.doujiao) return true
        return semver.satisfies(hostVersion, r.engines.doujiao, { loose: true })
      }) || plugin.releases[0]

      if (!compatibleRelease) continue

      const local = installed.find((p) => p.id === plugin.id)
      const isInstalled = !!local
      const installedVersion = local?.version
      const latestVersion = compatibleRelease.version
      const hasUpdate = isInstalled && semver.gt(latestVersion, installedVersion || '0.0.0')

      const artifact = compatibleRelease.artifacts?.[0]

      views.push({
        id: plugin.id,
        publisher: plugin.publisher,
        name: plugin.name,
        description: plugin.description,
        icon: plugin.icon,
        latestVersion,
        changelog: compatibleRelease.changelog,
        size: artifact?.size || 0,
        permissions: compatibleRelease.permissions || [],
        isInstalled,
        installedVersion,
        hasUpdate,
        isDev: local?.isDev,
        enabled: local ? local.enabled !== false : undefined
      })
    }

    return {
      plugins: views,
      fromRemote: this.lastSyncFromRemote,
      registryVersion: registry.registryVersion || 0,
      error: this.lastSyncError || undefined
    }
  }

  /**
   * 在线一键下载、双重安全验签（SHA-256 + Ed25519）并事务安装插件
   */
  public async installFromRegistry(pluginId: string, version?: string): Promise<{ success: boolean; pluginId: string; version: string }> {
    const registry = await this.fetchRegistry()
    const plugin = registry.plugins.find((p) => p.id === pluginId)
    if (!plugin) {
      throw new Error(`在插件市场中未找到插件: ${pluginId}`)
    }

    let release = version
      ? plugin.releases.find((r) => r.version === version)
      : plugin.releases[0]

    if (!release) {
      const localData = this.loadLocalRegistry()
      const localPlugin = localData?.plugins.find((p) => p.id === pluginId)
      if (localPlugin) {
        release = version
          ? localPlugin.releases.find((r) => r.version === version)
          : localPlugin.releases[0]
      }
    }

    if (!release) {
      throw new Error(`未找到插件版本: ${pluginId} @ ${version || 'latest'}`)
    }

    const bundled=bundledPlugins.find(entry=>entry.id===pluginId && entry.version===release.version && entry.publisher===plugin.publisher)
    if(bundled)return installBundled(bundled)
    const artifact = release.artifacts?.[0]
    if (!artifact) {
      throw new Error(`插件发布信息缺少安装构件 (artifacts)`)
    }

    validatePackageIdentity(pluginId, release.version)
    const sha256 = typeof artifact.sha256 === 'string' ? artifact.sha256.toLowerCase() : ''
    if (!/^[a-f0-9]{64}$/.test(sha256) || !verifyEd25519Signature(Buffer.from(sha256, 'utf8'), artifact.signature)) {
      throw new Error('插件构件的发行者签名无效')
    }
    const zipFileName = pluginId + '-v' + release.version + '.zip'
    const checked = (bytes: Buffer): Buffer => {
      if (bytes.length !== artifact.size || createHash('sha256').update(bytes).digest('hex') !== sha256) {
        throw new Error('插件 ZIP 长度或 SHA-256 与发布记录不符')
      }
      return bytes
    }
    const local = new Set([
      resolve(process.resourcesPath || '', 'registry/releases', zipFileName),
      resolve(process.resourcesPath || '', 'releases', zipFileName),
      resolve(process.cwd(), 'registry/releases', zipFileName),
      resolve(app.getAppPath(), '../../registry/releases', zipFileName),
      resolve(app.getAppPath(), '../registry/releases', zipFileName),
      resolve(app.getAppPath(), 'registry/releases', zipFileName)
    ])
    let bytes: Buffer | undefined
    for (const file of local) {
      if (!existsSync(file)) continue
      try {
        bytes = checked(await readPluginArchive(file))
        break
      } catch {
        // A damaged local copy can be recovered from a signed release mirror.
      }
    }
    if (!bytes) {
      const urls = new Set([
        artifact.url,
        'https://raw.githubusercontent.com/newbee7955/djtools/main/registry/releases/' + zipFileName,
        'https://github.com/newbee7955/djtools/raw/main/registry/releases/' + zipFileName
      ])
      let lastError: unknown
      for (const url of urls) {
        try {
          const response = await requestUpdate(net, url, app.getVersion(), 20000)
          bytes = checked(await readPluginResponse(response, artifact.size))
          break
        } catch (error) {
          lastError = error
        }
      }
      if (!bytes) throw lastError instanceof Error ? lastError : new Error('无法下载已验证的插件包')
    }
    return PluginManager.getInstance().installFromZip(bytes, { id: pluginId, version: release.version, publisher: plugin.publisher })
  }
}
