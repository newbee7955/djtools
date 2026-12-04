import { app, dialog, net } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { albumAssets, AlbumModels } from './album-models.ts'

let cache: AlbumModels | undefined
const directory = () => join(app.getPath('appData'), app.getName(), 'album-models')
export function albumModels() {
  const resources = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'release')
  return cache ??= new AlbumModels(directory(), join(resources, 'album-assets'),
    (url, init) => net.fetch(String(url), init))
}

export async function albumModelResponse(name: string) {
  const models = albumModels()
  if (name === 'model-status.json') {
    return Response.json(await models.status(), { headers: { 'Cache-Control': 'no-store' } })
  }
  const asset = albumAssets.find(item => item.name === name)
  if (!asset) return
  try {
    await models.ensure(asset.group, async () => {
      const label = asset.group === 'vision' ? '智能搜图模型（约 370 MB）' : '中英文照片识字模型（约 4.5 MB）'
      const choice = await dialog.showMessageBox({
        type: 'question', title: '时光相册', message: '下载' + label + '？',
        detail: '只需下载一次，之后可以离线使用。照片和搜索内容留在本机。可在「应用设置 → 相册模型」暂停、续传或导入离线包。',
        noLink: true, buttons: ['下载', '取消'], defaultId: 0, cancelId: 1
      })
      return choice.response === 0
    })
    return net.fetch(pathToFileURL(join(directory(), name)).href)
  } catch {
    return new Response('模型未就绪，请在应用设置中继续下载或导入离线包', { status: 503 })
  }
}
