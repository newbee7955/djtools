import { KB_ENTRY_TYPES } from '../../shared/kb.ts'

interface Frame {
  url: string
}
interface Contents {
  mainFrame: Frame
}
export interface Permission {
  capability: string
  hosts?: string[]
  methods?: string[]
  domain?: string
  formats?: string[]
  operations?: string[]
}
interface Plugin {
  id: string
  enabled: boolean
  manifest: { id: string; publisher?: string; permissions: Permission[] }
}
const capabilities = new Map<string, string[]>()
function register(family: string, actions: string, ...requirements: string[]): void {
  for (const action of actions.split(' ')) capabilities.set(`plugin:${family}:${action}`, requirements)
}
register('files', 'grant-drop', 'media.convert', 'drop.shelf', 'lan.transfer', 'object.storage', 'knowledge.base')
register('lifecycle', 'set-album-analysis-active', 'workspace')
register('network', 'request', 'network.request')
register('auth', 'request-login get-status', 'browser.login')
register('download', 'enqueue open-dir', 'download.enqueue')
register('media', 'check-ffmpeg', 'media.merge', 'media.convert')
register('media', 'merge', 'media.merge')
register('media', 'convert probe cancel show-in-folder open-path', 'media.convert')
register(
  'clipboard',
  'get-history write-text write-image delete clear toggle-pin subscribe list-previews get-image get-settings set-settings pause',
  'clipboard.history',
)
register(
  'samba',
  'get-profiles save-profile delete-profile test-connection connect disconnect list-directory create-directory delete-item rename-item read-file-text get-thumbnail upload-file download-file get-stream-url save-thumbnail-cache select-local-file select-local-directory',
  'samba.client',
)
register(
  'object-storage',
  'get-profiles save-profile delete-profile migrate-profiles test-profile operate',
  'object.storage',
)
register(
  'lan',
  'start-server stop-server get-status switch-ip set-auth-enabled refresh-pin set-auto-pin-in-qr add-share-files remove-share-file get-share-files get-received-files delete-received-file open-file show-item-in-folder select-files-to-send select-save-directory open-save-directory send-text-message get-messages clear-messages',
  'lan.transfer',
)
register(
  'workspace',
    'get-directory set-directory select-directory list-files read-file read-photo-preview write-file delete-file trash-file show-in-folder copy-image rename-file create-directory open-directory reset-directory save-file-as select-file-to-open history:save history:list history:get history:delete git:status git:init git:commit git:log git:show git:checkout',
  'workspace',
)
register('screen', 'capture', 'screen.capture')
register('screen-recording', 'start stop cancel status support open show-in-folder', 'screen.record')
register(
  'remote-assist',
  'open-account get-device-info refresh-safety-code request-session disconnect set-signaling-url set-preferred-fps',
  'remote.desktop.view',
  'remote.desktop.control',
)
register(
  'remote-assist',
  'transfer:get-settings transfer:set-receive-dir transfer:choose-and-send transfer:send-paths transfer:cancel transfer:open-receive-folder transfer:send-chat',
  'remote.file.transfer',
)
register('remote-assist', 'transfer:set-policy', 'remote.clipboard.sync', 'remote.file.transfer')
register(
  'pin',
  'create from-clipboard close close-all list history get-data set-opacity set-click-through move resize copy-image save-as cancel-all-click-through',
  'screen.pin',
)
register(
  'shelf',
  'get-items add-item remove-items clear start-drag pack-zip copy-paths toggle-window open-file show-in-folder select-files get-config set-config set-collapsed is-collapsed set-tab-y paste-clipboard',
  'drop.shelf',
)
register(
  'disk-cleaner',
  'get-drive-overview start-scan cancel-scan clean-items clean-elevated list-migration-candidates run-migration rollback-migration cleanup-migration-backup open-in-explorer open-system-setting get-history get-recovery-notices',
  'disk.clean',
)
// knowledge.base is restricted to official knowledge-base; knowledge.base.ingest only exposes text/image ingest.
register('kb', 'ingest-text ingest-image', 'knowledge.base', 'knowledge.base.ingest')
register(
  'kb',
  'ingest-file search get-status update-config select-directory open-existing-directory list-jobs list-pending-entries reprocess-entry undo-job open-entry capture-clipboard capture-screenshot rebuild-index pause-index resume-index download-model cancel-model-download import-model',
  'knowledge.base',
)
export function requiredCapabilities(channel: string): readonly string[] {
  return capabilities.get(channel) ?? []
}
export function permitsPluginFrame(
  event: { sender: Contents; senderFrame?: Frame | null },
  registered: Contents | undefined,
  plugin: Plugin | undefined,
  channel: string,
  expectedUrl?: string,
): boolean {
  if (
    !plugin?.enabled ||
    (channel === 'plugin:lifecycle:set-album-analysis-active' && plugin.id !== 'time-album') ||
    (channel.startsWith('plugin:disk-cleaner:') &&
      (plugin.id !== 'disk-cleaner' || plugin.manifest.publisher !== 'doujiao-official')) ||
    plugin.id !== plugin.manifest.id ||
    !registered ||
    event.sender !== registered ||
    event.senderFrame !== registered.mainFrame ||
    !event.senderFrame ||
    event.senderFrame.url !== (expectedUrl ?? `doujiao-plugin://${plugin.id}/index.html`)
  )
    return false
  const allowed = requiredCapabilities(channel)
  const isOfficialKb = plugin.id === 'knowledge-base' && plugin.manifest.publisher === 'doujiao-official'
  return (
    Array.isArray(plugin.manifest.permissions) &&
    plugin.manifest.permissions.some(
      (grant) =>
        allowed.includes(grant.capability) &&
        (grant.capability !== 'knowledge.base' || isOfficialKb) &&
        (!grant.operations || grant.operations.includes(channel.split(':').slice(2).join(':'))),
    )
  )
}
export function requireLoginDomain(permissions: Permission[], domain: unknown) {
  if (
    domain !== 'douyin.com' ||
    !permissions.some((p) => p.capability === 'browser.login' && p.domain === domain)
  )
    throw Error('登录服务未获授权')
}
export function hostWorkspaceScope(scope: unknown): string {
  if (scope === 'markdown' || scope === 'markdown-editor') return 'markdown-editor'
  if (scope === 'downloads' || scope === 'notepad') return scope
  throw Error('无效的工作区')
}

const shapes = new Map<string, string>()
function shape(family: string, entries: Record<string, string>) {
  for (const [actions, signature] of Object.entries(entries)) {
    for (const action of actions.split(' ')) shapes.set('plugin:' + family + ':' + action, signature)
  }
}
shape('files', { 'grant-drop': 's' })
shape('lifecycle', { 'set-album-analysis-active': 'b' })
shape('network', { request: 'o' })
shape('auth', { 'request-login get-status': 's' })
shape('download', { enqueue: 'o', 'open-dir': '' })
shape('media', { 'check-ffmpeg': '', 'merge convert': 'o', 'probe cancel show-in-folder open-path': 's' })
shape('clipboard', {
  'get-history clear subscribe get-settings list-previews': '',
  'delete toggle-pin get-image write-text write-image': 's',
  'set-settings': 'o',
  pause: 'n',
})
shape('samba', {
  'get-profiles select-local-file select-local-directory': '',
  'save-profile test-connection': 'o',
  'delete-profile connect disconnect': 's',
  'list-directory create-directory get-stream-url': 's s',
  'delete-item': 's s b',
  'rename-item upload-file': 's s s',
  'read-file-text': 's s n?',
  'get-thumbnail': 's s s n',
  'download-file': 's s s?',
  'save-thumbnail-cache': 's s n s',
})
shape('object-storage', {
  'get-profiles': '',
  'save-profile': 'o',
  'delete-profile': 's',
  'migrate-profiles': 'a',
  'test-profile': 'o s?',
  operate: 's o',
})
shape('lan', {
  'start-server': 'o?',
  'stop-server get-status refresh-pin get-share-files get-received-files select-files-to-send select-save-directory open-save-directory get-messages clear-messages':
    '',
  'switch-ip remove-share-file delete-received-file open-file show-item-in-folder send-text-message': 's',
  'set-auth-enabled set-auto-pin-in-qr': 'b',
  'add-share-files': 'v',
})
shape('workspace', {
  'get-directory open-directory reset-directory git:status git:init': 's?',
  'set-directory': 's s?',
  'select-directory': 's?',
  'list-files': 's? v? s? b? n?',
  'read-photo-preview': 's',
  'read-file delete-file trash-file show-in-folder copy-image create-directory': 's s?',
  'write-file rename-file': 's s s?',
  'save-file-as': 's s? v?',
  'select-file-to-open': 'v?',
  'history:save': 's s s? s? s?',
  'history:list': 's s?',
  'history:get history:delete git:show git:checkout': 's s s?',
  'git:commit': 's v? s?',
  'git:log': 's? n? s?',
})
shape('screen', { capture: 'o?' })
shape('screen-recording', { start: 'o', 'stop cancel status support': '', 'open show-in-folder': 's' })
shape('remote-assist', {
  'open-account get-device-info transfer:get-settings transfer:set-receive-dir transfer:choose-and-send transfer:open-receive-folder':
    '',
  'refresh-safety-code': 'b?',
  'request-session': 's s s?',
  'disconnect transfer:cancel transfer:send-chat': 's',
  'set-signaling-url': 's b?',
  'set-preferred-fps': 'n',
  'transfer:set-policy': 'o',
  'transfer:send-paths': 'v',
})
shape('pin', {
  create: 'o',
  'from-clipboard close-all list history cancel-all-click-through': '',
  'close get-data copy-image': 's',
  'set-opacity': 's n',
  'set-click-through': 's b',
  'move resize': 's n n',
  'save-as': 's s?',
})
shape('shelf', {
  'get-items clear select-files get-config is-collapsed paste-clipboard': '',
  'add-item set-config': 'o',
  'remove-items start-drag copy-paths': 'v',
  'pack-zip': 'v s?',
  'toggle-window': 'b?',
  'open-file show-in-folder': 's',
  'set-collapsed': 'b',
  'set-tab-y': 'n',
})
shape('disk-cleaner', {
  'get-drive-overview cancel-scan list-migration-candidates get-history get-recovery-notices': '',
  'start-scan': 'o?',
  'clean-items clean-elevated run-migration rollback-migration cleanup-migration-backup open-in-explorer open-system-setting': 'o',
})
shape('kb', {
  'ingest-text ingest-image ingest-file search update-config': 'o',
  'get-status select-directory open-existing-directory list-pending-entries capture-clipboard capture-screenshot rebuild-index pause-index resume-index download-model cancel-model-download':
    '',
  'list-jobs': 'n?',
  'reprocess-entry undo-job': 's',
  'open-entry': 's s?',
  'import-model': 'o?',
})
export function validatePluginArguments(channel: string, args: unknown[]) {
  const signature = shapes.get(channel)
  if (signature === undefined) throw Error('未知插件操作')
  const types = signature ? signature.split(' ') : []
  if (args.length > types.length) throw Error('插件参数数量无效')
  for (const [i, spec] of types.entries()) {
    const v = args[i]
    if (v === undefined && spec.endsWith('?')) continue
    let valid = false
    switch (spec[0]) {
      case 's':
        valid = typeof v === 'string' && v.length <= 64 * 1024 * 1024
        break
      case 'n':
        valid = typeof v === 'number' && Number.isFinite(v)
        break
      case 'b':
        valid = typeof v === 'boolean'
        break
      case 'o':
        valid = v !== null && typeof v === 'object' && !Array.isArray(v) && !ArrayBuffer.isView(v)
        break
      case 'a':
        valid = Array.isArray(v) && v.length <= 2000
        break
      case 'v':
        valid =
          Array.isArray(v) && v.length <= 4096 && v.every((p) => typeof p === 'string' && p.length <= 8192)
        break
    }
    if (!valid) throw Error('插件参数格式无效')
  }
  if (channel === 'plugin:clipboard:pause' && ((args[0] as number) < 0 || (args[0] as number) > 10080))
    throw Error('暂停时长无效')
  if (channel === 'plugin:clipboard:set-settings') {
    const values = args[0] as Record<string, unknown>
    for (const [key, value] of Object.entries(values)) {
      if (key === 'enabled' && typeof value === 'boolean') continue
      if (
        key === 'retentionDays' &&
        typeof value === 'number' &&
        Number.isInteger(value) &&
        value >= 0 &&
        value <= 3650
      )
        continue
      if (
        key === 'excludedApps' &&
        Array.isArray(value) &&
        value.length <= 128 &&
        value.every((v) => typeof v === 'string' && v.trim().length > 0 && v.length <= 260)
      )
        continue
      throw Error('剪贴板设置无效')
    }
  }
  if (channel === 'plugin:kb:ingest-text') {
    const req = args[0] as Record<string, unknown>
    if (typeof req.text !== 'string' || !req.text.trim() || req.text.length > 2 * 1024 * 1024)
      throw Error('收录文本无效')
    if (req.sourceName !== undefined && (typeof req.sourceName !== 'string' || req.sourceName.length > 260))
      throw Error('来源名称无效')
    if (req.privacy !== undefined && req.privacy !== 'normal' && req.privacy !== 'private')
      throw Error('隐私级别无效')
  }
  if (channel === 'plugin:kb:ingest-image') {
    const req = args[0] as Record<string, unknown>
    if (
      typeof req.dataUrl !== 'string' ||
      !req.dataUrl.startsWith('data:image/') ||
      req.dataUrl.length > 48 * 1024 * 1024
    )
      throw Error('收录图片数据无效')
    if (req.sourceName !== undefined && (typeof req.sourceName !== 'string' || req.sourceName.length > 260))
      throw Error('来源名称无效')
    if (req.privacy !== undefined && req.privacy !== 'normal' && req.privacy !== 'private')
      throw Error('隐私级别无效')
  }
  if (channel === 'plugin:kb:ingest-file') {
    const req = args[0] as Record<string, unknown>
    if (typeof req.filePath !== 'string' || !req.filePath.trim() || req.filePath.length > 4096)
      throw Error('收录文件路径无效')
    if (req.privacy !== undefined && req.privacy !== 'normal' && req.privacy !== 'private')
      throw Error('隐私级别无效')
  }
  if (channel === 'plugin:kb:search') {
    const req = args[0] as Record<string, unknown>
    for (const key of Object.keys(req)) {
      if (key !== 'query' && key !== 'filters' && key !== 'limit') throw Error('检索参数无效')
    }
    if (typeof req.query !== 'string' || req.query.length > 2000) throw Error('检索关键词无效')
    if (
      req.limit !== undefined &&
      (typeof req.limit !== 'number' || !Number.isInteger(req.limit) || req.limit < 1 || req.limit > 200)
    )
      throw Error('检索条数限制无效')
    if (req.filters !== undefined) {
      if (
        req.filters === null ||
        typeof req.filters !== 'object' ||
        Array.isArray(req.filters) ||
        ArrayBuffer.isView(req.filters)
      )
        throw Error('检索筛选条件无效')
      const f = req.filters as Record<string, unknown>
      for (const [key, value] of Object.entries(f)) {
        if (value === undefined) continue
        switch (key) {
          case 'space':
            if (typeof value !== 'string' || value.length > 100) throw Error('筛选空间无效')
            break
          case 'categoryPrefix':
            if (typeof value !== 'string' || value.length > 300) throw Error('筛选分类无效')
            break
          case 'type':
            if (typeof value !== 'string' || !(KB_ENTRY_TYPES as readonly string[]).includes(value))
              throw Error('筛选类型无效')
            break
          case 'tags':
            if (
              !Array.isArray(value) ||
              value.length > 50 ||
              !value.every((t) => typeof t === 'string' && t.length <= 100)
            )
              throw Error('筛选标签无效')
            break
          case 'dateFrom':
          case 'dateTo':
            if (
              typeof value !== 'string' ||
              value.trim().length === 0 ||
              value.length > 64 ||
              Number.isNaN(Date.parse(value.trim()))
            )
              throw Error('筛选日期无效')
            break
          case 'sourceType':
            if (
              value !== 'screenshot' &&
              value !== 'clipboard' &&
              value !== 'file' &&
              value !== 'mcp'
            )
              throw Error('筛选来源无效')
            break
          case 'privacy':
            if (value !== 'normal' && value !== 'private') throw Error('筛选隐私级别无效')
            break
          case 'excludePrivate':
            if (typeof value !== 'boolean') throw Error('筛选隐私开关无效')
            break
          default:
            throw Error('检索筛选字段无效')
        }
      }
    }
  }
  if (channel === 'plugin:kb:update-config') {
    const patch = args[0] as Record<string, unknown>
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) continue
      switch (key) {
        case 'spaces':
          if (
            !Array.isArray(value) ||
            value.length === 0 ||
            value.length > 50 ||
            !value.every(
              (s) =>
                s !== null &&
                typeof s === 'object' &&
                !Array.isArray(s) &&
                typeof (s as Record<string, unknown>).name === 'string' &&
                ((s as Record<string, unknown>).name as string).trim().length > 0 &&
                ((s as Record<string, unknown>).name as string).length <= 40 &&
                ((s as Record<string, unknown>).defaultPrivacy === 'normal' ||
                  (s as Record<string, unknown>).defaultPrivacy === 'private')
            )
          )
            throw Error('知识库空间配置无效')
          break
        case 'clipboardShortcut':
        case 'screenshotShortcut':
          if (typeof value !== 'string' || value.length > 100) throw Error('快捷键配置无效')
          break
        case 'maxAttachmentBytes':
          if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1024 * 1024 * 1024)
            throw Error('大文件阈值无效')
          break
        case 'aiEnabled':
        case 'contextMenuEnabled':
          if (typeof value !== 'boolean') throw Error('知识库开关配置无效')
          break
        default:
          throw Error('不支持修改该知识库配置项')
      }
    }
  }
  if (channel === 'plugin:kb:list-jobs' && args[0] !== undefined) {
    const limit = args[0] as number
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw Error('任务列表数量限制无效')
  }
  if (channel === 'plugin:kb:reprocess-entry' || channel === 'plugin:kb:open-entry') {
    const relPath = args[0] as string
    if (!relPath.trim() || relPath.length > 1024 || relPath.includes('\0')) throw Error('知识库条目路径无效')
    if (channel === 'plugin:kb:open-entry' && args[1] !== undefined) {
      const heading = args[1] as string
      if (heading.length > 260 || heading.includes('\0')) throw Error('条目标题锚点无效')
    }
  }
  if (channel === 'plugin:kb:undo-job') {
    const jobId = args[0] as string
    if (!/^[A-Za-z0-9_-]{4,64}$/.test(jobId)) throw Error('知识库任务 ID 无效')
  }
  if (channel === 'plugin:kb:import-model' && args[0] !== undefined) {
    const opts = args[0] as Record<string, unknown>
    for (const [key, value] of Object.entries(opts)) {
      if (value === undefined) continue
      if (key === 'mode') {
        if (value !== 'zip' && value !== 'directory') throw Error('模型导入模式无效')
      } else if (key === 'path') {
        if (typeof value !== 'string' || !value.trim() || value.length > 4096 || value.includes('\0'))
          throw Error('模型导入路径无效')
      } else {
        throw Error('模型导入参数无效')
      }
    }
  }
}

const hostShapes: Record<string, string> = {
  'album-models:status': '',
  'album-models:action': 's s',
  'album-models:import': '',
  'plugins:show': 's',
  'plugins:hide': '',
  'plugins:list': '',
  'plugins:install-zip': '',
  'plugins:uninstall': 's',
  'plugins:toggle': 'o',
  'view:set-sidebar-width': 'n',
  'view:set-right-drawer-width': 'n',
  'view:set-left-overlay-width': 'n',
  'view:set-theme': 's',
  'more-menu:show': 'o',
  'more-menu:hide': '',
  'more-menu:schedule-hide': 'n?',
  'registry:fetch': 'b?',
  'registry:install': 'o',
  'updates:check': '',
  'updates:apply': 'o',
  'ffmpeg:status': '',
  'ffmpeg:install': '',
  'ffmpeg:select-file': '',
  'ffmpeg:open-dir': '',
  'auth:douyin-status': '',
  'auth:douyin-login': '',
  'tasks:list': '',
  'tasks:cancel': 's',
  'tasks:open-dir': '',
  'proxy:get-status': '',
  'proxy:set-config': 'o',
  'proxy:test-github': '',
  'app:get-version': '',
  'app:get-auto-start': '',
  'app:set-auto-start': 'b',
  'app:open-external': 's',
  'app-update:get-config': '',
  'app-update:set-config': 'o',
  'app-update:check': '',
  'app-update:download': '',
  'app-update:install': '',
  'workspace:get-all': '',
  'workspace:set-directory': 'o',
  'workspace:select-directory': 's s?',
  'workspace:reset-directory': 's',
  'workspace:open-directory': 's',
  'window:minimize': '',
  'window:maximize': '',
  'window:close': '',
  'config:export': 'o',
  'config:select-import-file': '',
  'config:inspect': 'o',
  'config:import': 'o',
}
for (const [name, signature] of Object.entries(hostShapes)) shapes.set('host:' + name, signature)
export function hasHostAction(channel: string) {
  return channel.startsWith('host:') && shapes.has(channel)
}
export function validateHostArguments(channel: string, args: unknown[]) {
  if (!hasHostAction(channel)) throw Error('未知宿主操作')
  validatePluginArguments(channel, args)
  if (channel === 'host:album-models:action' &&
      (!['download', 'pause', 'remove', 'verify'].includes(String(args[0])) ||
       !['vision', 'ocr'].includes(String(args[1])))) throw Error('相册模型参数无效')
  const data = args[0] as Record<string, unknown>
  if (
    [
      'host:plugins:show',
      'host:plugins:uninstall',
      'host:plugins:toggle',
      'host:registry:install',
      'host:updates:apply',
    ].includes(channel)
  ) {
    const id = typeof args[0] === 'string' ? args[0] : data.pluginId
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,127}$/.test(id)) throw Error('插件 ID 无效')
  }
  if (channel === 'host:plugins:toggle' && typeof data.enabled !== 'boolean') throw Error('插件状态无效')
  if (
    (channel === 'host:registry:install' || channel === 'host:updates:apply') &&
    data.version !== undefined &&
    (typeof data.version !== 'string' || !/^[0-9A-Za-z][0-9A-Za-z.+-]{0,127}$/.test(data.version))
  )
    throw Error('插件版本无效')
  if (channel === 'host:config:import' || channel === 'host:config:inspect') {
    if (
      typeof data.filePath !== 'string' ||
      data.filePath.length > 8192 ||
      (data.password !== undefined && typeof data.password !== 'string')
    )
      throw Error('配置文件参数无效')
  }
}
