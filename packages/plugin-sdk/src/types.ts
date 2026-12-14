/**
 * 豆角工具箱插件系统标准契约与类型定义 (V2.0)
 */

export type CapabilityType =
  | 'workspace'
  | 'object.storage'
  | 'network.request'
  | 'download.enqueue'
  | 'browser.login'
  | 'browser.extract'
  | 'media.merge'
  | 'media.convert'
  | 'clipboard.history'
  | 'samba.client'
  | 'lan.transfer'
  | 'screen.capture'
  | 'screen.record'
  | 'screen.pin'
  | 'drop.shelf'
  | 'remote.desktop.view'
  | 'remote.desktop.control'
  | 'remote.file.transfer'
  | 'remote.clipboard.sync'
  | 'disk.clean'
  | 'knowledge.base'
  | 'knowledge.base.ingest'
  | 'ai.assistant'
  | 'ui.dialog';

export interface NetworkCapability {
  capability: 'network.request';
  hosts: string[];
  methods?: ('GET' | 'POST' | 'PUT' | 'DELETE' | 'HEAD')[];
}

export interface DownloadCapability {
  capability: 'download.enqueue';
  formats?: string[];
}

export interface BrowserLoginCapability {
  capability: 'browser.login';
  domain: string;
}

export interface MediaMergeCapability {
  capability: 'media.merge';
}

export interface MediaConvertCapability {
  capability: 'media.convert';
}

export interface ClipboardCapability {
  capability: 'clipboard.history';
}

export interface SambaCapability {
  capability: 'samba.client';
}

export interface LanTransferCapability {
  capability: 'lan.transfer';
}

export interface ScreenCaptureCapability {
  capability: 'screen.capture';
}

export interface ScreenRecordingCapability {
  capability: 'screen.record';
}

export interface ScreenPinCapability {
  capability: 'screen.pin';
}

export interface DropShelfCapability {
  capability: 'drop.shelf';
}

export interface RemoteAssistCapability {
  capability: 'remote.desktop.view' | 'remote.desktop.control';
}

export interface RemoteFileTransferCapability {
  capability: 'remote.file.transfer';
}

export interface RemoteClipboardSyncCapability {
  capability: 'remote.clipboard.sync';
}

export interface DiskCleanCapability {
  capability: 'disk.clean';
}

export interface KnowledgeBaseCapability {
  capability: 'knowledge.base';
}

export interface KnowledgeBaseIngestCapability {
  capability: 'knowledge.base.ingest';
}

export type PluginCapability =
  | NetworkCapability
  | DownloadCapability
  | BrowserLoginCapability
  | MediaMergeCapability
  | MediaConvertCapability
  | ClipboardCapability
  | SambaCapability
  | LanTransferCapability
  | ScreenCaptureCapability
  | ScreenRecordingCapability
  | ScreenPinCapability
  | DropShelfCapability
  | RemoteAssistCapability
  | RemoteFileTransferCapability
  | RemoteClipboardSyncCapability
  | DiskCleanCapability
  | KnowledgeBaseCapability
  | KnowledgeBaseIngestCapability
  | { capability: CapabilityType; [key: string]: any };

export interface SambaConfig {
  host: string;
  port?: number;
  share: string;
  basePath?: string;
  username?: string;
  password?: string;
  domain?: string;
  workgroup?: string;
}

export interface SambaProfile {
  id: string;
  name: string;
  config: SambaConfig;
  createdAt: number;
  lastConnected?: number;
}

export interface SambaFileItem {
  name: string;
  path: string;
  isDirectory: boolean;
  size: number;
  mtime: number;
  birthtime?: number;
  extension: string;
}

export interface SambaTransferProgress {
  id: string;
  type: 'upload' | 'download';
  fileName: string;
  transferredBytes: number;
  totalBytes: number;
  progress: number;
  speed: string;
  status: 'transferring' | 'completed' | 'failed' | 'cancelled';
  error?: string;
}

export interface PluginEngines {
  doujiao: string;    // e.g. ">=0.2.0 <0.3.0"
  pluginApi: string;  // e.g. "^1.0.0"
}

export interface PluginEntrypoints {
  ui: string;         // e.g. "dist/index.html"
}

export interface PluginManifest {
  $schema?: string;
  id: string;
  publisher: string;
  name: string;
  version: string;
  description: string;
  icon?: string;
  engines: PluginEngines;
  entrypoints: PluginEntrypoints;
  permissions: PluginCapability[];
  requires?: Record<string, string>; // e.g. { "host.media.ffmpeg": ">=6 <8" }
}

export interface NetworkRequestOptions {
  url: string;
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'HEAD';
  headers?: Record<string, string>;
  body?: string | FormData | Record<string, any>;
  timeout?: number;
  responseType?: 'json' | 'text' | 'arraybuffer';
}

export interface NetworkResponse<T = any> {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  data: T;
}

export interface DownloadTaskRequest {
  url: string;
  audioUrl?: string; // 可选的独立伴音流（音视频分离场景，宿主将自动使用 FFmpeg 执行无损混流）
  filename: string;
  headers?: Record<string, string>;
  extra?: {
    coverUrl?: string;
    authorName?: string;
    title?: string;
    duration?: number;
    platform?: string;
    quality?: string;
    [key: string]: any;
  };
}

export interface DownloadProgressInfo {
  taskId: string;
  filename: string;
  downloadedBytes: number;
  totalBytes: number;
  progress: number; // 0 to 100
  speed: string;
  status: 'pending' | 'downloading' | 'merging' | 'completed' | 'failed' | 'paused';
  error?: string;
}

export interface ClipboardHistorySettings {
  enabled: boolean;
  pausedUntil: number;
  excludedApps: string[];
  retentionDays: number;
  watching: boolean;
  unavailable: boolean;
}

export interface ClipboardItem {
  id: string;
  text: string;
  type: 'text' | 'image';
  timestamp: number;
  charCount: number;
  lineCount: number;
  pinned: boolean;
  dataUrl?: string;
  width?: number;
  height?: number;
  thumbnail?: string;
}

export interface PluginContext {
  pluginId: string;
  version: string;
}

export interface PluginLifecycle {
  activate?(context: PluginContext): Promise<void> | void;
  deactivate?(): Promise<void> | void;
  dispose?(): void;
}

export type PluginIntent =
  | {
      type: 'open-file';
      root: 'knowledge-base' | 'markdown-editor';
      path: string;
      heading?: string;
    }
  | {
      type: 'ingest-directory';
      dirPath: string;
    }
  | {
      type: 'open-run';
      runId: string;
    };

export interface LanTransferServerStatus {
  running: boolean;
  port: number;
  ip: string;
  allIps: Array<{ name: string; ip: string; isDefault: boolean }>;
  url: string;
  qrCodeSvg: string;
  connectedDevices: Array<{ id: string; deviceName: string; ip: string; lastSeen: number }>;
  saveDirectory: string;
  authEnabled: boolean;
  authPin: string;
  pairExpiresAt?: number;
  autoPinInQr: boolean;
}

export interface LanTransferSharedFile {
  id: string;
  name: string;
  size: number;
  localPath: string;
  mimeType: string;
  downloadCount: number;
  createdAt: number;
}

export interface LanTransferReceivedFile {
  id: string;
  name: string;
  size: number;
  localPath: string;
  mimeType: string;
  senderDevice: string;
  senderIp: string;
  receivedAt: number;
}

export interface LanTransferMessage {
  id: string;
  text: string;
  sender: 'pc' | 'mobile';
  senderDevice?: string;
  timestamp: number;
}

export interface LanTransferEvent {
  type:
    | 'file-received'
    | 'message-received'
    | 'device-connected'
    | 'device-disconnected'
    | 'share-downloaded'
    | 'upload-progress'
    | 'server-status';
  payload: any;
}

export interface WorkspaceFileItem {
  name: string;
  relativePath: string;
  size: number;
  updatedAt: number;
  isDirectory?: boolean;
}

export interface WorkspaceSnapshotItem {
  id: string;
  timestamp: number;
  type: 'auto' | 'milestone';
  label?: string;
  charCount: number;
  size: number;
  summary?: string;
}

export interface WorkspaceGitStatus {
  installed: boolean;
  isRepo: boolean;
  branch?: string;
  clean?: boolean;
  modifiedFiles?: string[];
  untrackedFiles?: string[];
  stagedFiles?: string[];
}

export interface WorkspaceGitCommitItem {
  hash: string;
  shortHash: string;
  author: string;
  date: string;
  timestamp: number;
  message: string;
}

export interface ScreenCaptureOptions {
  /** 截图时是否隐藏宿主主窗口 (默认 true) */
  hideWindow?: boolean;
  /** 截图模式: 'snip' (划选截图) | 'fullscreen' (全屏直截), 默认 'snip' */
  mode?: 'snip' | 'fullscreen';
}

export interface ScreenCaptureResult {
  success: boolean;
  canceled?: boolean;
  dataUrl?: string;
  bounds?: { x: number; y: number; width: number; height: number };
  error?: string;
}

export interface FFmpegConvertOptions {
  inputPath: string;
  outputPath: string;
  format?: string;
  startTime?: string | number;
  duration?: string | number;
  videoCodec?: string;
  audioCodec?: string;
  audioBitrate?: string;
  videoBitrate?: string;
  crf?: number;
  scale?: string;
  fps?: number;
  isGif?: boolean;
  extraArgs?: string[];
}

export interface FFmpegConvertProgress {
  taskId: string;
  percent: number;
  timemark?: string;
  fps?: number;
  speed?: string;
  bitrate?: string;
  status: 'running' | 'completed' | 'failed' | 'canceled';
  error?: string;
  outputPath?: string;
}

export interface SubtitleStreamInfo {
  index: number;
  language?: string;
  codec: string;
}

export interface FrameExtractOptions {
  inputPath: string;
  outDir: string;
  mode: 'scene' | 'even' | 'timestamps';
  maxFrames?: number;
  width?: number;
  sceneThreshold?: number;
  timestamps?: number[];
  start?: number;
  end?: number;
}

export interface ExtractedFrameInfo {
  file: string;
  timestamp: number;
  width?: number;
  bytes?: number;
  blur?: number;
  /** 场景切点强度 0~1（来自 FFmpeg lavfi.scene_score） */
  sceneScore?: number;
  selected?: boolean;
  score?: number;
  signals?: { ocrNovel?: boolean; dupOf?: string | null };
}

export interface FrameExtractResult {
  success: boolean;
  taskId: string;
  outDir: string;
  frames: ExtractedFrameInfo[];
}

export interface SubtitleExtractOptions {
  inputPath: string;
  outDir: string;
  streamIndex: number;
}

export interface TranscribeOptions {
  inputPath: string;
  outDir: string;
  modelId: 'tiny-q5_1' | 'base-q5_1' | 'large-v3-turbo-q5_0';
  language?: 'auto' | 'zh' | 'en' | 'ja' | 'ko';
  /** auto：优先原生 whisper-cli；builtin：直接用内置 ONNX 引擎（原生被安全软件拦截时用） */
  engine?: 'auto' | 'builtin';
}

export interface TranscriptSegment {
  start: number;
  end: number;
  text: string;
}

export interface TranscribeResult {
  success: boolean;
  taskId: string;
  outDir: string;
  transcriptPath: string;
  srtPath: string;
  segments: TranscriptSegment[];
  language: string;
  modelId: string;
}

export interface TranscribeModelStatus {
  modelId: string;
  installed: boolean;
  bytes?: number;
  progress?: number;
}

export interface VisionModelsStatus {
  embedding: { installed: boolean; bytes?: number; progress?: number };
  ocrLanguages: string[];
  assetsUrl: string;
}

export interface AiChatMessageContentPart {
  type: 'text' | 'image_url';
  text?: string;
  image_url?: { url: string };
}

export interface AiChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string | AiChatMessageContentPart[];
}

export interface AiProgressEvent {
  requestId: string;
  kind: 'start' | 'reasoning' | 'delta' | 'done' | 'canceled' | 'error';
  delta?: string;
  error?: string;
}

export interface MediaProbeInfo {
  format?: string;
  duration?: number;
  size?: number;
  bitrate?: number;
  width?: number;
  height?: number;
  videoCodec?: string;
  fps?: number;
  audioCodec?: string;
  sampleRate?: number;
  channels?: number;
  subtitleStreams?: SubtitleStreamInfo[];
}

/**
 * 宿主向沙箱环境注入的 SDK 核心门面
 */
export interface DoujiaoSDK {
  readonly version: string;
  readonly pluginId: string;

  /** 获取拖拽 File 对象的本地绝对路径 (兼容 Electron 33+ 安全策略) */
  getPathForFile?(file: File): string;

  /** 本地工作目录与持久化文件管理 (独立于应用，卸载不丢失) */
  workspace?: {
    getDirectory(scope?: string): Promise<string>;
    setDirectory(directory: string, scope?: string): Promise<string>;
    selectDirectory(defaultPath?: string): Promise<{ canceled: boolean; directoryPath?: string }>;
    /** onBatch receives newly discovered files. The promise still returns the complete sorted list. */
    listFiles(scope?: string, extensions?: string[], subPath?: string, recursive?: boolean, onBatch?: (files: WorkspaceFileItem[]) => void): Promise<WorkspaceFileItem[]>;
    readPhotoPreview?(relativePath: string): Promise<{ dataUrl: string; exifHeader?: string }>;
    readFile(relativePath: string, scope?: string): Promise<string>;
    writeFile(relativePath: string, content: string, scope?: string): Promise<{ success: boolean; filePath: string }>;
    deleteFile(relativePath: string, scope?: string): Promise<boolean>;
    trashFile?(relativePath: string, scope?: string): Promise<boolean>;
    showItemInFolder?(relativePath: string, scope?: string): Promise<boolean>;
    copyImage?(relativePath: string, scope?: string): Promise<boolean>;
    renameFile(oldName: string, newName: string, scope?: string): Promise<boolean>;
    createDirectory(relativePath: string, scope?: string): Promise<{ success: boolean; dirPath: string }>;
    openDirectory(scope?: string): Promise<void>;
    resetDirectory(scope?: string): Promise<string>;
    saveFileAs(content: string, defaultName?: string, extensions?: string[]): Promise<{ canceled: boolean; filePath?: string; fileName?: string }>;
    selectFileToOpen(extensions?: string[]): Promise<{ canceled: boolean; filePath?: string; content?: string; fileName?: string }>;

    /** 时间轴历史快照 (Local History) */
    history?: {
      saveSnapshot(scope: string, relativePath: string, content: string, type?: 'auto' | 'milestone', label?: string): Promise<WorkspaceSnapshotItem>;
      listSnapshots(scope: string, relativePath: string): Promise<WorkspaceSnapshotItem[]>;
      getSnapshot(scope: string, relativePath: string, snapshotId: string): Promise<string>;
      deleteSnapshot(scope: string, relativePath: string, snapshotId: string): Promise<boolean>;
    };

    /** 专业 Git 版本控制 (Git Version Control) */
    git?: {
      getStatus(scope: string): Promise<WorkspaceGitStatus>;
      init(scope: string): Promise<{ success: boolean; message?: string }>;
      commit(scope: string, message: string, files?: string[]): Promise<{ success: boolean; commitHash?: string; error?: string }>;
      getLog(scope: string, relativePath?: string, maxCount?: number): Promise<WorkspaceGitCommitItem[]>;
      showFile(scope: string, commitHash: string, relativePath: string): Promise<string>;
      checkout(scope: string, commitHash: string, relativePath: string): Promise<{ success: boolean; error?: string }>;
    };
  };

  /** 网络请求代理（受控附加 Cookie 与安全 Header） */
  network: {
    request<T = any>(options: NetworkRequestOptions): Promise<NetworkResponse<T>>;
  };

  /** 下载任务引擎（宿主持有生命周期） */
  download: {
    enqueue(task: DownloadTaskRequest): Promise<{ taskId: string }>;
    claim?(taskId: string): Promise<{ savePath: string }>;
    onProgress(callback: (info: DownloadProgressInfo) => void): () => void; // 返回取消订阅函数
    openSaveDirectory(): Promise<void>;
  };

  /** 浏览器登录会话管理 */
  auth: {
    requestLogin(domain: string): Promise<{ success: boolean; message?: string }>;
    getStatus(domain: string): Promise<{ loggedIn: boolean; nickname?: string }>;
  };

  /** 剪贴板历史管理 */
  clipboard?: {
    getSettings?(): Promise<ClipboardHistorySettings>;
    setSettings?(update: Partial<Pick<ClipboardHistorySettings, 'enabled' | 'retentionDays' | 'excludedApps'>>): Promise<ClipboardHistorySettings>;
    pause?(minutes: number): Promise<ClipboardHistorySettings>;
    listPreviews?(): Promise<ClipboardItem[]>;
    getImage?(id: string): Promise<string | undefined>;
    getHistory(): Promise<ClipboardItem[]>;
    writeText(text: string): Promise<boolean>;
    writeImage(dataUrl: string): Promise<boolean>;
    deleteItem(id: string): Promise<boolean>;
    clearHistory(): Promise<boolean>;
    togglePin(id: string): Promise<boolean>;
    onChanged(callback: (items: ClipboardItem[]) => void, previewsOnly?: boolean): () => void;
  };

  /** 媒体处理能力（FFmpeg 受控执行） */
  media?: {
    merge(options: { videoPath: string; audioPath: string; outputPath: string }): Promise<{ success: boolean; error?: string }>;
    checkFFmpeg(): Promise<{ installed: boolean; version?: string; path?: string }>;
    convert(options: FFmpegConvertOptions): Promise<{ success: boolean; taskId: string; outputPath?: string; error?: string }>;
    probe?(filePath: string): Promise<MediaProbeInfo>;
    cancelConvert?(taskId: string): Promise<boolean>;
    showItemInFolder?(localPath: string): Promise<boolean>;
    openPath?(localPath: string): Promise<boolean>;
    onProgress?(callback: (progress: FFmpegConvertProgress) => void): () => void;
    extractFrames?(options: FrameExtractOptions): Promise<FrameExtractResult>;
    cancelExtractFrames?(taskId: string): Promise<boolean>;
    readFrame?(framePath: string): Promise<{ dataUrl: string }>;
    extractSubtitle?(options: SubtitleExtractOptions): Promise<{ success: boolean; outputPath: string }>;
    saveSheet?(options: { inputPath: string; outPath: string; dataUrl: string }): Promise<{ outputPath: string }>;
  };

  /** AI 转写与官方代发（video-analyzer 官方专属 ai.proxy） */
  ai?: {
    transcribe?(options: TranscribeOptions): Promise<TranscribeResult>;
    cancelTranscribe?(taskId: string): Promise<boolean>;
    transcribeStatus?(): Promise<{ binaryInstalled: boolean; models: TranscribeModelStatus[]; busy: boolean; blocked?: boolean; binaryDir?: string; baseDir?: string; avThirdParty?: string; missingRuntime?: string[] }>;
    downloadModel?(modelId: string): Promise<boolean>;
    installTranscribe?(): Promise<{ installed: boolean }>;
    importTranscribe?(): Promise<{ installed: boolean }>;
    whisperExclusion?(): Promise<{ excluded: boolean; detail?: string }>;
    openVcRedist?(): Promise<boolean>;
    chatStream?(request: { requestId: string; messages: AiChatMessage[] }): Promise<{
      accepted: boolean;
      content?: string;
      reasoning?: string;
      usage?: { promptTokens: number; completionTokens: number; totalTokens: number };
    }>;
    cancelChat?(requestId: string): Promise<{ canceled: boolean }>;
    onAiProgress?(callback: (event: AiProgressEvent) => void): () => void;
  };

  /** 共享视觉模型池状态（litertlm / traineddata） */
  vision?: {
    modelsStatus(): Promise<VisionModelsStatus>;
  };

  /** Samba 文件系统管理能力 */
  samba?: {
    getProfiles(): Promise<SambaProfile[]>;
    saveProfile(profile: SambaProfile): Promise<boolean>;
    deleteProfile(id: string): Promise<boolean>;
    testConnection(config: SambaConfig): Promise<{ success: boolean; error?: string }>;
    connect(profileId: string): Promise<{ success: boolean; error?: string }>;
    disconnect(profileId: string): Promise<boolean>;
    listDirectory(profileId: string, path: string): Promise<SambaFileItem[]>;
    createDirectory(profileId: string, path: string): Promise<boolean>;
    deleteItem(profileId: string, path: string, isDirectory: boolean): Promise<boolean>;
    renameItem(profileId: string, oldPath: string, newPath: string): Promise<boolean>;
    readFileText(profileId: string, path: string, maxBytes?: number): Promise<string>;
    getThumbnail(profileId: string, path: string, mimeType: string, size: number): Promise<string | null>;
    uploadFile(profileId: string, localFilePath: string, remoteDirectory: string): Promise<{ success: boolean; error?: string }>;
    downloadFile(profileId: string, remoteFilePath: string, localSavePath?: string): Promise<{ success: boolean; localPath?: string; error?: string }>;
    getFileStreamUrl(profileId: string, path: string): Promise<string>;
    saveThumbnailCache(profileId: string, path: string, size: number, dataUrl: string): Promise<boolean>;
    selectLocalFile(): Promise<{ canceled: boolean; filePath?: string; fileName?: string; size?: number }>;
    selectLocalDirectory(): Promise<{ canceled: boolean; directoryPath?: string }>;
    onTransferProgress(callback: (progress: SambaTransferProgress) => void): () => void;
  };

  /** 对象存储配置管理能力 */
  objectStorage?: {
    getProfiles(): Promise<any[]>;
    migrateProfiles(profiles: any[]): Promise<boolean>;
    testProfile(profile:any,bucket?:string):Promise<{text:string}>;
    operate(id:string,operation:Record<string,unknown>):Promise<{text:string;url?:string;bytes?:Uint8Array;contentType?:string;taskId?:string}>;
    saveProfile(profile: any): Promise<any>;
    deleteProfile(id: string): Promise<boolean>;
    onProfilesUpdated?(callback: () => void): () => void;
  };

  /** 局域网跨设备文件传输助手 (PC与手机互传) */
  lan?: {
    startServer(options?: { port?: number; ip?: string; saveDirectory?: string }): Promise<LanTransferServerStatus>;
    stopServer(): Promise<boolean>;
    getStatus(): Promise<LanTransferServerStatus>;
    switchIp(ip: string): Promise<LanTransferServerStatus>;
    setAuthEnabled(enabled: boolean): Promise<LanTransferServerStatus>;
    refreshPin(): Promise<LanTransferServerStatus>;
    setAutoPinInQr(enabled: boolean): Promise<LanTransferServerStatus>;
    addShareFiles(filePaths: string[]): Promise<LanTransferSharedFile[]>;
    removeShareFile(id: string): Promise<boolean>;
    getShareFiles(): Promise<LanTransferSharedFile[]>;
    getReceivedFiles(): Promise<LanTransferReceivedFile[]>;
    deleteReceivedFile(id: string): Promise<boolean>;
    openFile(localPath: string): Promise<boolean>;
    showItemInFolder(localPath: string): Promise<boolean>;
    selectFilesToSend(): Promise<{ canceled: boolean; filePaths: string[] }>;
    selectSaveDirectory(): Promise<{ canceled: boolean; directoryPath?: string }>;
    openSaveDirectory(): Promise<void>;
    sendTextMessage(text: string): Promise<LanTransferMessage>;
    getMessages(): Promise<LanTransferMessage[]>;
    clearMessages(): Promise<boolean>;
    onEvent(callback: (event: LanTransferEvent) => void): () => void;
  };

  /** 屏幕截图与录像能力 */
  screen?: {
    capture(options?: ScreenCaptureOptions): Promise<ScreenCaptureResult>;
    onCaptured(callback: (result: ScreenCaptureResult) => void): () => void;
    startRecording(options: ScreenRecordingOptions): Promise<ScreenRecordingStatus>;
    stopRecording(): Promise<ScreenRecordingResult>;
    cancelRecording(): Promise<boolean>;
    getRecordingStatus(): Promise<ScreenRecordingStatus>;
    getRecordingSupport(): Promise<ScreenRecordingSupport>;
    openRecording(localPath: string): Promise<boolean>;
    showRecordingInFolder?(localPath: string): Promise<boolean>;
    onRecordingEvent(callback: (event: ScreenRecordingEvent) => void): () => void;
  };

  /** 桌面贴图置顶能力 */
  pin?: {
    createPin(options: PinOptions): Promise<string>;
    closePin(pinId: string): Promise<boolean>;
    closeAllPins(): Promise<boolean>;
    getPinnedList(): Promise<PinItem[]>;
    pinFromClipboard(): Promise<string | null>;
    setPinOpacity(pinId: string, opacity: number): Promise<boolean>;
    setPinScale(pinId: string, scale: number): Promise<boolean>;
    setPinClickThrough(pinId: string, clickThrough: boolean): Promise<boolean>;
    cancelAllClickThrough?(): Promise<boolean>;
    getPinData?(pinId: string): Promise<PinItem | null>;
    movePin?(pinId: string, deltaX: number, deltaY: number): Promise<boolean>;
    resizePin?(pinId: string, width: number, height: number): Promise<boolean>;
    copyImage?(dataUrl: string): Promise<boolean>;
    saveAs?(dataUrl: string, defaultName?: string): Promise<{ canceled: boolean; filePath?: string }>;
    onPinsChanged(callback: (pins: PinItem[]) => void): () => void;
  };

  /** 桌面文件暂存岛能力 */
  shelf?: {
    getItems(): Promise<ShelfItem[]>;
    addItem(item: Partial<ShelfItem>): Promise<ShelfItem>;
    removeItems(ids: string[]): Promise<boolean>;
    clearShelf(): Promise<boolean>;
    startDrag(filePaths: string[]): Promise<void>;
    packToZip(filePaths: string[], zipName?: string): Promise<{ success: boolean; zipPath?: string; error?: string }>;
    copyPaths(filePaths: string[]): Promise<boolean>;
    toggleShelfWindow(visible?: boolean): Promise<boolean>;
    openFile?(filePath: string): Promise<boolean>;
    showItemInFolder?(filePath: string): Promise<boolean>;
    selectFiles?(): Promise<{ canceled?: boolean; count?: number }>;
    getConfig?(): Promise<ShelfConfig>;
    setConfig?(config: Partial<ShelfConfig>): Promise<ShelfConfig>;
    onShelfChanged(callback: (items: ShelfItem[]) => void): () => void;
    onConfigChanged?(callback: (config: ShelfConfig) => void): () => void;
    setCollapsed?(collapsed: boolean): Promise<boolean>;
    isCollapsed?(): Promise<boolean>;
    setTabY?(y: number): Promise<boolean>;
    onCollapseChanged?(callback: (collapsed: boolean) => void): () => void;
    pasteFromClipboard?(): Promise<{ success: boolean; count: number; message?: string }>;
  };

  /** 远程协助能力 */
  remoteAssist?: RemoteAssistApi;

  /** C 盘清理与磁盘空间管理能力（仅官方 disk-cleaner 插件可用） */
  diskCleaner?: DiskCleanerApi;

  /** 豆角 AI 知识库收录与管理能力 */
  kb?: KbPluginApi;

  /** 豆角智能助手能力（仅官方 ai-assistant 插件可用） */
  assistant?: import('./assistant').AssistantPluginApi;

  /** UI 交互与通知 */
  ui: {
    notify(options: { message: string; type?: 'info' | 'success' | 'warning' | 'error' }): void;
  };

  /** 注册插件生命周期钩子 */
  lifecycle: {
    register(hooks: PluginLifecycle): void;
    /** Called when an existing plugin view is shown again, without a page reload. */
    onShown?(callback: () => void): () => void;
    /** Called when the host delivers a cross-plugin intent (e.g., opening a file). */
    onIntent?(callback: (intent: PluginIntent) => void): () => void;
    /** Time Album keeps background analysis running until its last active task stops. */
    setAlbumAnalysisActive?(active: boolean): Promise<void>;
  };
}

export type ScreenRecordingMode = 'fullscreen' | 'display' | 'region';
export type ScreenRecordingFormat = 'mp4' | 'gif';

export interface ScreenRecordingOptions {
  mode?: ScreenRecordingMode;
  bounds?: { x: number; y: number; width: number; height: number };
  fps?: number;
  format?: ScreenRecordingFormat;
  showCursor?: boolean;
  maxDuration?: number;
  maxDurationSeconds?: number;
  gifWidth?: number;
  recordSystemAudio?: boolean;
  recordMicrophone?: boolean;
  showToolbar?: boolean;
}

export interface ScreenRecordingStatus {
  active: boolean;
  phase: 'idle' | 'selecting' | 'starting' | 'recording' | 'stopping' | 'converting' | 'completed' | 'failed' | 'canceled';
  recordingId?: string;
  format?: ScreenRecordingFormat;
  startedAt?: number;
  startTime?: number;
  elapsedMs?: number;
  duration?: number;
  outputPath?: string;
  progress?: number;
  error?: string;
  bounds?: { x: number; y: number; width: number; height: number };
}

export interface ScreenRecordingResult {
  success: boolean;
  recordingId?: string;
  canceled?: boolean;
  outputPath?: string;
  format?: ScreenRecordingFormat;
  durationMs?: number;
  duration?: number;
  fileSize?: number;
  error?: string;
}

export interface ScreenRecordingSupport {
  supported: boolean;
  platform?: string;
  ffmpegInstalled?: boolean;
  ffmpegVersion?: string;
  reason?: string;
  installed?: boolean;
  version?: string;
  hasAudioInput?: boolean;
}

export type ScreenRecordingEvent = ScreenRecordingStatus;

export interface PinItem {
  id: string;
  dataUrl: string;
  bounds?: { x: number; y: number; width: number; height: number };
  opacity?: number;
  scale?: number;
  clickThrough?: boolean;
  createdAt: number;
  title?: string;
}

export interface PinOptions {
  dataUrl: string;
  bounds?: { x: number; y: number; width: number; height: number };
  opacity?: number;
  scale?: number;
  title?: string;
}

export interface ShelfConfig {
  shortcut: string;
  copyFiles: boolean;
  autoDock?: boolean;
  dockSide?: 'left' | 'right';
}

export interface ShelfItem {
  id: string;
  name: string;
  path: string;
  originalPath?: string;
  isCopy?: boolean;
  size: number;
  type: 'file' | 'image' | 'text' | 'url' | 'directory';
  thumbnail?: string;
  content?: string;
  createdAt: number;
}

// 远程协助相关接口契约
export type RemoteAssistRole = 'controller' | 'controlled';
export type RemoteAssistPermission = 'view' | 'control';

export type RemoteAssistInputEvent =
  | { type: 'pointer-move'; sessionId: string; seq: number; x: number; y: number }
  | { type: 'pointer-button'; sessionId: string; seq: number; x?: number; y?: number; button: 'left' | 'middle' | 'right'; pressed: boolean; keyboardHint?: true }
  | { type: 'text'; sessionId: string; seq: number; text: string }
  | { type: 'wheel'; sessionId: string; seq: number; x?: number; y?: number; deltaX: number; deltaY: number }
  | { type: 'key'; sessionId: string; seq: number; code: string; pressed: boolean; modifiers: string[] };

export interface RemoteAssistDeviceInfo {
  deviceCode: string;       // e.g. "839 201 442"
  rawDeviceId: string;
  displayName: string;
  signalingStatus: 'connected' | 'connecting' | 'disconnected';
  signalingUrl?: string;
  safetyCode?: string;       // e.g. "582 109" (persistent, refreshable)
  preferredFps?: number;     // e.g. 60, 30, 15
  pendingRequest?: {
    requestId: string;
    fromDeviceCode: string;
    fromDisplayName: string;
    permission: RemoteAssistPermission;
    safetyCode: string;
    providedSafetyCode?: string;
    safetyCodeMatched?: boolean;
  } | null;
}

export type RemoteAssistSessionPhase =
  | 'idle'
  | 'requesting'
  | 'awaiting-consent'
  | 'connecting'
  | 'connected'
  | 'disconnecting';

export interface RemoteAssistSessionStatus {
  sessionId: string;
  role: RemoteAssistRole;
  phase: RemoteAssistSessionPhase;
  permission: RemoteAssistPermission;
  peerDeviceCode: string;
  peerDisplayName?: string;
  safetyCode?: string;
  connectionMode?: 'p2p-lan' | 'p2p-wan' | 'relay';
  connectionModeText?: string;
  rttMs?: number;
  startedAt?: number;
  error?: string;
}

export type RemoteAssistEvent =
  | { type: 'signaling-status'; status: 'connected' | 'connecting' | 'disconnected' }
  | { type: 'incoming-request'; requestId: string; fromDeviceCode: string; fromDisplayName: string; permission: RemoteAssistPermission; safetyCode?: string; providedSafetyCode?: string; safetyCodeMatched?: boolean }
  | { type: 'session-state'; status: RemoteAssistSessionStatus }
  | { type: 'local-override'; at: number }
  | { type: 'session-ended'; sessionId: string; reason: string }
  | { type: 'transfer-state'; state: { transferId: string; mode: 'send' | 'clipboard-file' | 'clipboard-image'; direction: 'outgoing' | 'incoming'; totalBytes: number; transferredBytes: number; status: string; message?: string } }
  | { type: 'transfer-chat'; text: string }
  | { type: 'clipboard-applied'; kind: 'text' | 'image' | 'files' };

export interface RemoteAssistApi {
  /** Opens the trusted host account and devices window. */
  openAccountWindow?(): Promise<void>;
  getDeviceInfo(): Promise<RemoteAssistDeviceInfo>;
  setSignalingUrl?(url: string, clearSavedToken?: boolean): Promise<boolean>;
  refreshSafetyCode?(): Promise<string>;
  setPreferredFps?(fps: number): Promise<boolean>;
  requestSession(targetDeviceCode: string, permission: RemoteAssistPermission, safetyCode?: string): Promise<RemoteAssistSessionStatus>;
  disconnect(sessionId: string): Promise<boolean>;
  transfer?: {
    getSettings(): Promise<{ receiveDir: string; policy: { receiveFiles: boolean; clipboard: { text: boolean; image: boolean; file: boolean } } }>;
    setReceiveDir(dir?: string): Promise<boolean>;
    setPolicy(policy: { receiveFiles: boolean; clipboard: { text: boolean; image: boolean; file: boolean } }): Promise<boolean>;
    sendPaths(paths: string[]): Promise<string>;
    chooseAndSend(): Promise<string | null>;
    cancel(transferId: string): Promise<boolean>;
    openReceiveFolder(): Promise<boolean>;
    sendChat(text: string): Promise<boolean>;
  };
  onEvent(callback: (event: RemoteAssistEvent) => void): () => void;
}

export type DiskCleanRisk = 'safe' | 'caution' | 'migrate' | 'protected';

export type DiskCleanCategory = 'system' | 'browser' | 'im' | 'dev' | 'app';

export type DiskCleanAction = 'trash' | 'permanent' | 'migrate' | 'open' | 'guide';

export type DiskCleanElevatedActionId =
  | 'windows-temp'
  | 'memory-dumps'
  | 'windows-update-download'
  | 'delivery-optimization'
  | 'component-cleanup'
  | 'hibernate-off';

export type DiskCleanSystemSettingTarget =
  | 'ms-settings:storagesense'
  | 'ms-settings:appsfeatures';

export interface DiskDriveInfo {
  letter: string;             // e.g. 'C:'
  label: string;
  fileSystem: string;         // e.g. 'NTFS', 'ReFS', 'FAT32'
  driveType: 'fixed' | 'removable' | 'network' | 'unknown';
  totalBytes: number;
  freeBytes: number;
  usedBytes: number;
  isSystemDrive: boolean;
  eligibleForMigration: boolean;
}

export interface DiskOverviewDistribution {
  systemBytes: number;
  appsBytes: number;
  cacheBytes: number;
  userBytes: number;
  otherBytes: number;
}

export interface DiskDriveOverview {
  drives: DiskDriveInfo[];
  systemDrive: DiskDriveInfo | null;
  recycleBinByDrive: Array<{ drive: string; sizeBytes: number; itemCount: number }>;
  distribution?: DiskOverviewDistribution;
}

export interface DiskCleanRuleHit {
  id: string;
  name: string;
  category: DiskCleanCategory;
  risk: DiskCleanRisk;
  cleanKind: 'contents' | 'command' | 'elevated' | 'guide' | 'recycle-bin';
  elevatedActionId?: DiskCleanElevatedActionId;
  sizeBytes: number;
  fileCount: number;
  matchedPaths: string[];
  lockedByRunning: string[];
  reason: string;
  guideSteps?: string[];
  openSettingTarget?: DiskCleanSystemSettingTarget;
  defaultChecked: boolean;
  available: boolean;
  unavailableReason?: string;
}

export interface DiskLargeFileItem {
  index: number;
  name: string;
  displayPath: string;
  sizeBytes: number;
  mtimeMs: number;
  extension: string;
  risk: DiskCleanRisk;
  reason: string;
  actions: DiskCleanAction[];
  matchedRuleId?: string;
  openSettingTarget?: DiskCleanSystemSettingTarget;
}

export interface DiskDirNode {
  name: string;
  displayPath: string;
  sizeBytes: number;
  fileCount: number;
  children: DiskDirNode[];
}

export interface DiskScanSummary {
  safeCleanBytes: number;
  cautionBytes: number;
  migrateBytes: number;
  inaccessibleDirs: number;
  scannedFiles: number;
  phase1DurationMs: number;
  phase2DurationMs?: number;
}

export interface DiskScanResult {
  scanId: string;
  startedAt: number;
  completedAt?: number;
  expiresAt: number;
  phase: 'rules' | 'full' | 'done' | 'cancelled';
  rules: DiskCleanRuleHit[];
  largeFiles: DiskLargeFileItem[];
  dirTree: DiskDirNode[];
  summary: DiskScanSummary;
  distribution: DiskOverviewDistribution;
}

export interface DiskScanProgressEvent {
  scanId: string;
  phase: 'rules' | 'full' | 'done' | 'cancelled' | 'error';
  currentPath: string;
  scannedFiles: number;
  scannedBytes: number;
  inaccessibleDirs: number;
  rulesResult?: DiskCleanRuleHit[];
  result?: DiskScanResult;
  error?: string;
}

export interface DiskCleanSkippedItem {
  displayPath: string;
  reason: string;
}

export interface DiskCleanExecutionResult {
  canceled?: boolean;
  requestedCount: number;
  deletedFiles: number;
  estimatedFreedBytes: number;
  actualFreedBytes: number;
  usedRecycleBin: boolean;
  discrepancyNote?: string;
  skipped: DiskCleanSkippedItem[];
  errors: string[];
  deletedLargeFileIndices?: number[];
  updatedRules?: Array<{ id: string; sizeBytes: number; fileCount: number }>;
}

export type DiskMigrationKind = 'junction' | 'known-folder-guide' | 'app-guide';

export interface DiskMigrationCandidate {
  id: string;
  name: string;
  kind: DiskMigrationKind;
  sourceDisplayPath: string;
  sizeBytes: number;
  fileCount: number;
  alreadyLinked: boolean;
  lockedByRunning: string[];
  reason: string;
  officialConfigHint?: string;
  guideSteps?: string[];
  guideCommand?: string;
}

export type DiskMigrationStatus =
  | 'planned'
  | 'copying'
  | 'copied'
  | 'renamed'
  | 'linked'
  | 'pending-cleanup'
  | 'done'
  | 'rolled-back'
  | 'failed';

export interface DiskMigrationRecord {
  id: string;
  candidateId: string;
  name: string;
  sourcePath: string;
  targetPath: string;
  backupPath?: string;
  status: DiskMigrationStatus;
  sizeBytes: number;
  fileCount: number;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
  remindCleanupAt?: number;
  error?: string;
}

export interface DiskTaskProgressEvent {
  taskType: 'clean' | 'elevated' | 'migrate' | 'rollback' | 'cleanup-backup';
  taskId: string;
  stage: string;
  message: string;
  percent?: number;
  done?: boolean;
  error?: string;
}

export interface DiskCleanHistoryEntry {
  id: string;
  timestamp: number;
  kind: 'clean' | 'elevated' | 'migrate' | 'rollback' | 'cleanup-backup' | 'startup-recovery';
  summary: string;
  ruleOrActionIds: string[];
  itemCount: number;
  estimatedFreedBytes: number;
  actualFreedBytes: number;
  skippedCount: number;
  skippedSample?: DiskCleanSkippedItem[];
}

export interface DiskCleanHistoryResponse {
  history: DiskCleanHistoryEntry[];
  migrations: DiskMigrationRecord[];
  recoveryNotices: string[];
}

export interface DiskCleanerApi {
  getDriveOverview(): Promise<DiskDriveOverview>;
  startScan(options?: { minFileBytes?: number }): Promise<{ scanId: string }>;
  cancelScan(): Promise<boolean>;
  cleanItems(request: {
    ruleIds?: string[];
    scanId?: string;
    indices?: number[];
    mode?: 'trash' | 'permanent';
    // 仅可传 getDriveOverview() 枚举出的真实盘符；宿主侧还会与真实磁盘列表求交集过滤
    recycleBinDrives?: string[];
  }): Promise<DiskCleanExecutionResult>;
  cleanElevated(request: { actionIds: DiskCleanElevatedActionId[] }): Promise<DiskCleanExecutionResult>;
  listMigrationCandidates(): Promise<{ candidates: DiskMigrationCandidate[]; eligibleDrives: DiskDriveInfo[] }>;
  runMigration(request: { candidateId: string; targetDrive: string }): Promise<{ canceled?: boolean; record?: DiskMigrationRecord; error?: string }>;
  rollbackMigration(request: { migrationId: string }): Promise<{ canceled?: boolean; record?: DiskMigrationRecord; error?: string }>;
  cleanupMigrationBackup(request: { migrationId: string }): Promise<{ canceled?: boolean; record?: DiskMigrationRecord; actualFreedBytes?: number; error?: string }>;
  openInExplorer(request: { scanId?: string; index?: number; ruleId?: string; migrationId?: string; candidateId?: string }): Promise<boolean>;
  openSystemSetting(request: { target: DiskCleanSystemSettingTarget }): Promise<boolean>;
  getHistory(): Promise<DiskCleanHistoryResponse>;
  getRecoveryNotices(): Promise<string[]>;
  onScanProgress(callback: (event: DiskScanProgressEvent) => void): () => void;
  onTaskProgress(callback: (event: DiskTaskProgressEvent) => void): () => void;
}

export type KbBuiltinEntryType = 'problem' | 'knowledge' | 'reference' | 'journal' | 'idea';
export type KbEntryType = string;

export interface KbEntryTypeFieldDef {
  key: string;
  label: string;
  kind: 'text' | 'list';
}

export interface KbEntryTypeConfig {
  id: string;
  label: string;
  description?: string;
  builtin?: boolean;
  fields: KbEntryTypeFieldDef[];
}

export interface KbSuggestedEntryType {
  id: string;
  label: string;
  description?: string;
  fields: KbEntryTypeFieldDef[];
}

export type KbPrivacy = 'normal' | 'private';
export type KbEntryStatus = 'active' | 'superseded';
export type KbAiStatus = 'done' | 'pending' | 'skipped';
export * from './kb-agents';
export type KbSourceType = 'screenshot' | 'clipboard' | 'file' | 'mcp' | 'confluence' | 'jira' | 'agent';
export type KbFileIngestMode = 'link' | 'copy';
export type KbConnectorProvider = 'confluence' | 'jira';

export interface KbRemoteSourceRef {
  connectorId: string;
  provider: KbConnectorProvider;
  externalId: string;
  externalKey?: string;
  version?: string;
  updatedAt?: string;
  url?: string;
  rawSha256?: string;
  deletedAt?: string;
  detachedAt?: string;
}

export interface KbSpaceConfig {
  name: string;
  defaultPrivacy: KbPrivacy;
}

export interface KbSourceMeta {
  type: KbSourceType;
  name?: string;
  path?: string;
  size?: number;
  mtime?: number;
  mode?: KbFileIngestMode;
  sha256: string;
  remote?: KbRemoteSourceRef;
  agent?: import('./kb-agents').KbAgentSource;
}

export interface KbAiMeta {
  model?: string;
  status: KbAiStatus;
  reason?: string;
}

export interface KbConfig {
  rootDir: string;
  spaces: KbSpaceConfig[];
  entryTypes: KbEntryTypeConfig[];
  clipboardShortcut: string;
  screenshotShortcut: string;
  maxAttachmentBytes: number;
  fileIngestMode: KbFileIngestMode;
  aiEnabled: boolean;
  contextMenuEnabled: boolean;
  consentedCloudModels: string[];
}

export interface KbClassifyResult {
  space: string;
  category: string;
  isNewCategory: boolean;
  type: KbEntryType;
  title: string;
  tags: string[];
  summary: string;
  fields: Record<string, string | string[]>;
  suggestedNewType?: KbSuggestedEntryType;
  content?: string;
  ai: KbAiMeta;
}

export type KbJobState =
  | 'captured'
  | 'extracted'
  | 'classified'
  | 'awaiting_confirm'
  | 'confirmed'
  | 'written'
  | 'indexed'
  | 'failed'
  | 'canceled'
  | 'reverted';

export type KbRelationKind = 'duplicate' | 'supplement' | 'update' | 'conflict' | 'unrelated';

export interface KbRelationAssessment {
  targetPath: string;
  targetTitle: string;
  relation: KbRelationKind;
  reason: string;
  similarity?: number;
}

export interface KbRelationUndoSnapshot {
  relativePath: string;
  previousStatus: KbEntryStatus;
  previousSupersededBy: string | null;
  previousRelated: string[];
  previousSupersedes: string[];
  previousUpdatedAt: string;
  previousBody?: string;
  previousContentHash?: string;
  nextContentHash?: string;
}

export interface KbSupersedeResult {
  oldPath: string;
  newPath: string;
  updated: boolean;
}

export type KbSourceSyncState = 'synced' | 'modified' | 'missing';

export interface KbSourceEntryStatus {
  relativePath: string;
  title: string;
  space: string;
  category: string;
  sourcePath: string;
  sourceName: string;
  sourceMode: KbFileIngestMode;
  state: KbSourceSyncState;
  recordedMtime?: number;
  currentMtime?: number;
  recordedSize?: number;
  currentSize?: number;
  privacy: KbPrivacy;
  updatedAt: string;
}

export interface KbSourceSyncOptions {
  reprocessAi?: boolean;
}

export interface KbSourceSyncResult {
  relativePath: string;
  updated: boolean;
  state: KbSourceSyncState;
  aiReprocessed?: boolean;
  error?: string;
}

export interface KbSourceRemapMatch {
  relativePath: string;
  title: string;
  oldSourcePath: string;
  newSourcePath: string;
  size: number;
  sha256: string;
}

export interface KbSourceRemapUnmatched {
  relativePath: string;
  title: string;
  oldSourcePath: string;
  reason: string;
}

export interface KbSourceRemapPreview {
  searchRoot: string;
  scannedFiles: number;
  truncated: boolean;
  matched: KbSourceRemapMatch[];
  unmatched: KbSourceRemapUnmatched[];
}

export interface KbSourceRemapMapping {
  relativePath: string;
  newSourcePath: string;
}

export interface KbSourceRemapApplyItem {
  relativePath: string;
  updated: boolean;
  newSourcePath?: string;
  error?: string;
}

export interface KbSourceRemapApplyResult {
  updatedCount: number;
  failedCount: number;
  items: KbSourceRemapApplyItem[];
}

export interface KbRemapRootSelectionResult {
  canceled: boolean;
  preview?: KbSourceRemapPreview;
}

export interface KbChatScope {
  space?: string;
  categoryPrefix?: string;
}

export interface KbChatCitation {
  index: number;
  path: string;
  title: string;
  space: string;
  category: string;
  heading?: string;
  status: KbEntryStatus;
  capturedAt: string;
  updatedAt: string;
  agentOccurredAt?: string | null;
  isImage?: boolean;
  imageDataUrl?: string;
  snippet?: string;
}

export interface KbChatConflictHint {
  olderPath: string;
  olderTitle: string;
  olderDate: string;
  newerPath: string;
  newerTitle: string;
  newerDate: string;
  reason: string;
}

export interface KbChatTokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface KbChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
  citations?: KbChatCitation[];
  conflictHints?: KbChatConflictHint[];
  usage?: KbChatTokenUsage;
  model?: string;
  rewrittenQuery?: string;
  noMatch?: boolean;
}

export interface KbChatSession {
  id: string;
  title: string;
  scope?: KbChatScope;
  createdAt: string;
  updatedAt: string;
  messages: KbChatMessage[];
}

export interface KbChatSessionSummary {
  id: string;
  title: string;
  scope?: KbChatScope;
  messageCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface KbAskRequest {
  requestId?: string;
  sessionId?: string;
  question: string;
  scope?: KbChatScope;
}

export interface KbSummarizeSearchRequest {
  requestId?: string;
  query: string;
  hitPaths?: string[];
  filters?: KbSearchFilters;
}

export interface KbAskResult {
  requestId: string;
  sessionId?: string;
  message: KbChatMessage;
  session?: KbChatSession;
}

export interface KbCancelAskResult {
  canceled: boolean;
}

export interface KbSummarizeSearchResult {
  requestId: string;
  answer: string;
  citations: KbChatCitation[];
  conflictHints: KbChatConflictHint[];
  usage?: KbChatTokenUsage;
  model?: string;
}

export interface KbPromoteSummaryInput {
  query: string;
  answer: string;
  citations: KbChatCitation[];
  conflictHints?: KbChatConflictHint[];
  usage?: KbChatTokenUsage;
  model?: string;
  scope?: KbChatScope;
}

export type KbRagStreamEvent =
  | {
      kind: 'start';
      requestId: string;
      sessionId?: string;
      mode: 'ask' | 'summarize';
      rewrittenQuery?: string;
    }
  | {
      kind: 'delta';
      requestId: string;
      sessionId?: string;
      delta: string;
    }
  | {
      kind: 'done';
      requestId: string;
      sessionId?: string;
      message: KbChatMessage;
    }
  | {
      kind: 'error';
      requestId: string;
      sessionId?: string;
      error: string;
      aborted?: boolean;
    };

export type KbTimelineEventKind = 'captured' | 'updated' | 'superseded' | 'agent-evidence';

export interface KbTimelineEvent {
  sourceType?: KbSourceType;
  id: string;
  kind: KbTimelineEventKind;
  timestamp: string;
  date: string;
  path: string;
  title: string;
  space: string;
  category: string;
  type: KbEntryType;
  privacy: KbPrivacy;
  status: KbEntryStatus;
  relatedPath?: string;
  relatedTitle?: string;
  summary?: string;
}

export interface KbTimelineDayGroup {
  date: string;
  events: KbTimelineEvent[];
}

export interface KbTimelineRequest {
  sourceType?: KbSourceType;
  space?: string;
  type?: KbEntryType;
  dateFrom?: string;
  dateTo?: string;
  excludePrivate?: boolean;
  limit?: number;
  offset?: number;
}

export interface KbTimelineResponse {
  groups: KbTimelineDayGroup[];
  total: number;
  hasMore: boolean;
}

export interface KbTopicEvolutionNode {
  path: string;
  title: string;
  space: string;
  category: string;
  type: KbEntryType;
  status: KbEntryStatus;
  privacy: KbPrivacy;
  capturedAt: string;
  updatedAt: string;
  isAnchor: boolean;
}

export interface KbTopicEvolutionEdge {
  from: string;
  to: string;
  relation: 'supersedes' | 'related';
}

export interface KbTopicEvolutionResponse {
  anchorPath: string;
  nodes: KbTopicEvolutionNode[];
  edges: KbTopicEvolutionEdge[];
}

export interface KbJobRecord {
  /** A direct entry from the index. It has no import-job undo action. */
  indexedStatus?: KbEntryStatus;
  id: string;
  state: KbJobState;
  sourceType: KbSourceType;
  sourceName?: string;
  sourcePath?: string;
  sourceSize?: number;
  sourceMtime?: number;
  fileIngestMode?: KbFileIngestMode;
  isImage: boolean;
  mimeType?: string;
  contentSha256?: string;
  inboxPayloadFile?: string;
  extractedText?: string;
  duplicateOf?: { path: string; title: string };
  sensitiveReasons?: string[];
  classification?: KbClassifyResult;
  privacy: KbPrivacy;
  writtenPath?: string;
  mergedIntoPath?: string;
  attachmentPath?: string;
  relationSnapshots?: KbRelationUndoSnapshot[];
  writtenAt?: number;
  retryCount: number;
  nextRetryAt?: number;
  error?: string;
  createdAt: number;
  updatedAt: number;
}

export interface KbSearchFilters {
  space?: string;
  categoryPrefix?: string;
  type?: KbEntryType;
  tags?: string[];
  dateFrom?: string;
  dateTo?: string;
  sourceType?: KbSourceType;
  agentKind?: import('./kb-agents').KbAgentKind;
  privacy?: KbPrivacy;
  excludePrivate?: boolean;
}

export interface KbSearchRequest {
  query: string;
  filters?: KbSearchFilters;
  limit?: number;
}

export interface KbSearchSnippet {
  chunkId: number;
  ord: number;
  heading: string;
  text: string;
  score: number;
  vectorScore: number;
  ftsRank: number | null;
}

export interface KbSearchHit {
  docId: number;
  path: string;
  title: string;
  space: string;
  category: string;
  type: KbEntryType;
  tags: string[];
  privacy: KbPrivacy;
  status: KbEntryStatus;
  supersededBy: string | null;
  supersededByTitle?: string;
  sourceType: KbSourceType;
  agentKind?: import('./kb-agents').KbAgentKind;
  agentOccurredAt?: string;
  sourcePath?: string;
  sourceMode?: KbFileIngestMode;
  sourceSyncState?: KbSourceSyncState;
  capturedAt: string;
  updatedAt: string;
  score: number;
  maxVectorScore: number;
  ftsHit: boolean;
  snippets: KbSearchSnippet[];
}

export interface KbSearchResponse {
  mode: 'hybrid' | 'fts-only';
  hits: KbSearchHit[];
  tookMs: number;
}

export type KbIndexState = 'idle' | 'scanning' | 'indexing' | 'paused' | 'error';

export interface KbIndexStatus {
  state: KbIndexState;
  processed: number;
  total: number;
  queued: number;
  modelReady: boolean;
  needsRebuild: boolean;
  docCount: number;
  chunkCount: number;
  vectorCount: number;
  /** Active embedding dims (0 when FTS-only). May be absent from older hosts. */
  dims?: number;
  /** Estimated in-memory vector bytes. May be absent from older hosts. */
  vectorBytes?: number;
  error?: string;
}

export type KbModelState = 'idle' | 'downloading' | 'ready' | 'error';

export interface KbModelStatus {
  state: KbModelState;
  progress: number;
  downloadedBytes: number;
  totalBytes: number;
  modelId?: string;
  currentFile?: string;
  error?: string;
}

export interface KbPendingEntry {
  relativePath: string;
  title: string;
  space: string;
  category: string;
  type: KbEntryType;
  tags: string[];
  privacy: KbPrivacy;
  sourceType: KbSourceType;
  aiStatus: KbAiStatus;
  aiReason?: string;
  capturedAt: string;
  updatedAt: string;
  snippet?: string;
}

export interface KbOllamaEmbeddingStatus {
  configured: boolean;
  online: boolean;
  baseUrl: string;
  model: string;
  gpu?: {
    loaded: boolean;
    sizeBytes: number;
    sizeVramBytes: number;
    accelerator: 'gpu' | 'hybrid' | 'cpu' | 'unknown';
  };
  error?: string;
}

export interface KbStatusResponse {
  config: KbConfig;
  index: KbIndexStatus;
  model: KbModelStatus;
  embeddingMode: 'local' | 'remote';
  embeddingBackend?: 'onnx' | 'ollama' | 'cloud';
  embeddingModelId?: string;
  embeddingModelLabel?: string;
  embeddingDims?: number;
  ollamaEmbedding?: KbOllamaEmbeddingStatus;
  systemTotalMemoryBytes?: number;
  remoteEmbeddingConfigured: boolean;
  aiConfigured: boolean;
  visionConfigured: boolean;
  shortcuts: {
    clipboardOk: boolean;
    screenshotOk: boolean;
  };
  cloudSyncWarning?: string;
}

export type KbProgressEvent =
  | { type: 'index'; status: KbIndexStatus }
  | { type: 'model'; status: KbModelStatus }
  | { type: 'rag'; event: KbRagStreamEvent }
  | { type: 'batch-ingest'; progress: KbBatchIngestProgress };

export interface KbDirectoryScanItem {
  path: string;
  relativePath: string;
  name: string;
  ext: string;
  size: number;
  isImage: boolean;
  alreadyIngested: boolean;
  existingPath?: string;
}

export interface KbDirectoryScanResult {
  dirPath: string;
  dirName: string;
  files: KbDirectoryScanItem[];
  skippedUnsupported: number;
  skippedTooLarge: number;
  duplicateCount: number;
  truncated: boolean;
}

export interface KbDirectorySelectScanResult {
  canceled: boolean;
  scan?: KbDirectoryScanResult;
}

export interface KbDirectoryBatchIngestRequest {
  dirPath: string;
  filePaths: string[];
  preferredSpace?: string;
  fileIngestMode?: KbFileIngestMode;
  skipDuplicates?: boolean;
}

export interface KbBatchIngestProgress {
  batchId: string;
  dirPath: string;
  processed: number;
  total: number;
  succeeded: number;
  skipped: number;
  failed: number;
  currentFile?: string;
  done: boolean;
}

export interface KbDirectoryBatchIngestItemResult {
  path: string;
  status: 'written' | 'skipped' | 'failed';
  writtenPath?: string;
  error?: string;
}

export interface KbDirectoryBatchIngestResult {
  batchId: string;
  dirPath: string;
  total: number;
  succeeded: number;
  skipped: number;
  failed: number;
  items: KbDirectoryBatchIngestItemResult[];
}

export interface KbReprocessResult {
  updated: boolean;
  relativePath: string;
  previousPath: string;
  classification: KbClassifyResult;
}

export interface KbCategoryTreeNode {
  name: string;
  path: string;
  directCount: number;
  totalCount: number;
  children: KbCategoryTreeNode[];
}

export interface KbSpaceTreeNode {
  name: string;
  defaultPrivacy: KbPrivacy;
  isInbox?: boolean;
  directCount: number;
  totalCount: number;
  categories: KbCategoryTreeNode[];
}

export interface KbTagStat {
  tag: string;
  count: number;
}

export interface KbTypeStat {
  id: string;
  label: string;
  builtin: boolean;
  count: number;
}

export interface KbTaxonomyResponse {
  totalDocs: number;
  spaces: KbSpaceTreeNode[];
  tags: KbTagStat[];
  types: KbTypeStat[];
}

export interface KbRenameCategoryRequest {
  space: string;
  fromCategory: string;
  toCategory: string;
}

export interface KbCategoryOrganizeResult {
  movedCount: number;
  updatedRefCount: number;
  items: Array<{ oldPath: string; newPath: string }>;
  failedItems?: Array<{ oldPath: string; error: string }>;
}

export interface KbRenameTagRequest {
  fromTag: string;
  toTag: string;
}

export interface KbTagOrganizeResult {
  updatedCount: number;
  updatedPaths: string[];
}

export type KbConfigPatch = Partial<
  Pick<
    KbConfig,
    | 'spaces'
    | 'entryTypes'
    | 'clipboardShortcut'
    | 'screenshotShortcut'
    | 'maxAttachmentBytes'
    | 'fileIngestMode'
    | 'aiEnabled'
    | 'contextMenuEnabled'
  >
>;

export interface KbDirectorySelectionResult {
  canceled: boolean;
  rootDir?: string;
  status?: KbStatusResponse;
  brokenSourceCount?: number;
  cloudSyncWarning?: string;
}

export interface KbModelImportOptions {
  mode?: 'zip' | 'directory';
  path?: string;
}

export interface KbModelImportResult {
  canceled: boolean;
  status?: KbModelStatus;
}

export interface KbIngestResult {
  jobId: string;
  state: string;
  writtenPath?: string;
}

export interface KbConnectorScope {
  spaceKeys?: string[];
  pageIds?: string[];
  projectKeys?: string[];
  labels?: string[];
  extraCql?: string;
  extraJql?: string;
}

export interface KbConnectorTarget {
  space: string;
  category?: string;
  entryType: KbEntryType;
  privacy: KbPrivacy;
  mirrorPageTree?: boolean;
}

export interface KbConnectorSyncSettings {
  enabled: boolean;
  intervalMinutes: number;
  includeComments: boolean;
  reprocessAiOnSync: boolean;
  directConnection: boolean;
  allowSelfSignedCert: boolean;
  maxItems: number;
  requestIntervalMs: number;
}

export interface KbConnectorInput {
  id?: string;
  provider: KbConnectorProvider;
  label: string;
  baseUrl: string;
  auth: { mode: 'pat' | 'basic'; username?: string; secret?: string };
  scope: KbConnectorScope;
  target: KbConnectorTarget;
  sync: KbConnectorSyncSettings;
}

export interface KbConnectorView {
  id: string;
  provider: KbConnectorProvider;
  label: string;
  baseUrl: string;
  auth: { mode: 'pat' | 'basic'; username?: string; hasSecret: boolean; maskedSecret?: string };
  scope: KbConnectorScope;
  target: KbConnectorTarget;
  sync: KbConnectorSyncSettings;
  createdAt: string;
  updatedAt: string;
}

export type KbConnectorStatus = 'ok' | 'syncing' | 'auth-failed' | 'unreachable' | 'paused' | 'error';

export interface KbConnectorSyncResultSummary {
  startedAt: string;
  finishedAt: string;
  created: number;
  updated: number;
  unchanged: number;
  missing: number;
  failed: number;
  errors: Array<{ externalId?: string; message: string }>;
}

export interface KbConnectorSyncState {
  connectorId: string;
  cursor?: string;
  lastFullReconcileAt?: string;
  status: KbConnectorStatus;
  lastResult?: KbConnectorSyncResultSummary;
}

export interface KbConnectorProgressEvent {
  connectorId: string;
  phase: 'listing' | 'fetching' | 'writing' | 'reconciling' | 'done' | 'error';
  processed: number;
  total: number;
  created: number;
  updated: number;
  unchanged: number;
  missing: number;
  failed: number;
  message?: string;
}

export interface KbConnectorTestResult {
  ok: boolean;
  serverVersion?: string;
  user?: string;
  error?: string;
}

export interface KbConnectorRemoteItem {
  key: string;
  name: string;
}

export interface KbConnectorPreviewItem {
  externalId: string;
  title: string;
  updatedAt?: string;
  version?: string;
  existingPath?: string;
}

export interface KbConnectorPreviewResult {
  items: KbConnectorPreviewItem[];
  truncated: boolean;
}

export type KbConnectorPlanAction = 'create' | 'update' | 'unchanged' | 'missing';

export interface KbConnectorPlanItem {
  externalId: string;
  title: string;
  action: KbConnectorPlanAction;
  version?: string;
  updatedAt?: string;
  existingPath?: string;
}

export interface KbConnectorPlanResult {
  items: KbConnectorPlanItem[];
  truncated: boolean;
  generatedAt: string;
}

export interface KbPluginApi {
  agents?: import('./kb-agents').KbAgentApi;
  ingestText(request: {
    text: string;
    sourceName?: string;
    privacy?: KbPrivacy;
  }): Promise<KbIngestResult>;
  ingestImage(request: {
    dataUrl: string;
    sourceName?: string;
    privacy?: KbPrivacy;
  }): Promise<KbIngestResult>;
  ingestFile(request: {
    filePath: string;
    privacy?: KbPrivacy;
  }): Promise<KbIngestResult>;
  search(request: KbSearchRequest): Promise<KbSearchResponse>;
  getStatus(): Promise<KbStatusResponse>;
  updateConfig(patch: KbConfigPatch): Promise<KbStatusResponse>;
  selectDirectory(): Promise<KbDirectorySelectionResult>;
  openExistingDirectory(): Promise<KbDirectorySelectionResult>;
  listJobs(limit?: number, sourceType?: 'agent' | 'confluence' | 'jira'): Promise<KbJobRecord[]>;
  listPendingEntries(): Promise<KbPendingEntry[]>;
  reprocessEntry(relativePath: string): Promise<KbReprocessResult>;
  undoJob(jobId: string): Promise<KbJobRecord>;
  openEntry(relativePath: string, heading?: string): Promise<void>;
  captureClipboard(): Promise<KbIngestResult[]>;
  captureScreenshot(): Promise<KbIngestResult | null>;
  rebuildIndex(): Promise<void>;
  pauseIndex(): Promise<void>;
  resumeIndex(): Promise<void>;
  downloadModel(): Promise<KbModelStatus>;
  cancelModelDownload(): Promise<void>;
  importModel(options?: KbModelImportOptions): Promise<KbModelImportResult>;
  ask(request: KbAskRequest): Promise<KbAskResult>;
  cancelAsk(requestId: string): Promise<KbCancelAskResult>;
  summarizeSearch(request: KbSummarizeSearchRequest): Promise<KbSummarizeSearchResult>;
  listChats(): Promise<KbChatSessionSummary[]>;
  getChat(sessionId: string): Promise<KbChatSession | null>;
  renameChat(sessionId: string, title: string): Promise<KbChatSession>;
  deleteChat(sessionId: string): Promise<boolean>;
  promoteSummaryToChat(input: KbPromoteSummaryInput): Promise<KbChatSession>;
  markSuperseded(oldPath: string, newPath: string): Promise<KbSupersedeResult>;
  getTimeline(request?: KbTimelineRequest): Promise<KbTimelineResponse>;
  getTopicEvolution(relativePath: string): Promise<KbTopicEvolutionResponse>;
  listSourceStatuses(force?: boolean): Promise<KbSourceEntryStatus[]>;
  syncSourceEntry(relativePath: string, options?: KbSourceSyncOptions): Promise<KbSourceSyncResult>;
  syncSourceEntriesBatch(relativePaths: string[], options?: KbSourceSyncOptions): Promise<KbSourceSyncResult[]>;
  openSourceFile(relativePath: string): Promise<void>;
  revealSourceFile(relativePath: string): Promise<void>;
  previewSourceRemap(): Promise<KbRemapRootSelectionResult>;
  applySourceRemap(mappings: KbSourceRemapMapping[]): Promise<KbSourceRemapApplyResult>;
  selectDirectoryForIngest(): Promise<KbDirectorySelectScanResult>;
  scanDirectoryForIngest(dirPath: string): Promise<KbDirectoryScanResult>;
  ingestDirectoryBatch(request: KbDirectoryBatchIngestRequest): Promise<KbDirectoryBatchIngestResult>;
  getTaxonomy(): Promise<KbTaxonomyResponse>;
  renameCategory(request: KbRenameCategoryRequest): Promise<KbCategoryOrganizeResult>;
  renameTag(request: KbRenameTagRequest): Promise<KbTagOrganizeResult>;
  connectors: {
    list(): Promise<KbConnectorView[]>;
    save(input: KbConnectorInput): Promise<KbConnectorView>;
    remove(id: string): Promise<boolean>;
    test(input: KbConnectorInput): Promise<KbConnectorTestResult>;
    remoteSpaces(ref: { connectorId: string } | { draft: KbConnectorInput }): Promise<KbConnectorRemoteItem[]>;
    remoteProjects(ref: { connectorId: string } | { draft: KbConnectorInput }): Promise<KbConnectorRemoteItem[]>;
    importPreview(connectorId: string): Promise<KbConnectorPreviewResult>;
    importSelected(connectorId: string, externalIds: string[]): Promise<KbConnectorSyncResultSummary>;
    importUrl(connectorId: string, urlOrKey: string): Promise<{ jobId: string }>;
    planSync(connectorId: string): Promise<KbConnectorPlanResult>;
    executePlan(
      connectorId: string,
      externalIds: string[],
      missingIds: string[]
    ): Promise<KbConnectorSyncResultSummary>;
    syncNow(id: string): Promise<{ started: boolean }>;
    syncEntry(relativePath: string): Promise<KbSourceSyncResult>;
    cancel(id: string): Promise<boolean>;
    status(id?: string): Promise<KbConnectorSyncState[]>;
    fullReconcile(id: string): Promise<{ started: boolean }>;
    onProgress(callback: (event: KbConnectorProgressEvent) => void): () => void;
  };
  onProgress(callback: (event: KbProgressEvent) => void): () => void;
}

declare global {
  interface Window {
    doujiaoSDK?: DoujiaoSDK;
  }
}
