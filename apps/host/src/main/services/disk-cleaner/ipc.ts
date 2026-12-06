import { BrowserWindow } from 'electron'
import { pluginHandler } from '../../ipc/plugin-sender.ts'
import { DiskCleanerService } from './service.ts'

let registered = false

export function registerDiskCleanerIpc(): void {
  if (registered) return
  registered = true

  const getService = (wc: Electron.WebContents) => {
    const svc = DiskCleanerService.getInstance()
    svc.registerListener(wc)
    return svc
  }

  pluginHandler('plugin:disk-cleaner:get-drive-overview', (event) =>
    getService(event.sender).getDriveOverview(),
  )

  pluginHandler('plugin:disk-cleaner:start-scan', (event, options?: { minFileBytes?: number }) =>
    getService(event.sender).startScan(options),
  )

  pluginHandler('plugin:disk-cleaner:cancel-scan', (event) =>
    getService(event.sender).cancelScan(),
  )

  pluginHandler('plugin:disk-cleaner:clean-items', (event, request) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    return getService(event.sender).cleanItems(win, request)
  })

  pluginHandler('plugin:disk-cleaner:clean-elevated', (event, request) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    return getService(event.sender).cleanElevated(win, request)
  })

  pluginHandler('plugin:disk-cleaner:list-migration-candidates', (event) =>
    getService(event.sender).listMigrationCandidates(),
  )

  pluginHandler('plugin:disk-cleaner:run-migration', (event, request) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    return getService(event.sender).runMigration(win, request)
  })

  pluginHandler('plugin:disk-cleaner:rollback-migration', (event, request) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    return getService(event.sender).rollbackMigration(win, request)
  })

  pluginHandler('plugin:disk-cleaner:cleanup-migration-backup', (event, request) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    return getService(event.sender).cleanupMigrationBackup(win, request)
  })

  pluginHandler('plugin:disk-cleaner:open-in-explorer', (event, request) =>
    getService(event.sender).openInExplorer(request),
  )

  pluginHandler('plugin:disk-cleaner:open-system-setting', (event, request) =>
    getService(event.sender).openSystemSetting(request),
  )

  pluginHandler('plugin:disk-cleaner:get-history', (event) =>
    getService(event.sender).getHistory(),
  )

  pluginHandler('plugin:disk-cleaner:get-recovery-notices', (event) =>
    getService(event.sender).getRecoveryNotices(),
  )
}
