import { app, net } from 'electron'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import semver from 'semver'
import { verifyUpdateManifest, type UpdateManifest, type UpdateRuntime } from './app-update-manifest.ts'
import { requestUpdate } from './app-update-transport.ts'
import { VerifiedUpdatePackage } from './app-update-package.ts'

export interface AppUpdateInfo {
  hasUpdate: boolean
  currentVersion: string
  latestVersion: string
  changelog: string
  releaseDate: string
  downloadUrl: string
  fallbackUrls?: string[]
  size?: number
}
export interface AppUpdateProgress {
  percent: number
  transferred: number
  total: number
  speed: string
  status: 'downloading' | 'completed' | 'failed'
  error?: string
}
export interface AppUpdateConfig {
  autoCheck: boolean
}

const GITHUB_VERSION_ENDPOINTS = [
  'https://raw.githubusercontent.com/newbee7955/djtools/main/registry/app-version.json',
  'https://cdn.jsdelivr.net/gh/newbee7955/djtools@main/registry/app-version.json',
  'https://ghproxy.net/https://raw.githubusercontent.com/newbee7955/djtools/main/registry/app-version.json'
]
const MAX_MANIFEST_BYTES = 64 * 1024

async function readManifest(response: Response): Promise<unknown> {
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > MAX_MANIFEST_BYTES) {
    await response.body?.cancel()
    throw new Error('无法读取更新清单')
  }
  const reader = response.body.getReader(),
    chunks: Buffer[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_MANIFEST_BYTES) throw new Error('更新清单过大')
      chunks.push(Buffer.from(value))
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export class AppUpdateService {
  private static instance?: AppUpdateService
  private readonly configFile: string
  private readonly packages: VerifiedUpdatePackage
  private readonly runtime: UpdateRuntime
  private readonly recovering: Promise<void>
  private offeredSignature?: string
  private config: AppUpdateConfig = { autoCheck: true }

  private constructor() {
    const userData = app.getPath('userData')
    this.configFile = path.join(userData, 'app-update-config.json')
    this.runtime = { currentVersion: app.getVersion(), platform: process.platform, arch: process.arch }
    this.packages = new VerifiedUpdatePackage(
      app.getPath('temp'),
      this.runtime,
      (url) => requestUpdate(net, url, this.runtime.currentVersion, 10 * 60 * 1000),
      path.join(userData, 'update-receipts')
    )
    this.recovering = this.packages.recover().catch(() => {})
    if (existsSync(this.configFile)) {
      try {
        this.config.autoCheck = JSON.parse(readFileSync(this.configFile, 'utf8')).autoCheck !== false
      } catch {}
    }
  }
  static getInstance(): AppUpdateService {
    return (this.instance ??= new AppUpdateService())
  }
  getConfig(): AppUpdateConfig {
    return { ...this.config }
  }
  setConfig(cfg: Partial<AppUpdateConfig>): AppUpdateConfig {
    if (typeof cfg?.autoCheck === 'boolean') this.config = { autoCheck: cfg.autoCheck }
    try {
      writeFileSync(this.configFile, JSON.stringify(this.config, null, 2), 'utf8')
    } catch (e) {
      console.warn('[AppUpdateService] 保存更新设置失败', e)
    }
    return this.getConfig()
  }

  private async manifest(): Promise<UpdateManifest | null> {
    // Unsigned, malformed or incompatible responses never mask a valid fallback.
    for (const url of GITHUB_VERSION_ENDPOINTS) {
      try {
        const response = await requestUpdate(net, url, this.runtime.currentVersion, 10000)
        return verifyUpdateManifest(await readManifest(response), this.runtime)
      } catch {
        /* Try the next signed source. */
      }
    }
    const paths = [
      path.join(process.resourcesPath, 'registry/app-version.json'),
      path.resolve(app.getAppPath(), 'registry/app-version.json')
    ]
    if (!app.isPackaged) paths.push(path.resolve(app.getAppPath(), '../../registry/app-version.json'))
    for (const file of paths) {
      try {
        const stat = await fs.stat(file)
        if (stat.isFile() && stat.size <= MAX_MANIFEST_BYTES) {
          return verifyUpdateManifest(JSON.parse(await fs.readFile(file, 'utf8')), this.runtime)
        }
      } catch {}
    }
    return null
  }
  async checkForUpdates(): Promise<AppUpdateInfo> {
    const m = await this.manifest()
    if (!m) throw new Error('未获得有效的已签名更新清单')
    const currentVersion = this.runtime.currentVersion
    const hasUpdate = semver.gt(m.version, currentVersion)
    this.offeredSignature = m.signature
    return {
      hasUpdate,
      currentVersion,
      latestVersion: m.version,
      releaseDate: m.releaseDate,
      changelog: m.changelog,
      downloadUrl: m.downloadUrl,
      fallbackUrls: m.fallbackUrls,
      size: m.size
    }
  }
  async downloadUpdate(
    onProgress: (p: AppUpdateProgress) => void
  ): Promise<{ success: boolean; installerPath?: string; error?: string }> {
    try {
      await this.recovering
      const m = await this.manifest()
      if (!m) throw new Error('未获得有效的已签名更新清单')
      if (this.offeredSignature && m.signature !== this.offeredSignature) {
        throw new Error('发布内容已变化，请重新检查更新')
      }
      let prior = 0,
        stamp = Date.now()
      const file = await this.packages.download(m, ({ transferred, total }) => {
        const now = Date.now()
        if (transferred < prior) {
          prior = 0
          stamp = now
        }
        if (now - stamp < 300) return
        const speed = ((transferred - prior) * 1000) / Math.max(1, now - stamp)
        onProgress({
          percent: Math.min(99, Math.floor((transferred * 100) / total)),
          transferred,
          total,
          speed:
            speed >= 1048576 ? (speed / 1048576).toFixed(1) + ' MB/s' : Math.round(speed / 1024) + ' KB/s',
          status: 'downloading'
        })
        prior = transferred
        stamp = now
      })
      onProgress({ percent: 100, transferred: m.size, total: m.size, speed: '完成', status: 'completed' })
      return { success: true, installerPath: file }
    } catch (e) {
      const error = e instanceof Error ? e.message : '下载异常'
      onProgress({ percent: 0, transferred: 0, total: 0, speed: '0 KB/s', status: 'failed', error })
      return { success: false, error }
    }
  }

  async installAndRestart(): Promise<boolean> {
    await this.packages.install(
      async () => {
        const { RemoteAssistService } = await import('./remote-assist/remote-assist-service')
        await RemoteAssistService.getInstance().disconnect('update-restart')
      },
      async (installer) => {
        await new Promise<void>((resolve, reject) => {
          const child = spawn(installer, [], { shell: false, detached: true, stdio: 'ignore' })
          child.once('error', reject)
          child.once('spawn', () => {
            child.unref()
            resolve()
          })
        })
      },
      this.offeredSignature
    )
    try {
      const { AppTrayManager } = await import('../tray')
      AppTrayManager.getInstance().setQuitting(true)
      AppTrayManager.getInstance().destroy()
    } finally {
      app.exit(0)
    }
    return true
  }
  startAutoCheck(onAvailable: (info: AppUpdateInfo) => void): void {
    if (!this.config.autoCheck) return
    setTimeout(async () => {
      try {
        const info = await this.checkForUpdates()
        if (info.hasUpdate) onAvailable(info)
      } catch (e) {
        console.warn('[AppUpdateService] 自动检查失败', e)
      }
    }, 4000)
  }
}
