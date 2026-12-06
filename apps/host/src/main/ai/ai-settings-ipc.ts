import { ipcMain, type BrowserWindow } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { is } from '@electron-toolkit/utils'
import { AiService } from './ai-service.ts'
import { createAiServiceIpcHandlers } from './ai-settings-ipc-core.ts'

let currentWindow: BrowserWindow | undefined
let registered = false

export function registerAiServiceIpc(mainWindow: BrowserWindow): void {
  currentWindow = mainWindow
  if (registered) return
  registered = true
  const expectedUrl =
    is.dev && process.env.ELECTRON_RENDERER_URL
      ? new URL(process.env.ELECTRON_RENDERER_URL).href
      : pathToFileURL(join(__dirname, '../renderer/index.html')).href

  createAiServiceIpcHandlers({
    register: (channel, listener) => ipcMain.handle(channel, listener),
    getWindow: () => currentWindow,
    expectedUrl,
    getService: () => AiService.ready()
  })
}
