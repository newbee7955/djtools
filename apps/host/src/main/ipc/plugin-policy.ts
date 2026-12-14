import { KB_ENTRY_TYPE_ID_RE, KB_SOURCE_TYPES, isKbAgentKind } from '../../shared/kb.ts'
import { TRANSCRIBE_MODEL_IDS, WHISPER_LANGUAGES, WHISPER_MODELS } from '../media/whisper-model.ts'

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
register('files', 'grant-drop', 'media.convert', 'media.frames', 'media.subtitle', 'media.transcribe', 'drop.shelf', 'lan.transfer', 'object.storage', 'knowledge.base')
register('lifecycle', 'set-album-analysis-active', 'workspace')
register('network', 'request', 'network.request')
register('auth', 'request-login get-status', 'browser.login')
register('download', 'enqueue open-dir claim', 'download.enqueue')
register('media', 'check-ffmpeg', 'media.merge', 'media.convert')
register('media', 'merge', 'media.merge')
register('media', 'convert probe cancel show-in-folder open-path', 'media.convert')
register('media', 'extract-frames read-frame cancel-frames save-sheet', 'media.frames')
register('media', 'extract-subtitle', 'media.subtitle')
register('media', 'transcribe transcribe-status download-model cancel-transcribe install-whisper import-whisper whisper-exclusion open-vcredist', 'media.transcribe')
register('ai', 'chat-stream cancel-chat', 'ai.proxy')
register('vision', 'models-status', 'vision.models')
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
register('kb', 'agent-list agent-scan agent-settings agent-choose-root agent-parse agent-review agent-undo agent-publish agent-ignore agent-cancel', 'knowledge.base')
register(
  'kb',
  'ingest-file search get-status update-config select-directory open-existing-directory list-jobs list-pending-entries reprocess-entry undo-job open-entry capture-clipboard capture-screenshot rebuild-index pause-index resume-index download-model cancel-model-download import-model ask cancel-ask summarize-search list-chats get-chat rename-chat delete-chat promote-summary-chat mark-superseded timeline topic-evolution list-source-statuses sync-source sync-sources-batch open-source-file reveal-source-file preview-source-remap apply-source-remap select-directory-ingest scan-directory-ingest ingest-directory-batch get-taxonomy rename-category rename-tag connector-list connector-save connector-delete connector-test connector-remote-spaces connector-remote-projects connector-import-preview connector-import-selected connector-import-url connector-sync connector-sync-entry connector-cancel connector-status connector-full-reconcile connector-plan connector-execute-plan',
  'knowledge.base',
)
register(
  'assistant',
  'get-status probe-tool-calling add-authorized-dir remove-authorized-dir pick-workspace-dir list-sessions create-session update-session get-session delete-session send-message promote-run-to-session list-scenarios run-scenario get-run list-runs approve-action cancel-run undo-organize list-tasks save-task delete-task toggle-task run-task-now set-scheduler-paused enable-auto-start open-artifact',
  'ai.assistant',
)
export function requiredCapabilities(channel: string): readonly string[] {
  return capabilities.get(channel) ?? []
}

/**
 * 插件包安装身份校验（安装阶段纵深防御）：
 * - 经可信渠道安装（内置 sha256 校验 / 已签名 registry 记录）时传入 expected，要求 id/version/publisher 全匹配；
 * - 本地 ZIP 安装（无 expected）不得声明官方发布者 doujiao-official，
 *   防止第三方包自声明官方身份冒充 disk.clean 等官方专属能力。
 */
export function assertPluginPackageIdentity(
  manifest: { id?: unknown; version?: unknown; publisher?: unknown },
  expected?: { id: string; version?: string; publisher?: string },
): void {
  if (expected) {
    if (
      manifest.id !== expected.id ||
      (expected.version !== undefined && manifest.version !== expected.version) ||
      (expected.publisher !== undefined && manifest.publisher !== expected.publisher)
    )
      throw Error('插件包身份与所选发布版本不匹配')
    return
  }
  if (manifest.publisher === 'doujiao-official')
    throw Error('本地安装的插件包不能声明官方发布者 doujiao-official，官方插件请通过应用商店或内置渠道安装')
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
    (channel.startsWith('plugin:ai:') &&
      (plugin.id !== 'video-analyzer' || plugin.manifest.publisher !== 'doujiao-official')) ||
    (channel.startsWith('plugin:assistant:') &&
      (plugin.id !== 'ai-assistant' || plugin.manifest.publisher !== 'doujiao-official')) ||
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
shape('download', { enqueue: 'o', 'open-dir': '', claim: 's' })
shape('media', {
  'check-ffmpeg': '',
  'merge convert': 'o',
  'probe cancel show-in-folder open-path': 's',
  'extract-frames': 'o',
  'read-frame': 's',
  'cancel-frames': 's',
  'save-sheet': 'o',
  'extract-subtitle': 'o',
  transcribe: 'o',
  'transcribe-status': '',
  'download-model': 's',
  'cancel-transcribe': 's',
  'install-whisper import-whisper': '',
  'whisper-exclusion': '',
  'open-vcredist': '',
})
shape('ai', { 'chat-stream': 'o', 'cancel-chat': 's' })
shape('vision', { 'models-status': '' })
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
  'ingest-text ingest-image ingest-file search update-config ask summarize-search promote-summary-chat ingest-directory-batch rename-category rename-tag': 'o',
  'get-status select-directory open-existing-directory list-pending-entries capture-clipboard capture-screenshot rebuild-index pause-index resume-index download-model cancel-model-download list-chats preview-source-remap select-directory-ingest get-taxonomy':
    '',
  'list-source-statuses': 'b?',
  'list-jobs': 'n? s?',
  'reprocess-entry undo-job cancel-ask get-chat delete-chat topic-evolution open-source-file reveal-source-file scan-directory-ingest': 's',
  'open-entry': 's s?',
  'rename-chat mark-superseded': 's s',
  'import-model timeline': 'o?',
  'sync-source': 's o?',
  'sync-sources-batch': 'v o?',
  'apply-source-remap': 'a',
  'connector-list': '',
  'connector-save connector-test connector-remote-spaces connector-remote-projects': 'o',
  'connector-delete connector-import-preview connector-sync connector-sync-entry connector-cancel connector-full-reconcile': 's',
  'connector-import-selected': 's a',
  'connector-import-url': 's s',
  'connector-plan': 's',
  'connector-execute-plan': 's v v',
  'agent-list agent-scan agent-cancel': '',
  'agent-choose-root': 's s',
  'agent-settings agent-review agent-undo': 'o',
  'agent-parse': 'a s s?',
  'agent-ignore agent-publish': 'a s',
  'connector-status': 's?'
})
shape('assistant', {
  'get-status list-sessions list-scenarios list-tasks add-authorized-dir pick-workspace-dir enable-auto-start': '',
  'probe-tool-calling': 's?',
  'remove-authorized-dir get-session delete-session get-run cancel-run undo-organize delete-task run-task-now promote-run-to-session':
    's',
  'create-session list-runs': 'o?',
  'update-session send-message run-scenario approve-action save-task open-artifact': 'o',
  'toggle-task': 's b',
  'set-scheduler-paused': 'b',
})

const KB_CHAT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const KB_REQUEST_ID_RE = /^[A-Za-z0-9_-]{4,80}$/
const KB_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
const KB_ENTRY_TYPE_FIELD_KEY_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,31}$/

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !ArrayBuffer.isView(value)
}

function validateKbLocalPathArg(value: unknown, message: string): void {
  if (typeof value !== 'string' || !value.trim() || value.length > 500 || KB_CONTROL_CHAR_RE.test(value)) {
    throw Error(message)
  }
}

function validateKbRelPath(value: unknown, message = '知识库条目路径无效'): void {
  if (typeof value !== 'string' || !value.trim() || value.length > 1024 || value.includes('\0')) {
    throw Error(message)
  }
}

function validateKbConnectorId(value: unknown): void {
  if (typeof value !== 'string' || !value.trim() || value.length > 128 || KB_CONTROL_CHAR_RE.test(value)) {
    throw Error('连接器 ID 无效')
  }
}

function validateKbConnectorInput(value: unknown): void {
  if (!isPlainRecord(value)) throw Error('连接器参数无效')
  for (const key of Object.keys(value)) {
    if (!['id', 'provider', 'label', 'baseUrl', 'auth', 'scope', 'target', 'sync'].includes(key)) {
      throw Error('连接器参数字段无效')
    }
  }
  if (value.id !== undefined) validateKbConnectorId(value.id)
  if (value.provider !== 'confluence' && value.provider !== 'jira') throw Error('连接器类型无效')
  if (
    typeof value.label !== 'string' ||
    !value.label.trim() ||
    value.label.length > 40 ||
    KB_CONTROL_CHAR_RE.test(value.label)
  ) {
    throw Error('连接器名称无效')
  }
  if (
    typeof value.baseUrl !== 'string' ||
    !value.baseUrl.trim() ||
    value.baseUrl.length > 512 ||
    KB_CONTROL_CHAR_RE.test(value.baseUrl)
  ) {
    throw Error('服务地址无效')
  }
  const auth = value.auth
  if (!isPlainRecord(auth)) throw Error('认证参数无效')
  if (auth.mode !== 'pat' && auth.mode !== 'basic') throw Error('认证方式无效')
  if (
    auth.username !== undefined &&
    (typeof auth.username !== 'string' || auth.username.length > 128 || KB_CONTROL_CHAR_RE.test(auth.username))
  ) {
    throw Error('用户名无效')
  }
  if (
    auth.secret !== undefined &&
    (typeof auth.secret !== 'string' || auth.secret.length > 4096 || KB_CONTROL_CHAR_RE.test(auth.secret))
  ) {
    throw Error('凭据无效')
  }
  const scope = value.scope
  if (!isPlainRecord(scope)) throw Error('同步范围参数无效')
  for (const [key, list] of Object.entries(scope)) {
    if (!['spaceKeys', 'pageIds', 'projectKeys', 'labels'].includes(key)) {
      if (key !== 'extraCql' && key !== 'extraJql') throw Error('同步范围字段无效')
      if (typeof list !== 'string' || list.length > 2000 || KB_CONTROL_CHAR_RE.test(list.replace(/\n/g, ''))) {
        throw Error('附加过滤条件无效')
      }
      continue
    }
    if (
      !Array.isArray(list) ||
      list.length > 50 ||
      !list.every((v) => typeof v === 'string' && v.length <= 80 && !KB_CONTROL_CHAR_RE.test(v))
    ) {
      throw Error('同步范围列表无效')
    }
  }
  const target = value.target
  if (!isPlainRecord(target)) throw Error('归档位置参数无效')
  if (
    typeof target.space !== 'string' ||
    !target.space.trim() ||
    target.space.length > 40 ||
    KB_CONTROL_CHAR_RE.test(target.space)
  ) {
    throw Error('目标知识库空间无效')
  }
  if (target.category !== undefined && (typeof target.category !== 'string' || target.category.length > 120)) {
    throw Error('分类无效')
  }
  if (
    typeof target.entryType !== 'string' ||
    !target.entryType ||
    target.entryType.length > 32 ||
    KB_CONTROL_CHAR_RE.test(target.entryType)
  ) {
    throw Error('条目类型无效')
  }
  if (target.privacy !== 'normal' && target.privacy !== 'private') throw Error('隐私级别无效')
  if (target.mirrorPageTree !== undefined && typeof target.mirrorPageTree !== 'boolean') {
    throw Error('页面树镜像参数无效')
  }
  const sync = value.sync
  if (!isPlainRecord(sync)) throw Error('同步策略参数无效')
  for (const [key, v] of Object.entries(sync)) {
    if (key === 'intervalMinutes') {
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 5 || v > 1440) throw Error('同步间隔无效')
    } else if (key === 'maxItems') {
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 50000) throw Error('同步条数上限无效')
    } else if (key === 'requestIntervalMs') {
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 5000) throw Error('请求间隔无效')
    } else if (['enabled', 'includeComments', 'reprocessAiOnSync', 'directConnection', 'allowSelfSignedCert'].includes(key)) {
      if (typeof v !== 'boolean') throw Error('同步策略参数无效')
    } else {
      throw Error('同步策略字段无效')
    }
  }
}

function validateKbChatScope(scope: unknown): void {
  if (!isPlainRecord(scope)) throw Error('问答范围参数无效')
  for (const [key, value] of Object.entries(scope)) {
    if (value === undefined) continue
    if (key === 'space') {
      if (typeof value !== 'string' || value.length > 100) throw Error('筛选空间无效')
    } else if (key === 'categoryPrefix') {
      if (typeof value !== 'string' || value.length > 300) throw Error('筛选分类无效')
    } else {
      throw Error('问答范围字段无效')
    }
  }
}

function validateAgentArguments(channel: string, [input, mode, modelToken]: unknown[]): void {
  const invalid = 'AI 会话参数无效'
  if (channel === 'plugin:kb:agent-settings') {
    if (!isPlainRecord(input)) throw Error(invalid)
    assertKeys(input, ['enabled', 'autoScan'], invalid)
    const { enabled, autoScan } = input
    if (!Array.isArray(enabled) || enabled.length > 5 || !enabled.every(isKbAgentKind) ||
      new Set(enabled).size !== enabled.length || typeof autoScan !== 'boolean') throw Error(invalid)
    return
  }
  if (channel === 'plugin:kb:agent-choose-root') {
    if (!isKbAgentKind(input) || (mode !== 'directory' && mode !== 'reset' &&
      !(mode === 'file' && input === 'chatgpt'))) throw Error(invalid)
    return
  }
  if (input === undefined) return
  const publishing = channel === 'plugin:kb:agent-publish'
  const reviewing = channel === 'plugin:kb:agent-review' || channel === 'plugin:kb:agent-undo'
  const allowed = publishing ? ['private', 'normal'] :
    channel === 'plugin:kb:agent-ignore' ? ['revision', 'always', 'restore'] : ['local', 'ai']
  if (!reviewing && (typeof mode !== 'string' || !allowed.includes(mode))) throw Error(invalid)
  if (channel === 'plugin:kb:agent-parse') {
    if (mode === 'ai' ? typeof modelToken !== 'string' || !/^[a-f0-9]{64}$/.test(modelToken) : modelToken !== undefined) {
      throw Error(invalid)
    }
  }
  const refs = reviewing ? [input] : input
  if (!Array.isArray(refs) || !refs.length || refs.length > 200) throw Error(invalid)
  const id = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)
  const seen = new Set<string>()
  for (const ref of refs) {
    if (!isPlainRecord(ref)) throw Error(invalid)
    const ai = channel === 'plugin:kb:agent-parse' && mode === 'ai'
    assertKeys(ref, publishing ? ['key', 'revision', 'claimIds'] : ai ? ['key', 'revision', 'reanalyze', 'includeDesignDocs', 'ingestion'] : ['key', 'revision'], invalid)
    if (ref.ingestion !== undefined && !['auto', 'manual', 'summary'].some(value => value === ref.ingestion)) throw Error(invalid)
    if (ref.includeDesignDocs !== undefined && (ref.includeDesignDocs !== true || refs.length !== 1)) throw Error(invalid)
    if (ref.reanalyze !== undefined && ref.reanalyze !== true) throw Error(invalid)
    if (!id(ref.key) || seen.has(ref.key) || !Number.isSafeInteger(ref.revision) || Number(ref.revision) < 1)
      throw Error(invalid)
    seen.add(ref.key)
    if (publishing) {
      const ids = ref.claimIds
      if (!Array.isArray(ids) || !ids.length || ids.length > 500 || !ids.every(id) ||
        new Set(ids).size !== ids.length) throw Error(invalid)
    }
  }
}

function validateKbSearchFilters(filters: unknown): void {
  if (!isPlainRecord(filters)) throw Error('检索筛选条件无效')
  for (const [key, value] of Object.entries(filters)) {
    if (value === undefined) continue
    switch (key) {
      case 'space':
        if (typeof value !== 'string' || value.length > 100) throw Error('筛选空间无效')
        break
      case 'categoryPrefix':
        if (typeof value !== 'string' || value.length > 300) throw Error('筛选分类无效')
        break
      case 'type':
        if (typeof value !== 'string' || !KB_ENTRY_TYPE_ID_RE.test(value))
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
        if (typeof value !== 'string' || !(KB_SOURCE_TYPES as readonly string[]).includes(value))
          throw Error('筛选来源无效')
        break
      case 'agentKind':
        if (!isKbAgentKind(value)) throw Error('会话来源无效')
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

function validateKbEntryTypesConfig(value: unknown): void {
  if (!Array.isArray(value) || value.length === 0 || value.length > 30) {
    throw Error('知识库条目类型配置无效')
  }
  const seenIds = new Set<string>()
  for (const item of value) {
    if (!isPlainRecord(item)) throw Error('知识库条目类型配置无效')
    for (const key of Object.keys(item)) {
      if (key !== 'id' && key !== 'label' && key !== 'description' && key !== 'builtin' && key !== 'fields') {
        throw Error('知识库条目类型配置字段无效')
      }
    }
    if (typeof item.id !== 'string' || !KB_ENTRY_TYPE_ID_RE.test(item.id) || seenIds.has(item.id)) {
      throw Error('知识库条目类型 ID 无效')
    }
    seenIds.add(item.id)
    if (
      typeof item.label !== 'string' ||
      !item.label.trim() ||
      item.label.length > 24 ||
      KB_CONTROL_CHAR_RE.test(item.label)
    ) {
      throw Error('知识库条目类型名称无效')
    }
    if (
      item.description !== undefined &&
      (typeof item.description !== 'string' ||
        item.description.length > 120 ||
        KB_CONTROL_CHAR_RE.test(item.description))
    ) {
      throw Error('知识库条目类型描述无效')
    }
    if (item.builtin !== undefined && typeof item.builtin !== 'boolean') {
      throw Error('知识库条目类型内置标记无效')
    }
    if (!Array.isArray(item.fields) || item.fields.length < 1 || item.fields.length > 8) {
      throw Error('知识库条目类型字段列表无效')
    }
    const seenKeys = new Set<string>()
    for (const field of item.fields) {
      if (!isPlainRecord(field)) throw Error('知识库条目类型字段无效')
      for (const fKey of Object.keys(field)) {
        if (fKey !== 'key' && fKey !== 'label' && fKey !== 'kind') {
          throw Error('知识库条目类型字段属性无效')
        }
      }
      if (
        typeof field.key !== 'string' ||
        !KB_ENTRY_TYPE_FIELD_KEY_RE.test(field.key) ||
        seenKeys.has(field.key)
      ) {
        throw Error('知识库条目类型字段键名无效')
      }
      seenKeys.add(field.key)
      if (
        typeof field.label !== 'string' ||
        !field.label.trim() ||
        field.label.length > 24 ||
        KB_CONTROL_CHAR_RE.test(field.label)
      ) {
        throw Error('知识库条目类型字段名称无效')
      }
      if (field.kind !== 'text' && field.kind !== 'list') {
        throw Error('知识库条目类型字段形态无效')
      }
    }
  }
}

function validateKbSourceSyncOptions(opts: unknown): void {
  if (!isPlainRecord(opts)) throw Error('同步选项无效')
  for (const [key, value] of Object.entries(opts)) {
    if (value === undefined) continue
    if (key === 'reprocessAi') {
      if (typeof value !== 'boolean') throw Error('同步 AI 重处理开关无效')
    } else {
      throw Error('同步选项字段无效')
    }
  }
}
const DISK_CLEANER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const DISK_CLEANER_DRIVE_RE = /^[A-Za-z]:$/

function assertDiskCleanerId(value: unknown, message: string): void {
  if (typeof value !== 'string' || !DISK_CLEANER_ID_RE.test(value)) throw Error(message)
}

function assertDiskCleanerKeys(req: Record<string, unknown>, allowed: string[], message: string): void {
  for (const key of Object.keys(req)) {
    if (!allowed.includes(key)) throw Error(message)
  }
}

function validateDiskCleanerArguments(channel: string, args: unknown[]): void {
  const action = channel.slice('plugin:disk-cleaner:'.length)
  if (action === 'start-scan') {
    if (args[0] === undefined) return
    const req = args[0] as Record<string, unknown>
    assertDiskCleanerKeys(req, ['minFileBytes'], '扫描参数无效')
    if (
      req.minFileBytes !== undefined &&
      (typeof req.minFileBytes !== 'number' || !Number.isFinite(req.minFileBytes) || req.minFileBytes < 0)
    )
      throw Error('扫描阈值无效')
    return
  }
  if (action === 'clean-items') {
    const req = args[0] as Record<string, unknown>
    assertDiskCleanerKeys(req, ['ruleIds', 'scanId', 'indices', 'mode', 'recycleBinDrives'], '清理参数无效')
    if (req.ruleIds !== undefined) {
      if (!Array.isArray(req.ruleIds) || req.ruleIds.length > 500) throw Error('清理规则无效')
      for (const id of req.ruleIds) assertDiskCleanerId(id, '清理规则无效')
    }
    if (req.scanId !== undefined) assertDiskCleanerId(req.scanId, '扫描 ID 无效')
    if (req.indices !== undefined) {
      if (!Array.isArray(req.indices) || req.indices.length > 1000) throw Error('大文件序号无效')
      for (const idx of req.indices) {
        if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0) throw Error('大文件序号无效')
      }
    }
    if (req.mode !== undefined && req.mode !== 'trash' && req.mode !== 'permanent') throw Error('清理模式无效')
    if (req.recycleBinDrives !== undefined) {
      if (!Array.isArray(req.recycleBinDrives) || req.recycleBinDrives.length > 26) throw Error('回收站盘符无效')
      for (const d of req.recycleBinDrives) {
        if (typeof d !== 'string' || !DISK_CLEANER_DRIVE_RE.test(d)) throw Error('回收站盘符无效')
      }
    }
    return
  }
  if (action === 'clean-elevated') {
    const req = args[0] as Record<string, unknown>
    assertDiskCleanerKeys(req, ['actionIds'], '提权清理参数无效')
    if (!Array.isArray(req.actionIds) || req.actionIds.length === 0 || req.actionIds.length > 64)
      throw Error('提权清理参数无效')
    for (const id of req.actionIds) assertDiskCleanerId(id, '提权清理动作无效')
    return
  }
  if (action === 'run-migration') {
    const req = args[0] as Record<string, unknown>
    assertDiskCleanerKeys(req, ['candidateId', 'targetDrive'], '迁移参数无效')
    assertDiskCleanerId(req.candidateId, '迁移目标无效')
    if (typeof req.targetDrive !== 'string' || !DISK_CLEANER_DRIVE_RE.test(req.targetDrive))
      throw Error('迁移目标磁盘无效')
    return
  }
  if (action === 'rollback-migration' || action === 'cleanup-migration-backup') {
    const req = args[0] as Record<string, unknown>
    assertDiskCleanerKeys(req, ['migrationId'], '迁移记录参数无效')
    assertDiskCleanerId(req.migrationId, '迁移记录无效')
    return
  }
  if (action === 'open-in-explorer') {
    const req = args[0] as Record<string, unknown>
    assertDiskCleanerKeys(req, ['scanId', 'index', 'ruleId', 'migrationId', 'candidateId'], '定位参数无效')
    if (Object.keys(req).length === 0) throw Error('定位参数无效')
    if (req.scanId !== undefined) assertDiskCleanerId(req.scanId, '扫描 ID 无效')
    if (req.ruleId !== undefined) assertDiskCleanerId(req.ruleId, '规则 ID 无效')
    if (req.migrationId !== undefined) assertDiskCleanerId(req.migrationId, '迁移记录无效')
    if (req.candidateId !== undefined) assertDiskCleanerId(req.candidateId, '迁移目标无效')
    if (req.index !== undefined && (typeof req.index !== 'number' || !Number.isInteger(req.index) || req.index < 0))
      throw Error('大文件序号无效')
    return
  }
  if (action === 'open-system-setting') {
    const req = args[0] as Record<string, unknown>
    assertDiskCleanerKeys(req, ['target'], '系统设置参数无效')
    if (typeof req.target !== 'string' || req.target.length === 0 || req.target.length > 64 || /[\x00-\x1f\x7f\\]/.test(req.target))
      throw Error('系统设置目标无效')
  }
}

const FRAME_MODES = ['scene', 'even', 'timestamps']
const MAX_FRAME_DATAURL_BYTES = 16 * 1024 * 1024

function assertPlainObject(value: unknown, message: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || ArrayBuffer.isView(value)) {
    throw Error(message)
  }
  return value as Record<string, unknown>
}

function assertKeys(req: Record<string, unknown>, allowed: string[], message: string): void {
  for (const key of Object.keys(req)) {
    if (!allowed.includes(key)) throw Error(message)
  }
}

function assertPositiveNumber(value: unknown, min: number, max: number, message: string): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw Error(message)
}

function assertInteger(value: unknown, min: number, max: number, message: string): void {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw Error(message)
}

function assertLocalPath(value: unknown, message: string): void {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096 || value.includes('\0')) throw Error(message)
}

function validateMediaAnalyzerArguments(channel: string, args: unknown[]): void {
  if (channel === 'plugin:media:extract-frames') {
    const req = assertPlainObject(args[0], '关键帧参数无效')
    assertKeys(
      req,
      ['inputPath', 'outDir', 'mode', 'maxFrames', 'width', 'sceneThreshold', 'timestamps', 'start', 'end'],
      '关键帧参数字段无效'
    )
    assertLocalPath(req.inputPath, '输入文件无效')
    assertLocalPath(req.outDir, '输出目录无效')
    if (typeof req.mode !== 'string' || !FRAME_MODES.includes(req.mode)) throw Error('取帧模式无效')
    if (req.maxFrames !== undefined) assertInteger(req.maxFrames, 1, 500, '帧数上限无效')
    if (req.width !== undefined) assertInteger(req.width, 320, 1920, '帧宽度无效')
    if (req.sceneThreshold !== undefined) assertPositiveNumber(req.sceneThreshold, 0.1, 0.9, '场景阈值无效')
    if (req.timestamps !== undefined) {
      if (!Array.isArray(req.timestamps) || req.timestamps.length === 0 || req.timestamps.length > 16) {
        throw Error('时间戳列表无效')
      }
      for (const stamp of req.timestamps) assertPositiveNumber(stamp, 0, 86400, '时间戳无效')
    }
    if (req.start !== undefined) assertPositiveNumber(req.start, 0, 86400, '起始时间无效')
    if (req.end !== undefined) assertPositiveNumber(req.end, 0, 86400, '结束时间无效')
    if (typeof req.start === 'number' && typeof req.end === 'number' && req.end <= req.start) {
      throw Error('结束时间必须大于起始时间')
    }
    return
  }
  if (channel === 'plugin:media:extract-subtitle') {
    const req = assertPlainObject(args[0], '字幕提取参数无效')
    assertKeys(req, ['inputPath', 'outDir', 'streamIndex'], '字幕提取参数字段无效')
    assertLocalPath(req.inputPath, '输入文件无效')
    assertLocalPath(req.outDir, '输出目录无效')
    assertInteger(req.streamIndex, 0, 15, '字幕轨序号无效')
    return
  }
  if (channel === 'plugin:media:save-sheet') {
    const req = assertPlainObject(args[0], '拼图保存参数无效')
    assertKeys(req, ['inputPath', 'outPath', 'dataUrl'], '拼图保存参数字段无效')
    assertLocalPath(req.inputPath, '输入文件无效')
    assertLocalPath(req.outPath, '输出文件无效')
    const base = (req.outPath as string).split(/[\\/]/).pop() ?? ''
    if (!/^sheet_\d+\.jpg$/i.test(base)) throw Error('拼图文件名无效')
    if (
      typeof req.dataUrl !== 'string' ||
      !req.dataUrl.startsWith('data:image/jpeg;base64,') ||
      req.dataUrl.length > 24 * 1024 * 1024
    ) {
      throw Error('仅支持 JPEG 图片数据')
    }
    return
  }
  if (channel === 'plugin:media:transcribe') {
    const req = assertPlainObject(args[0], '转写参数无效')
    assertKeys(req, ['inputPath', 'outDir', 'modelId', 'language', 'engine'], '转写参数字段无效')
    assertLocalPath(req.inputPath, '输入文件无效')
    assertLocalPath(req.outDir, '输出目录无效')
    if (typeof req.modelId !== 'string' || !(TRANSCRIBE_MODEL_IDS as readonly string[]).includes(req.modelId)) {
      throw Error('转写模型无效')
    }
    if (req.language !== undefined && (typeof req.language !== 'string' || !(WHISPER_LANGUAGES as readonly string[]).includes(req.language))) {
      throw Error('转写语言无效')
    }
    if (req.engine !== undefined && req.engine !== 'auto' && req.engine !== 'builtin') {
      throw Error('转写引擎无效')
    }
    return
  }
  if (channel === 'plugin:media:download-model') {
    if (typeof args[0] !== 'string' || !WHISPER_MODELS.some((model) => model.id === args[0])) {
      throw Error('模型标识无效')
    }
    return
  }
  if (channel === 'plugin:ai:cancel-chat') {
    if (typeof args[0] !== 'string' || !/^[A-Za-z0-9_-]{4,80}$/.test(args[0])) {
      throw Error('AI 请求 ID 无效')
    }
    return
  }
  if (channel === 'plugin:ai:chat-stream') {
    const req = assertPlainObject(args[0], 'AI 请求参数无效')
    assertKeys(req, ['requestId', 'messages'], 'AI 请求参数字段无效')
    if (typeof req.requestId !== 'string' || !/^[A-Za-z0-9_-]{4,80}$/.test(req.requestId)) {
      throw Error('AI 请求 ID 无效')
    }
    if (!Array.isArray(req.messages) || req.messages.length === 0 || req.messages.length > 64) {
      throw Error('AI 消息列表无效')
    }
    let imageBytes = 0
    for (const message of req.messages) {
      const item = assertPlainObject(message, 'AI 消息项无效')
      assertKeys(item, ['role', 'content'], 'AI 消息字段无效')
      if (item.role !== 'system' && item.role !== 'user' && item.role !== 'assistant') throw Error('AI 消息角色无效')
      if (typeof item.content === 'string') {
        if (item.content.length > 200_000) throw Error('AI 消息内容过长')
        continue
      }
      if (!Array.isArray(item.content) || item.content.length === 0 || item.content.length > 64) {
        throw Error('AI 消息内容无效')
      }
      for (const part of item.content) {
        const piece = assertPlainObject(part, 'AI 消息片段无效')
        assertKeys(piece, ['type', 'text', 'image_url'], 'AI 消息片段字段无效')
        if (piece.type === 'text') {
          if (typeof piece.text !== 'string' || piece.text.length > 200_000) throw Error('AI 文本片段无效')
          continue
        }
        if (piece.type !== 'image_url') throw Error('AI 片段类型无效')
        const image = assertPlainObject(piece.image_url, 'AI 图片片段无效')
        assertKeys(image, ['url'], 'AI 图片片段字段无效')
        if (typeof image.url !== 'string' || !image.url.startsWith('data:image/jpeg;base64,')) {
          throw Error('仅支持 JPEG 图片数据')
        }
        imageBytes += image.url.length
        if (imageBytes > MAX_FRAME_DATAURL_BYTES) throw Error('单次请求图片总量超出上限')
      }
    }
  }
}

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
  // disk-cleaner 深层校验：只接受 ID/枚举/盘符等结构化字段，绝不把畸形嵌套对象透传到 service
  if (channel.startsWith('plugin:disk-cleaner:')) validateDiskCleanerArguments(channel, args)
  if (channel.startsWith('plugin:kb:agent-')) validateAgentArguments(channel, args)
  if (channel.startsWith('plugin:media:') || channel.startsWith('plugin:ai:')) validateMediaAnalyzerArguments(channel, args)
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
    if (typeof req.query !== 'string' || req.query.length > 500 || req.query.includes('\0'))
      throw Error('检索关键词无效')
    if (
      req.limit !== undefined &&
      (typeof req.limit !== 'number' || !Number.isInteger(req.limit) || req.limit < 1 || req.limit > 200)
    )
      throw Error('检索条数限制无效')
    if (req.filters !== undefined) {
      validateKbSearchFilters(req.filters)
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
        case 'entryTypes':
          validateKbEntryTypesConfig(value)
          break
        case 'clipboardShortcut':
        case 'screenshotShortcut':
          if (typeof value !== 'string' || value.length > 100) throw Error('快捷键配置无效')
          break
        case 'maxAttachmentBytes':
          if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1024 * 1024 * 1024)
            throw Error('大文件阈值无效')
          break
        case 'fileIngestMode':
          if (value !== 'link' && value !== 'copy') throw Error('文件收录模式无效')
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
  if (channel === 'plugin:kb:list-jobs' && args[1] !== undefined &&
      !['agent','confluence','jira'].some(type => type === args[1])) throw Error('收录记录来源无效')
  if (channel === 'plugin:kb:list-jobs' && args[0] !== undefined) {
    const limit = args[0] as number
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw Error('任务列表数量限制无效')
  }
  if (channel === 'plugin:kb:reprocess-entry' || channel === 'plugin:kb:open-entry') {
    validateKbRelPath(args[0])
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
  if (channel === 'plugin:kb:ask') {
    const req = args[0] as Record<string, unknown>
    for (const key of Object.keys(req)) {
      if (key !== 'requestId' && key !== 'sessionId' && key !== 'question' && key !== 'scope') {
        throw Error('问答参数字段无效')
      }
    }
    if (typeof req.question !== 'string' || !req.question.trim() || req.question.length > 4000) {
      throw Error('提问内容无效')
    }
    if (req.requestId !== undefined && (typeof req.requestId !== 'string' || !KB_REQUEST_ID_RE.test(req.requestId))) {
      throw Error('问答请求 ID 无效')
    }
    if (req.sessionId !== undefined && (typeof req.sessionId !== 'string' || !KB_CHAT_UUID_RE.test(req.sessionId))) {
      throw Error('对话会话 ID 无效')
    }
    if (req.scope !== undefined) {
      validateKbChatScope(req.scope)
    }
  }
  if (channel === 'plugin:kb:cancel-ask') {
    const requestId = args[0] as string
    if (!KB_REQUEST_ID_RE.test(requestId)) throw Error('问答请求 ID 无效')
  }
  if (channel === 'plugin:kb:summarize-search') {
    const req = args[0] as Record<string, unknown>
    for (const key of Object.keys(req)) {
      if (key !== 'requestId' && key !== 'query' && key !== 'hitPaths' && key !== 'filters') {
        throw Error('搜索总结参数字段无效')
      }
    }
    if (typeof req.query !== 'string' || !req.query.trim() || req.query.length > 2000) {
      throw Error('搜索总结关键词无效')
    }
    if (req.requestId !== undefined && (typeof req.requestId !== 'string' || !KB_REQUEST_ID_RE.test(req.requestId))) {
      throw Error('问答请求 ID 无效')
    }
    if (req.hitPaths !== undefined) {
      if (!Array.isArray(req.hitPaths) || req.hitPaths.length > 100) {
        throw Error('搜索命中路径列表无效')
      }
      for (const p of req.hitPaths) {
        validateKbRelPath(p, '搜索命中路径无效')
      }
    }
    if (req.filters !== undefined) {
      validateKbSearchFilters(req.filters)
    }
  }
  if (channel === 'plugin:kb:get-chat' || channel === 'plugin:kb:delete-chat') {
    const sessionId = args[0] as string
    if (!KB_CHAT_UUID_RE.test(sessionId)) throw Error('对话会话 ID 无效')
  }
  if (channel === 'plugin:kb:rename-chat') {
    const sessionId = args[0] as string
    const title = args[1] as string
    if (!KB_CHAT_UUID_RE.test(sessionId)) throw Error('对话会话 ID 无效')
    if (!title.trim() || title.length > 120 || title.includes('\0')) throw Error('对话标题无效')
  }
  if (channel === 'plugin:kb:promote-summary-chat') {
    const input = args[0] as Record<string, unknown>
    for (const key of Object.keys(input)) {
      if (
        key !== 'query' &&
        key !== 'answer' &&
        key !== 'citations' &&
        key !== 'conflictHints' &&
        key !== 'usage' &&
        key !== 'model' &&
        key !== 'scope'
      ) {
        throw Error('转存对话参数字段无效')
      }
    }
    if (typeof input.query !== 'string' || !input.query.trim() || input.query.length > 2000) {
      throw Error('转存对话查询词无效')
    }
    if (typeof input.answer !== 'string' || input.answer.length > 200_000) {
      throw Error('转存对话回答内容无效')
    }
    if (!Array.isArray(input.citations) || input.citations.length > 50) {
      throw Error('引用来源列表无效')
    }
    for (const cit of input.citations) {
      if (!isPlainRecord(cit)) throw Error('引用来源项无效')
      if (typeof cit.index !== 'number' || !Number.isInteger(cit.index) || cit.index < 1 || cit.index > 100) {
        throw Error('引用编号无效')
      }
      validateKbRelPath(cit.path, '引用路径无效')
      if (typeof cit.title !== 'string' || cit.title.length > 500) throw Error('引用标题无效')
      if (typeof cit.space !== 'string' || cit.space.length > 100) throw Error('引用空间无效')
      if (typeof cit.category !== 'string' || cit.category.length > 300) throw Error('引用分类无效')
      if (cit.status !== 'active' && cit.status !== 'superseded') throw Error('引用状态无效')
      if (typeof cit.capturedAt !== 'string' || cit.capturedAt.length > 64) throw Error('引用时间无效')
      if (typeof cit.updatedAt !== 'string' || cit.updatedAt.length > 64) throw Error('引用更新时间无效')
      if (cit.heading !== undefined && (typeof cit.heading !== 'string' || cit.heading.length > 300)) {
        throw Error('引用小节标题无效')
      }
      if (cit.isImage !== undefined && typeof cit.isImage !== 'boolean') throw Error('引用图片标记无效')
      if (
        cit.imageDataUrl !== undefined &&
        (typeof cit.imageDataUrl !== 'string' ||
          cit.imageDataUrl.length > 2 * 1024 * 1024 ||
          (cit.imageDataUrl.length > 0 && !cit.imageDataUrl.startsWith('data:image/')))
      ) {
        throw Error('引用图片预览无效')
      }
      if (cit.snippet !== undefined && (typeof cit.snippet !== 'string' || cit.snippet.length > 2000)) {
        throw Error('引用片段无效')
      }
    }
    if (input.conflictHints !== undefined) {
      if (!Array.isArray(input.conflictHints) || input.conflictHints.length > 50) {
        throw Error('冲突提示列表无效')
      }
      for (const hint of input.conflictHints) {
        if (!isPlainRecord(hint)) throw Error('冲突提示项无效')
        validateKbRelPath(hint.olderPath, '冲突旧条目路径无效')
        validateKbRelPath(hint.newerPath, '冲突新条目路径无效')
        if (
          typeof hint.olderTitle !== 'string' ||
          hint.olderTitle.length > 500 ||
          typeof hint.newerTitle !== 'string' ||
          hint.newerTitle.length > 500 ||
          typeof hint.olderDate !== 'string' ||
          hint.olderDate.length > 64 ||
          typeof hint.newerDate !== 'string' ||
          hint.newerDate.length > 64 ||
          typeof hint.reason !== 'string' ||
          hint.reason.length > 500
        ) {
          throw Error('冲突提示字段无效')
        }
      }
    }
    if (input.usage !== undefined) {
      if (
        !isPlainRecord(input.usage) ||
        typeof input.usage.promptTokens !== 'number' ||
        !Number.isFinite(input.usage.promptTokens) ||
        input.usage.promptTokens < 0 ||
        typeof input.usage.completionTokens !== 'number' ||
        !Number.isFinite(input.usage.completionTokens) ||
        input.usage.completionTokens < 0 ||
        typeof input.usage.totalTokens !== 'number' ||
        !Number.isFinite(input.usage.totalTokens) ||
        input.usage.totalTokens < 0
      ) {
        throw Error('Token 用量参数无效')
      }
    }
    if (input.model !== undefined && (typeof input.model !== 'string' || input.model.length > 200)) {
      throw Error('模型名称无效')
    }
    if (input.scope !== undefined) {
      validateKbChatScope(input.scope)
    }
  }
  if (channel === 'plugin:kb:mark-superseded') {
    validateKbRelPath(args[0], '旧条目路径无效')
    validateKbRelPath(args[1], '新条目路径无效')
  }
  if (channel === 'plugin:kb:timeline' && args[0] !== undefined) {
    const req = args[0] as Record<string, unknown>
    for (const [key, value] of Object.entries(req)) {
      if (value === undefined) continue
      switch (key) {
        case 'sourceType':
          if (typeof value !== 'string' || !(KB_SOURCE_TYPES as readonly string[]).includes(value)) throw Error('时间线来源筛选无效')
          break
        case 'space':
          if (typeof value !== 'string' || value.length > 100) throw Error('时间线空间筛选无效')
          break
        case 'type':
          if (typeof value !== 'string' || !KB_ENTRY_TYPE_ID_RE.test(value))
            throw Error('时间线类型筛选无效')
          break
        case 'dateFrom':
        case 'dateTo':
          if (
            typeof value !== 'string' ||
            value.trim().length === 0 ||
            value.length > 64 ||
            Number.isNaN(Date.parse(value.trim()))
          )
            throw Error('时间线日期范围无效')
          break
        case 'excludePrivate':
          if (typeof value !== 'boolean') throw Error('时间线隐私开关无效')
          break
        case 'limit':
          if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 500)
            throw Error('时间线分页条数无效')
          break
        case 'offset':
          if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 100_000)
            throw Error('时间线分页偏移无效')
          break
        default:
          throw Error('时间线查询字段无效')
      }
    }
  }
  if (
    channel === 'plugin:kb:topic-evolution' ||
    channel === 'plugin:kb:open-source-file' ||
    channel === 'plugin:kb:reveal-source-file'
  ) {
    validateKbRelPath(args[0])
  }
  if (channel === 'plugin:kb:sync-source') {
    validateKbRelPath(args[0])
    if (args[1] !== undefined) {
      validateKbSourceSyncOptions(args[1])
    }
  }
  if (channel === 'plugin:kb:sync-sources-batch') {
    const relPaths = args[0] as string[]
    if (relPaths.length === 0 || relPaths.length > 200) {
      throw Error('批量同步条目数量无效')
    }
    for (const p of relPaths) {
      validateKbRelPath(p)
    }
    if (args[1] !== undefined) {
      validateKbSourceSyncOptions(args[1])
    }
  }
  if (channel === 'plugin:kb:connector-save' || channel === 'plugin:kb:connector-test') {
    validateKbConnectorInput(args[0])
  }
  if (
    channel === 'plugin:kb:connector-delete' ||
    channel === 'plugin:kb:connector-import-preview' ||
    channel === 'plugin:kb:connector-sync' ||
    channel === 'plugin:kb:connector-cancel' ||
    channel === 'plugin:kb:connector-full-reconcile'
  ) {
    validateKbConnectorId(args[0])
  }
  if (channel === 'plugin:kb:connector-status' && args[0] !== undefined) {
    validateKbConnectorId(args[0])
  }
  if (channel === 'plugin:kb:connector-remote-spaces' || channel === 'plugin:kb:connector-remote-projects') {
    const ref = args[0] as Record<string, unknown>
    const hasId = typeof ref.connectorId === 'string'
    const hasDraft = isPlainRecord(ref.draft)
    if (hasId === hasDraft) throw Error('范围查询参数无效（connectorId 与 draft 二选一）')
    if (hasId) validateKbConnectorId(ref.connectorId)
    if (hasDraft) validateKbConnectorInput(ref.draft)
  }
  if (channel === 'plugin:kb:connector-import-selected') {
    validateKbConnectorId(args[0])
    const ids = args[1] as string[]
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 500) throw Error('导入条目列表无效')
    for (const id of ids) {
      if (typeof id !== 'string' || !id.trim() || id.length > 128 || KB_CONTROL_CHAR_RE.test(id)) {
        throw Error('导入条目 ID 无效')
      }
    }
  }
  if (channel === 'plugin:kb:connector-import-url') {
    validateKbConnectorId(args[0])
    if (
      typeof args[1] !== 'string' ||
      !args[1].trim() ||
      args[1].length > 2048 ||
      KB_CONTROL_CHAR_RE.test(args[1])
    ) {
      throw Error('链接或标识无效')
    }
  }
  if (channel === 'plugin:kb:connector-sync-entry') {
    validateKbRelPath(args[0])
  }
  if (channel === 'plugin:kb:connector-plan') {
    validateKbConnectorId(args[0])
  }
  if (channel === 'plugin:kb:connector-execute-plan') {
    validateKbConnectorId(args[0])
    for (const list of [args[1], args[2]]) {
      if (
        !Array.isArray(list) ||
        list.length > 4096 ||
        !list.every(
          (v) => typeof v === 'string' && v.trim().length > 0 && v.length <= 128 && !KB_CONTROL_CHAR_RE.test(v)
        )
      ) {
        throw Error('同步计划条目列表无效')
      }
    }
  }
  if (channel === 'plugin:kb:apply-source-remap') {
    const mappings = args[0] as unknown[]
    if (mappings.length === 0 || mappings.length > 500) {
      throw Error('源文件重映射条目数量无效')
    }
    for (const item of mappings) {
      if (!isPlainRecord(item)) {
        throw Error('源文件重映射参数项无效')
      }
      for (const key of Object.keys(item)) {
        if (key !== 'relativePath' && key !== 'newSourcePath') {
          throw Error('源文件重映射参数字段无效')
        }
      }
      const rel = item.relativePath
      const nextSrc = item.newSourcePath
      if (typeof rel !== 'string' || !rel.trim() || rel.length > 300 || rel.includes('\0')) {
        throw Error('重映射条目路径无效')
      }
      if (typeof nextSrc !== 'string' || !nextSrc.trim() || nextSrc.length > 500 || nextSrc.includes('\0')) {
        throw Error('重映射新源文件路径无效')
      }
    }
  }
  if (channel === 'plugin:kb:scan-directory-ingest') {
    validateKbLocalPathArg(args[0], '收录目录路径无效')
  }
  if (channel === 'plugin:kb:ingest-directory-batch') {
    const req = args[0] as Record<string, unknown>
    for (const key of Object.keys(req)) {
      if (
        key !== 'dirPath' &&
        key !== 'filePaths' &&
        key !== 'preferredSpace' &&
        key !== 'fileIngestMode' &&
        key !== 'skipDuplicates'
      ) {
        throw Error('批量收录参数字段无效')
      }
    }
    validateKbLocalPathArg(req.dirPath, '批量收录目录路径无效')
    if (!Array.isArray(req.filePaths) || req.filePaths.length === 0 || req.filePaths.length > 200) {
      throw Error('批量收录文件列表无效')
    }
    for (const filePath of req.filePaths) {
      validateKbLocalPathArg(filePath, '批量收录文件路径无效')
    }
    if (
      req.preferredSpace !== undefined &&
      (typeof req.preferredSpace !== 'string' ||
        !req.preferredSpace.trim() ||
        req.preferredSpace.length > 40 ||
        KB_CONTROL_CHAR_RE.test(req.preferredSpace))
    ) {
      throw Error('批量收录目标空间无效')
    }
    if (req.fileIngestMode !== undefined && req.fileIngestMode !== 'link' && req.fileIngestMode !== 'copy') {
      throw Error('批量收录文件模式无效')
    }
    if (req.skipDuplicates !== undefined && typeof req.skipDuplicates !== 'boolean') {
      throw Error('批量收录去重开关无效')
    }
  }
  if (channel === 'plugin:kb:rename-category') {
    const req = args[0] as Record<string, unknown>
    for (const key of Object.keys(req)) {
      if (key !== 'space' && key !== 'fromCategory' && key !== 'toCategory') {
        throw Error('分类整理参数字段无效')
      }
    }
    if (
      typeof req.space !== 'string' ||
      !req.space.trim() ||
      req.space.length > 40 ||
      KB_CONTROL_CHAR_RE.test(req.space)
    ) {
      throw Error('整理空间名称无效')
    }
    if (
      typeof req.fromCategory !== 'string' ||
      !req.fromCategory.trim() ||
      req.fromCategory.length > 160 ||
      KB_CONTROL_CHAR_RE.test(req.fromCategory)
    ) {
      throw Error('源分类路径无效')
    }
    if (
      typeof req.toCategory !== 'string' ||
      req.toCategory.length > 160 ||
      KB_CONTROL_CHAR_RE.test(req.toCategory)
    ) {
      throw Error('目标分类路径无效')
    }
  }
  if (channel === 'plugin:kb:rename-tag') {
    const req = args[0] as Record<string, unknown>
    for (const key of Object.keys(req)) {
      if (key !== 'fromTag' && key !== 'toTag') {
        throw Error('标签整理参数字段无效')
      }
    }
    if (
      typeof req.fromTag !== 'string' ||
      !req.fromTag.trim() ||
      req.fromTag.length > 50 ||
      KB_CONTROL_CHAR_RE.test(req.fromTag)
    ) {
      throw Error('原标签名称无效')
    }
    if (
      typeof req.toTag !== 'string' ||
      req.toTag.length > 50 ||
      KB_CONTROL_CHAR_RE.test(req.toTag)
    ) {
      throw Error('目标标签名称无效')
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
