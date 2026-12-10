import { app, protocol, net } from 'electron'
import { join } from 'node:path'
import { resolveChildPath } from './security/local-path.ts'
import { pathToFileURL } from 'url'
import { existsSync } from 'fs'
import { PluginManager } from './plugins/plugin-manager'
import { albumModelResponse } from './services/album-model-host'

export const PLUGIN_PROTOCOL = 'doujiao-plugin'

/**
 * 在 app ready 之前声明自定义协议特权
 */
export function registerPluginScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: PLUGIN_PROTOCOL,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true
      }
    }
  ])
}

/**
 * 注册并处理 doujiao-plugin:// 自定义协议 (必须在 app ready 之后调用)
 * 格式: doujiao-plugin://<plugin-id>/<relative-path>
 */
export function registerPluginProtocol(): void {
  protocol.handle(PLUGIN_PROTOCOL, async (request) => {
    try {
      const url = new URL(request.url)
      if(url.pathname==='/.doujiao-migrate-storage' || url.pathname.startsWith('/.doujiao-album/')){
        const {storageResource}=await import('./services/object-storage-resources')
        const resource=await storageResource(request,url)
        if(resource)return resource
      }
      const pluginId = url.hostname
      if (url.pathname.startsWith('/album-assets/')) {
        // 共享视觉模型池：time-album 自带，声明 vision.models 的插件可复用（含首次下载确认）
        const allowed =
          pluginId === 'time-album' ||
          Boolean(
            PluginManager.getInstance()
              .getPlugin(pluginId)
              ?.manifest?.permissions?.some((permission: { capability?: string }) => permission.capability === 'vision.models')
          )
        if (!allowed) return new Response(null, { status: 403 })
        const name = url.pathname.slice('/album-assets/'.length)
        if (request.method !== 'GET') return new Response(null, { status: 405 })
        const model = await albumModelResponse(name)
        if (model) return model
        if (!/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)+$/.test(name)) return new Response(null,{status:404})
        const root = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'release')
        const asset = join(root, 'album-assets', name)
        if (!existsSync(asset)) return new Response(null,{status:404})
        return net.fetch(pathToFileURL(asset).href)
      }
      let pathname = decodeURIComponent(url.pathname)
      if (pathname.startsWith('/')) {
        pathname = pathname.slice(1)
      }
      if (!pathname) {
        pathname = 'index.html'
      }

      // 定位插件根目录：通过 PluginManager 获取（支持开发环境与不可变版本指针）
      const baseDir = PluginManager.getInstance().getActiveVersionDir(pluginId)


      if (!baseDir) {
        console.error(`[PluginProtocol] 找不到插件根目录: ${pluginId}`)
        return new Response('Plugin not found', { status: 404 })
      }

      // 防范 ZipSlip 和路径逃逸
      let resolvedPath: string
      try { resolvedPath = resolveChildPath(baseDir, pathname) } catch { return new Response('Access denied', { status: 403 }) }

      if (!existsSync(resolvedPath)) {
        return new Response('File Not Found', { status: 404 })
      }

      return await net.fetch(pathToFileURL(resolvedPath).toString())
    } catch (err: any) {
      console.error(`[PluginProtocol] 处理请求异常:`, err)
      return new Response(`Protocol Error: ${err?.message}`, { status: 500 })
    }
  })
}
