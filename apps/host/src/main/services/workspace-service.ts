import { workspaceChild, workspaceChildForRead } from './workspace-path.ts'
import { listWindowsNetworkAlbum } from './windows-album.ts'
import { readJpegPreview } from './album-preview.ts'
import { systemClipboard } from './system-clipboard.ts'
import { app, dialog, nativeImage, shell } from 'electron'
import path from 'path'
import fs from 'fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import type {
  WorkspaceFileItem,
  WorkspaceSnapshotItem,
  WorkspaceGitStatus,
  WorkspaceGitCommitItem
} from '@doujiao/plugin-sdk'

const executeFile = promisify(execFile)

export class WorkspaceService {
  private static instance: WorkspaceService
  private readonly pending = new Map<string, Promise<void>>()
  private albumScan?: AbortController
  private scannedAlbumRoot?: string
  private readonly albumReads = new Map<string, Promise<string>>()
  private configFile: string
  private config: Record<string, string> = {}
  private readonly scopeResolvers = new Map<string, () => string>()

  private constructor() {
    this.configFile = path.join(app.getPath('userData'), 'workspace-config.json')
    this.loadConfig()
  }

  private inOrder<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const task = (this.pending.get(key) || Promise.resolve()).then(operation)
    const tail = task.then(() => {}, () => {})
    this.pending.set(key,tail)
    void tail.then(() => { if (this.pending.get(key) === tail) this.pending.delete(key) })
    return task
  }

  public static getInstance(): WorkspaceService {
    if (!WorkspaceService.instance) {
      WorkspaceService.instance = new WorkspaceService()
    }
    return WorkspaceService.instance
  }

  private loadConfig(): void {
    try {
      if (fs.existsSync(this.configFile)) {
        this.config = JSON.parse(fs.readFileSync(this.configFile, 'utf-8'))
      }
    } catch {
      this.config = {}
    }
  }

  private saveConfig(): void {
    try {
      fs.writeFileSync(this.configFile, JSON.stringify(this.config, null, 2), 'utf-8')
    } catch (err) {
      console.error('[WorkspaceService] 保存配置失败:', err)
    }
  }

  public setScopeResolver(scope: string, resolver: (() => string) | null): void {
    if (resolver) {
      this.scopeResolvers.set(scope, resolver)
    } else {
      this.scopeResolvers.delete(scope)
    }
  }

  public getDefaultDirectory(scope: string): string {
    if (scope === 'knowledge-base') {
      const target = path.join(app.getPath('documents'), '豆角知识库')
      if (!fs.existsSync(target)) {
        fs.mkdirSync(target, { recursive: true })
      }
      return target
    }
    const base = path.join(app.getPath('documents'), 'Doujiao')
    const folder =
      scope === 'markdown-editor'
        ? 'Markdown'
        : scope === 'notepad'
          ? 'Notes'
          : scope === 'image-editor'
            ? 'Images'
            : scope === 'screen-recorder'
              ? 'Recordings'
              : scope === 'time-album'
                ? 'Photos'
                : scope || 'Workspace'
    const target = path.join(base, folder)
    if (!fs.existsSync(target)) {
      fs.mkdirSync(target, { recursive: true })
    }
    return target
  }

  public getDirectory(scope: string): string {
    const resolver = this.scopeResolvers.get(scope)
    if (resolver) {
      return resolver()
    }
    if (scope === 'knowledge-base') {
      return this.getDefaultDirectory(scope)
    }
    const custom = this.config[scope] ?? (scope==='markdown-editor' ? this.config.markdown : undefined)
    // A disconnected album must stay selected. Even a single existsSync on SMB can
    // block all host windows for the duration of the network redirector's timeout.
    if (custom && (scope === 'time-album' || fs.existsSync(custom))) {
      return custom
    }
    return this.getDefaultDirectory(scope)
  }

  public setDirectory(scope: string, dirPath: string): string {
    if (scope === 'knowledge-base') {
      throw new Error('知识库目录由知识库设置管理，不可在此修改')
    }
    if (!fs.existsSync(dirPath)) {
      fs.mkdirSync(dirPath, { recursive: true })
    }
    return this.setSelectedDirectory(scope, dirPath)
  }

  // The directory chooser has already verified that the selected path exists.
  public setSelectedDirectory(scope: string, dirPath: string): string {
    if (scope === 'knowledge-base') {
      throw new Error('知识库目录由知识库设置管理，不可在此修改')
    }
    if (scope === 'time-album' && this.config[scope] !== dirPath) {
      this.albumScan?.abort()
      this.scannedAlbumRoot = undefined
    }
    this.config[scope] = dirPath
    this.saveConfig()
    return dirPath
  }

  public resetDirectory(scope: string): string {
    if (scope === 'knowledge-base') {
      throw new Error('知识库目录由知识库设置管理，不可在此重置')
    }
    if (scope === 'time-album') {
      this.albumScan?.abort()
      this.scannedAlbumRoot = undefined
    }
    delete this.config[scope]
    if(scope==='markdown-editor')delete this.config.markdown
    this.saveConfig()
    return this.getDefaultDirectory(scope)
  }

  public async selectDirectory(defaultPath?: string): Promise<{ canceled: boolean; directoryPath?: string }> {
    const res = await dialog.showOpenDialog({
      title: '选择工作存储目录',
      defaultPath: defaultPath,
      properties: ['openDirectory', 'createDirectory']
    })
    if (res.canceled || res.filePaths.length === 0) {
      return { canceled: true }
    }
    return { canceled: false, directoryPath: res.filePaths[0] }
  }

  public async saveFileAs(
    content: string,
    defaultName?: string,
    extensions?: string[]
  ): Promise<{ canceled: boolean; filePath?: string; fileName?: string }> {
    const defaultExt = extensions && extensions[0] ? extensions[0].replace(/^\./, '') : 'txt'
    const filters = extensions && extensions.length > 0
      ? [{ name: `${defaultExt.toUpperCase()} Files`, extensions: extensions.map((e) => e.replace(/^\./, '')) }]
      : [{ name: 'All Files', extensions: ['*'] }]

    const res = await dialog.showSaveDialog({
      title: '将文件另存为...',
      defaultPath: defaultName || `未命名.${defaultExt}`,
      filters
    })

    if (res.canceled || !res.filePath) {
      return { canceled: true }
    }

    this.writeContent(res.filePath, content)
    return {
      canceled: false,
      filePath: res.filePath,
      fileName: path.basename(res.filePath)
    }
  }

  public async selectFileToOpen(
    extensions?: string[]
  ): Promise<{ canceled: boolean; filePath?: string; content?: string; fileName?: string }> {
    const defaultExt = extensions && extensions[0] ? extensions[0].replace(/^\./, '') : '*'
    const filters = extensions && extensions.length > 0
      ? [{ name: `${defaultExt.toUpperCase()} Files`, extensions: extensions.map((e) => e.replace(/^\./, '')) }]
      : [{ name: 'All Files', extensions: ['*'] }]

    const res = await dialog.showOpenDialog({
      title: '选择要打开的文件',
      properties: ['openFile'],
      filters
    })

    if (res.canceled || res.filePaths.length === 0) {
      return { canceled: true }
    }

    const filePath = res.filePaths[0]
    const content = await this.readContent(filePath)
    return {
      canceled: false,
      filePath,
      content,
      fileName: path.basename(filePath)
    }
  }

  public async listFiles(
    scope: string, extensions?: string[], subPath = '', recursive = false,
    onBatch?: (files: WorkspaceFileItem[]) => void
  ): Promise<WorkspaceFileItem[]> {
    const baseDir = this.getDirectory(scope)
    const targetDir = subPath ? await workspaceChildForRead(baseDir, subPath) : baseDir
    if (scope === 'knowledge-base' && subPath) {
      const canonicalBase = await fs.promises.realpath(baseDir)
      const canonicalTarget = await fs.promises.realpath(targetDir)
      const relFromBase = path.relative(canonicalBase, canonicalTarget)
      const segments = relFromBase.split(/[\\/]/).filter(Boolean)
      if (segments.some((seg) => seg.startsWith('.') || seg.toLowerCase() === 'assets')) {
        return []
      }
    }
    const extSet = extensions && extensions.length > 0
      ? new Set(extensions.map((e) => (e.startsWith('.') ? e.toLowerCase() : `.${e.toLowerCase()}`)))
      : null

    const albumScan = scope === 'time-album' ? new AbortController() : undefined
    if (albumScan) {
      this.albumScan?.abort()
      this.albumScan = albumScan
      this.scannedAlbumRoot = undefined
    }
    let batch: WorkspaceFileItem[] = []
    let timer: ReturnType<typeof setTimeout> | undefined
    let first = true
    const flush = () => {
      if (timer) clearTimeout(timer)
      timer = undefined
      if (!batch.length || albumScan?.signal.aborted) return
      const files = batch
      batch = []
      first = false
      onBatch?.(files)
    }
    const report = (file: WorkspaceFileItem) => {
      if (!onBatch || albumScan?.signal.aborted) return
      batch.push(file)
      if (batch.length >= 256) flush()
      else if (!timer) timer = setTimeout(flush, first ? 50 : 250)
    }
    try {
      if (albumScan && recursive && !subPath && process.platform === 'win32') {
        // Windows native realpath expands mapped drives to UNC. Resolve it once
        // for the scan and its previews instead of querying the share per JPEG.
        const root = await fs.promises.realpath(baseDir)
        albumScan.signal.throwIfAborted()
        if (root.startsWith('\\\\')) {
          this.scannedAlbumRoot = root
          const name = 'doujiao-album-reader.exe'
          const reader = app.isPackaged
            ? path.join(process.resourcesPath, 'bin', name)
            : path.join(app.getAppPath(), 'native', 'album-reader', 'bin', name)
          const files = await listWindowsNetworkAlbum(reader, baseDir, extSet, albumScan.signal, report)
          if (files) {
            flush()
            return files
          }
        }
      }
      const result: WorkspaceFileItem[] = []

      const scan = async (dir: string, currentRel: string) => {
        albumScan?.signal.throwIfAborted()
        const entries = await fs.promises.readdir(dir, { withFileTypes: true })
        for (const entry of entries) {
          albumScan?.signal.throwIfAborted()
          if (entry.isSymbolicLink() || entry.name.startsWith('.') || entry.name === 'node_modules') continue
          if (scope === 'knowledge-base' && entry.isDirectory() && (entry.name === '.kb' || entry.name.toLowerCase() === 'assets')) {
            continue
          }

          const ext = path.extname(entry.name).toLowerCase()
          const fullPath = path.join(dir, entry.name)
          const relPath = currentRel ? path.posix.join(currentRel.replace(/\\/g, '/'), entry.name) : entry.name

          if (entry.isDirectory() && recursive) {
            await scan(fullPath, relPath)
            continue
          }
          if (!entry.isDirectory() && extSet && !extSet.has(ext)) continue
          const stat = await fs.promises.lstat(fullPath).catch((error: NodeJS.ErrnoException) => {
            // A failed metadata lookup must not evict an album entry as if it were deleted.
            if (albumScan && error.code !== 'ENOENT') throw error
            return null
          })
          if (!stat || stat.isSymbolicLink()) continue
          const file = {
            name: entry.name, relativePath: relPath, size: stat.size,
            updatedAt: stat.mtimeMs, isDirectory: entry.isDirectory()
          }
          result.push(file)
          report(file)
        }
      }

      await scan(targetDir, subPath)
      albumScan?.signal.throwIfAborted()
      flush()

      // 目录优先，同类型按更新时间倒序
      return result.sort((a, b) => {
        if (a.isDirectory && !b.isDirectory) return -1
        if (!a.isDirectory && b.isDirectory) return 1
        return b.updatedAt - a.updatedAt
      })
    } catch (err) {
      if (scope === 'time-album') throw err
      console.error('[WorkspaceService] 读取目录失败:', err)
      return []
    } finally {
      if (timer) clearTimeout(timer)
      if (this.albumScan === albumScan) this.albumScan = undefined
    }
  }

  private checkKbRelativePathAllowed(relFromBase: string): void {
    const segments = relFromBase.split(/[\\/]/).filter(Boolean)
    if (
      segments.length === 0 ||
      relFromBase === '..' ||
      relFromBase.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relFromBase)
    ) {
      throw new Error('知识库系统保留路径或隐藏目录禁止访问')
    }
    if (segments[0].toLowerCase() === 'assets') {
      throw new Error('知识库系统保留路径或隐藏目录禁止访问')
    }
    if (segments.some((seg) => seg === '.kb' || seg.startsWith('.'))) {
      throw new Error('知识库系统保留路径或隐藏目录禁止访问')
    }
  }

  private canonicalizeForKbGuardSync(targetPath: string): string {
    const pendingParts: string[] = []
    let cursor = path.resolve(targetPath)
    while (!fs.existsSync(cursor)) {
      const parent = path.dirname(cursor)
      if (parent === cursor) break
      pendingParts.unshift(path.basename(cursor))
      cursor = parent
    }
    const base = fs.existsSync(cursor) ? fs.realpathSync(cursor) : cursor
    return pendingParts.length > 0 ? path.join(base, ...pendingParts) : base
  }

  private assertKbWorkspacePathAllowed(baseDir: string, resolvedPath: string): void {
    const canonicalBase = fs.realpathSync(baseDir)
    const canonicalResolved = this.canonicalizeForKbGuardSync(resolvedPath)
    const relFromBase = path.relative(canonicalBase, canonicalResolved)
    this.checkKbRelativePathAllowed(relFromBase)
  }

  private async assertKbWorkspacePathAllowedAsync(baseDir: string, resolvedPath: string): Promise<void> {
    const canonicalBase = await fs.promises.realpath(baseDir)
    const canonicalResolved = await fs.promises.realpath(resolvedPath)
    const relFromBase = path.relative(canonicalBase, canonicalResolved)
    this.checkKbRelativePathAllowed(relFromBase)
  }

  private resolveSafePath(scope: string, relativePath: string): string {
    const baseDir = this.getDirectory(scope)
    const fullPath = workspaceChild(baseDir, relativePath)
    if (scope === 'knowledge-base') {
      this.assertKbWorkspacePathAllowed(baseDir, fullPath)
    }
    return fullPath
  }

  private writeContent(targetPath: string, content: string): void {
    const match = typeof content === 'string' ? content.match(/^data:([a-zA-Z0-9\/\+\-\.]+);base64,(.+)$/) : null
    if (match) {
      fs.writeFileSync(targetPath, Buffer.from(match[2], 'base64'))
    } else {
      fs.writeFileSync(targetPath, content, 'utf-8')
    }
  }

  private async readContent(targetPath: string): Promise<string> {
    const ext = path.extname(targetPath).toLowerCase().replace(/^\./, '')
    const imageMimes: Record<string, string> = {
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      webp: 'image/webp',
      avif: 'image/avif',
      gif: 'image/gif',
      bmp: 'image/bmp',
      svg: 'image/svg+xml',
      ico: 'image/x-icon'
    }
    const mime = imageMimes[ext]
    if (mime) {
      const buf = await fs.promises.readFile(targetPath)
      return `data:${mime};base64,${buf.toString('base64')}`
    }
    return fs.promises.readFile(targetPath, 'utf-8')
  }

  public async readPhotoPreview(relativePath: string): Promise<{ dataUrl: string; exifHeader?: string }> {
    if (!/\.jpe?g$/i.test(relativePath)) return { dataUrl: await this.readFile('time-album', relativePath) }
    const file = await workspaceChildForRead(this.getDirectory('time-album'), relativePath, this.scannedAlbumRoot)
    return readJpegPreview(file)
  }

  public async readFile(scope: string, relativePath: string): Promise<string> {
    const root = this.getDirectory(scope)
    if (scope === 'knowledge-base') {
      this.assertKbWorkspacePathAllowed(root, workspaceChild(root, relativePath))
    }
    if (scope !== 'time-album') return this.readChild(root, relativePath, scope)

    // The viewer, thumbnail and face analysis can request the same original at once.
    const key = JSON.stringify([root, relativePath])
    const pending = this.albumReads.get(key)
    if (pending) return pending
    const read = this.readChild(root, relativePath, scope)
    this.albumReads.set(key, read)
    try {
      return await read
    } finally {
      this.albumReads.delete(key)
    }
  }

  private async readChild(root: string, relativePath: string, scope?: string): Promise<string> {
    if (scope === 'knowledge-base') {
      this.assertKbWorkspacePathAllowed(root, workspaceChild(root, relativePath))
    }
    try {
      const fullPath = await workspaceChildForRead(root, relativePath)
      if (scope === 'knowledge-base') {
        await this.assertKbWorkspacePathAllowedAsync(root, fullPath)
      }
      return await this.readContent(fullPath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`文件不存在: ${relativePath}`)
      throw err
    }
  }

  public writeFile(scope: string, relativePath: string, content: string): { success: boolean; filePath: string } {
    const fullPath = this.resolveSafePath(scope, relativePath)
    if (scope === 'knowledge-base') {
      this.assertKbWorkspacePathAllowed(this.getDirectory(scope), fullPath)
    }
    const parent = path.dirname(fullPath)
    if (!fs.existsSync(parent)) {
      fs.mkdirSync(parent, { recursive: true })
    }
    this.writeContent(fullPath, content)
    return { success: true, filePath: fullPath }
  }

  public deleteFile(scope: string, relativePath: string): boolean {
    const fullPath = this.resolveSafePath(scope, relativePath)
    if (scope === 'knowledge-base') {
      this.assertKbWorkspacePathAllowed(this.getDirectory(scope), fullPath)
    }
    if (fs.existsSync(fullPath)) {
      const stat = fs.statSync(fullPath)
      if (stat.isDirectory()) {
        fs.rmSync(fullPath, { recursive: true, force: true })
      } else {
        fs.unlinkSync(fullPath)
      }
      return true
    }
    return false
  }

  public async trashFile(scope: string, relativePath: string): Promise<boolean> {
    const fullPath = this.resolveSafePath(scope, relativePath)
    if (scope === 'knowledge-base') {
      this.assertKbWorkspacePathAllowed(this.getDirectory(scope), fullPath)
    }
    if (!fs.existsSync(fullPath)) return false
    await shell.trashItem(fullPath)
    return true
  }

  public showItemInFolder(scope: string, relativePath: string): boolean {
    const fullPath = this.resolveSafePath(scope, relativePath)
    if (scope === 'knowledge-base') {
      this.assertKbWorkspacePathAllowed(this.getDirectory(scope), fullPath)
    }
    if (!fs.existsSync(fullPath)) {
      throw new Error(`文件不存在: ${relativePath}`)
    }
    shell.showItemInFolder(fullPath)
    return true
  }

  public async copyImage(scope: string, relativePath: string): Promise<boolean> {
    const fullPath = this.resolveSafePath(scope, relativePath)
    if (scope === 'knowledge-base') {
      this.assertKbWorkspacePathAllowed(this.getDirectory(scope), fullPath)
    }
    if (!fs.existsSync(fullPath)) {
      throw new Error(`文件不存在: ${relativePath}`)
    }
    const image = nativeImage.createFromPath(fullPath)
    if (image.isEmpty()) {
      throw new Error('无法直接解码该图片格式')
    }
    await systemClipboard().writeImage(image)
    return true
  }

  public renameFile(scope: string, oldName: string, newName: string): boolean {
    const oldPath = this.resolveSafePath(scope, oldName)
    const newPath = this.resolveSafePath(scope, newName)
    if (scope === 'knowledge-base') {
      const baseDir = this.getDirectory(scope)
      this.assertKbWorkspacePathAllowed(baseDir, oldPath)
      this.assertKbWorkspacePathAllowed(baseDir, newPath)
    }
    if (!fs.existsSync(oldPath)) {
      throw new Error(`原文件不存在: ${oldName}`)
    }
    const sameCaseInsensitive = process.platform === 'win32' && oldPath.toLowerCase() === newPath.toLowerCase()
    if (!sameCaseInsensitive && fs.existsSync(newPath)) {
      throw new Error(`目标文件已存在: ${newName}`)
    }
    fs.renameSync(oldPath, newPath)
    return true
  }

  public createDirectory(scope: string, relativePath: string): { success: boolean; dirPath: string } {
    const fullPath = this.resolveSafePath(scope, relativePath)
    if (scope === 'knowledge-base') {
      this.assertKbWorkspacePathAllowed(this.getDirectory(scope), fullPath)
    }
    if (fs.existsSync(fullPath)) {
      return { success: true, dirPath: fullPath }
    }
    fs.mkdirSync(fullPath, { recursive: true })
    return { success: true, dirPath: fullPath }
  }

  public async openDirectory(scope: string): Promise<void> {
    const dir = this.getDirectory(scope)
    const error = await shell.openPath(dir)
    if (error) throw new Error(error)
  }

  // ==========================================
  // 本地历史版本快照 (Local History Snapshots)
  // ==========================================

  private getHistoryDir(scope: string, relativePath: string): string {
    const dir = this.getDirectory(scope)
    this.resolveSafePath(scope, relativePath)
    const safeName = relativePath.replace(/[\\/:*?"<>|]/g, '_')
    const historyDir = workspaceChild(dir, path.join('.history', safeName), true)
    if (!fs.existsSync(historyDir)) {
      fs.mkdirSync(historyDir, { recursive: true })
    }
    return historyDir
  }

  private async writeSnapshot(target: string, data: object) {
    const temporary = target + '.' + randomUUID() + '.tmp'
    try {
      await fs.promises.writeFile(temporary, JSON.stringify(data, null, 2), { flag: 'wx' })
      await fs.promises.rename(temporary, target)
    } finally { await fs.promises.rm(temporary, {force: true}).catch(() => {}) }
  }

  public saveSnapshot(
    scope: string, relativePath: string, content: string, type: 'auto' | 'milestone' = 'auto', label?: string
  ): Promise<WorkspaceSnapshotItem> {
    const resolvedTarget = this.resolveSafePath(scope, relativePath)
    if (scope === 'knowledge-base') {
      this.assertKbWorkspacePathAllowed(this.getDirectory(scope), resolvedTarget)
    }
    const historyDir = this.getHistoryDir(scope, relativePath)
    return this.inOrder(historyDir, () => this.saveSnapshotInOrder(scope,relativePath,content,type,label,historyDir))
  }

  private async saveSnapshotInOrder(
    scope: string, relativePath: string, content: string, type: 'auto' | 'milestone', label: string | undefined, historyDir: string
  ): Promise<WorkspaceSnapshotItem> {
    const existingList = await this.listSnapshots(scope, relativePath)
    const timestamp = Date.now()
    const charCount = content.length
    const size = Buffer.byteLength(content, 'utf-8')

    // 1. 如果最新一条快照内容完全一致，避免冗余存储
    if (existingList.length > 0) {
      try {
        const latestContent = this.getSnapshot(scope, relativePath, existingList[0].id)
        if (latestContent === content && type === 'auto') {
          return existingList[0]
        }
      } catch {}
    }

    // 2. 连续编辑智能合并窗口 (Merge Window = 5 分钟)
    // 如果上一条也是自动快照 (auto)，且在 5 分钟之内，且非单次大跨度粘贴/删除 (>200 字)，且非显式手动保存：
    // 则合并更新最近那条快照的内容与时间戳，避免高频打字产生大量无意义琐碎快照
    const MERGE_WINDOW_MS = 5 * 60 * 1000 // 5 分钟合并窗口
    const isManualSave = label === '手动保存' || label === 'Ctrl+S'

    if (
      type === 'auto' &&
      !isManualSave &&
      existingList.length > 0 &&
      existingList[0].type === 'auto'
    ) {
      const latestSnap = existingList[0]
      const timeDiff = timestamp - latestSnap.timestamp
      const charDiff = Math.abs(charCount - latestSnap.charCount)

      if (timeDiff < MERGE_WINDOW_MS && charDiff < 200) {
        // 计算相对于基础版本（合并窗口前的一个版本）的累计差异
        const baseSnap = existingList[1]
        let summary: string
        if (baseSnap) {
          const cumulativeDiff = charCount - baseSnap.charCount
          summary = `${cumulativeDiff >= 0 ? '+' : ''}${cumulativeDiff} 字`
        } else {
          summary = `${charCount} 字 (编辑中)`
        }

        const updatedData = {
          id: latestSnap.id,
          timestamp,
          type: 'auto',
          label: latestSnap.label,
          charCount,
          size,
          summary,
          content
        }

        const filePath = workspaceChild(historyDir,latestSnap.id+'.json',true)
        await this.writeSnapshot(filePath, updatedData)

        return {
          id: latestSnap.id,
          timestamp,
          type: 'auto',
          label: latestSnap.label,
          charCount,
          size,
          summary
        }
      }
    }

    // 3. 超出合并窗口、重大变更或里程碑，创建全新版本快照
    const snapId = `snap_${timestamp}_${randomUUID()}`

    // 计算与上一版本的简要差异
    let summary: string | undefined
    if (existingList.length > 0) {
      const charDiff = charCount - existingList[0].charCount
      summary = `${charDiff >= 0 ? '+' : ''}${charDiff} 字`
    } else {
      summary = '初始版本'
    }

    const snapshotData = {
      id: snapId,
      timestamp,
      type,
      label: label || (type === 'milestone' ? '未命名里程碑' : undefined),
      charCount,
      size,
      summary,
      content
    }

    const filePath = workspaceChild(historyDir,snapId+'.json',true)
    await this.writeSnapshot(filePath, snapshotData)

    // 容量保护：最多保留 50 个快照，自动清理多余的 auto 类型旧快照，保留 milestone
    if (existingList.length >= 50) {
      const autoSnaps = existingList.filter((s) => s.type === 'auto').sort((a, b) => a.timestamp - b.timestamp)
      while (autoSnaps.length > 40) {
        const oldest = autoSnaps.shift()
        if (oldest) {
          const oldFile = workspaceChild(historyDir,oldest.id+'.json',true)
          if (fs.existsSync(oldFile)) {
            try {
              await fs.promises.unlink(oldFile)
            } catch {}
          }
        }
      }
    }

    return {
      id: snapId,
      timestamp,
      type,
      label: snapshotData.label,
      charCount,
      size,
      summary
    }
  }

  public async listSnapshots(scope: string, relativePath: string): Promise<WorkspaceSnapshotItem[]> {
    const dir = this.getDirectory(scope)
    this.resolveSafePath(scope, relativePath)
    const safeName = relativePath.replace(/[\\/:*?"<>|]/g, '_')
    const historyDir = workspaceChild(dir, path.join('.history', safeName), true)
    if (!fs.existsSync(historyDir)) return []

    try {
      const files = (await fs.promises.readdir(historyDir)).filter((f) => f.endsWith('.json'))
      const list: WorkspaceSnapshotItem[] = []

      for (const f of files) {
        try {
          if(!/^[A-Za-z0-9_-]{1,128}\.json$/.test(f))continue
          const fullPath = workspaceChild(historyDir,f,true)
          const data = JSON.parse(await fs.promises.readFile(fullPath, 'utf-8'))
          if(data.id!==f.slice(0,-5))continue
          list.push({
            id: data.id,
            timestamp: data.timestamp,
            type: data.type || 'auto',
            label: data.label,
            charCount: data.charCount ?? 0,
            size: data.size ?? 0,
            summary: data.summary
          })
        } catch {}
      }

      return list.sort((a, b) => b.timestamp - a.timestamp)
    } catch (err) {
      console.error('[WorkspaceService] 读取历史快照失败:', err)
      return []
    }
  }

  public getSnapshot(scope: string, relativePath: string, snapshotId: string): string {
    const dir = this.getDirectory(scope)
    this.resolveSafePath(scope, relativePath)
    const safeName = relativePath.replace(/[\\/:*?"<>|]/g, '_')
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(snapshotId)) throw Error('无效的快照 ID')
    const filePath = workspaceChild(dir,path.join('.history',safeName,snapshotId+'.json'),true)
    if (!fs.existsSync(filePath)) {
      throw new Error(`快照不存在: ${snapshotId}`)
    }
    const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'))
    return data.content || ''
  }

  public deleteSnapshot(scope: string, relativePath: string, snapshotId: string): boolean {
    const dir = this.getDirectory(scope)
    this.resolveSafePath(scope, relativePath)
    const safeName = relativePath.replace(/[\\/:*?"<>|]/g, '_')
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(snapshotId)) throw Error('无效的快照 ID')
    const filePath = workspaceChild(dir,path.join('.history',safeName,snapshotId+'.json'),true)
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath)
      return true
    }
    return false
  }

  // ==========================================
  // 专业 Git 版本控制 (Git Version Control)
  // ==========================================

  public async isGitInstalled(): Promise<boolean> {
    try {
      await executeFile('git', ['--version'], { windowsHide: true })
      return true
    } catch { return false }
  }

  private async runGit(dir: string, args: string[], input?: Buffer): Promise<string> {
    const flags = ['-c','core.quotepath=false','-c','gui.encoding=utf-8',
      '-c','i18n.commitencoding=utf-8','-c','i18n.logoutputencoding=utf-8']
    const task = executeFile('git', [...flags,...args], {
      cwd: dir, encoding:'utf8', windowsHide:true, env:{...process.env, LANG:'zh_CN.UTF-8', LC_ALL:'zh_CN.UTF-8'}
    })
    task.child.stdin?.on('error', () => {}) // execFile reports a child that exits before it consumes stdin.
    task.child.stdin?.end(input)
    const {stdout} = await task
    return args[0] === 'status' ? stdout.trimEnd() : stdout.trim()
  }

  private unquoteGitPath(p: string): string {
    if (p.startsWith('"') && p.endsWith('"')) {
      p = p.slice(1, -1)
      const bytes: number[] = []
      for (let i = 0; i < p.length; i++) {
        if (p[i] === '\\' && i + 3 < p.length && /^[0-7]{3}$/.test(p.slice(i + 1, i + 4))) {
          bytes.push(parseInt(p.slice(i + 1, i + 4), 8))
          i += 3
        } else if (p[i] === '\\' && i + 1 < p.length) {
          const next = p[i + 1]
          if (next === 'n') bytes.push(0x0a)
          else if (next === 't') bytes.push(0x09)
          else if (next === '\\') bytes.push(0x5c)
          else if (next === '"') bytes.push(0x22)
          else bytes.push(p.charCodeAt(i + 1))
          i += 1
        } else {
          bytes.push(p.charCodeAt(i))
        }
      }
      return Buffer.from(bytes).toString('utf-8')
    }
    return p
  }

  public async gitStatus(scope: string): Promise<WorkspaceGitStatus> {
    const installed = await this.isGitInstalled()
    if (!installed) {
      return { installed: false, isRepo: false }
    }

    const dir = this.getDirectory(scope)
    await this.pending.get(dir)
    const gitDir = path.join(dir, '.git')
    if (!fs.existsSync(gitDir)) {
      return { installed: true, isRepo: false }
    }

    try {
      let branch = 'main'
      try {
        branch = await this.runGit(dir, ['rev-parse', '--abbrev-ref', 'HEAD'])
      } catch {}

      const statusOutput = await this.runGit(dir, ['status', '--porcelain'])
      if (!statusOutput) {
        return { installed: true, isRepo: true, branch, clean: true, modifiedFiles: [], untrackedFiles: [], stagedFiles: [] }
      }

      const modified: string[] = []
      const untracked: string[] = []
      const staged: string[] = []

      for (const line of statusOutput.split('\n')) {
        if (!line.trim()) continue
        const x = line[0]
        const y = line[1]
        const rawFile = line.slice(3).trim()
        const file = this.unquoteGitPath(rawFile)
        if (x === '?' && y === '?') {
          untracked.push(file)
        } else {
          if (x !== ' ' && x !== '?') staged.push(file)
          if (y !== ' ' && y !== '?') modified.push(file)
        }
      }

      return {
        installed: true,
        isRepo: true,
        branch,
        clean: modified.length === 0 && untracked.length === 0 && staged.length === 0,
        modifiedFiles: modified,
        untrackedFiles: untracked,
        stagedFiles: staged
      }
    } catch (err) {
      console.error('[WorkspaceService] gitStatus 错误:', err)
      return { installed: true, isRepo: true, clean: true }
    }
  }

  public gitInit(scope: string): Promise<{ success: boolean; message?: string }> {
    const dir = this.getDirectory(scope)
    return this.inOrder(dir, () => this.gitInitInOrder(dir))
  }

  private async gitInitInOrder(dir: string): Promise<{ success: boolean; message?: string }> {
    try {
      await this.runGit(dir, ['init'])

      // 配置 Git 中文防乱码与 UTF-8 编码策略
      try {
        await this.runGit(dir, ['config', 'core.quotepath', 'false'])
        await this.runGit(dir, ['config', 'gui.encoding', 'utf-8'])
        await this.runGit(dir, ['config', 'i18n.commitencoding', 'utf-8'])
        await this.runGit(dir, ['config', 'i18n.logoutputencoding', 'utf-8'])
      } catch {}

      // 写入标准 .gitignore
      const gitignorePath = path.join(dir, '.gitignore')
      if (!fs.existsSync(gitignorePath)) {
        fs.writeFileSync(
          gitignorePath,
          '# 豆角工具箱忽略文件\n.history/\n*.tmp\n.DS_Store\nThumbs.db\n',
          'utf-8'
        )
      }

      // 初次提交
      try {
        await this.runGit(dir, ['add', '.gitignore'])
        const initBuf = Buffer.from('Initial commit by Doujiao', 'utf-8')
        await this.runGit(dir, ['commit', '-F', '-'], initBuf)
      } catch {}

      return { success: true, message: 'Git 仓库初始化成功' }
    } catch (err: any) {
      console.error('[WorkspaceService] gitInit 失败:', err)
      return { success: false, message: err?.message || 'Git 初始化失败' }
    }
  }

  public gitCommit(scope: string, message: string, files?: string[]): Promise<{ success: boolean; commitHash?: string; error?: string }> {
    const dir = this.getDirectory(scope)
    return this.inOrder(dir, () => this.gitCommitInOrder(dir, message, files))
  }

  private async gitCommitInOrder(dir: string, message: string, files?: string[]): Promise<{ success: boolean; commitHash?: string; error?: string }> {
    try {
      if (files && files.length > 0) {
        await this.runGit(dir, ['add', '--', ...files])
      } else {
        await this.runGit(dir, ['add', '-A'])
      }

      // 通过 stdin 传入 UTF-8 Buffer，规避 Windows 命令行参数 ANSI 代码页导致的中文乱码
      const msgBuf = Buffer.from(message.trim() || 'Update documents', 'utf-8')
      await this.runGit(dir, ['commit', '-F', '-'], msgBuf)
      const hash = await this.runGit(dir, ['rev-parse', 'HEAD'])
      return { success: true, commitHash: hash }
    } catch (err: any) {
      console.error('[WorkspaceService] gitCommit 失败:', err)
      return { success: false, error: err?.message || 'Git 提交失败' }
    }
  }

  public async gitLog(scope: string, relativePath?: string, maxCount = 50): Promise<WorkspaceGitCommitItem[]> {
    const dir = this.getDirectory(scope)
    await this.pending.get(dir)
    const gitDir = path.join(dir, '.git')
    if (!fs.existsSync(gitDir)) return []

    try {
      const args = ['log', `-n`, maxCount.toString(), '--pretty=format:%H|%h|%an|%ad|%at|%s', '--date=iso']
      if (relativePath) {
        args.push('--', relativePath)
      }

      const raw = await this.runGit(dir, args)
      if (!raw) return []

      const items: WorkspaceGitCommitItem[] = []
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue
        const parts = line.split('|')
        if (parts.length >= 6) {
          items.push({
            hash: parts[0],
            shortHash: parts[1],
            author: parts[2],
            date: parts[3],
            timestamp: parseInt(parts[4], 10) * 1000,
            message: parts.slice(5).join('|')
          })
        }
      }
      return items
    } catch (err) {
      return []
    }
  }

  public async gitShowFile(scope: string, commitHash: string, relativePath: string): Promise<string> {
    const dir = this.getDirectory(scope)
    await this.pending.get(dir)
    const cleanPath = relativePath.replace(/\\/g, '/')
    try {
      return await this.runGit(dir, ['show', `${commitHash}:${cleanPath}`])
    } catch {
      return ''
    }
  }

  public gitCheckout(scope: string, commitHash: string, relativePath: string): Promise<{ success: boolean; error?: string }> {
    const dir = this.getDirectory(scope)
    return this.inOrder(dir, () => this.gitCheckoutInOrder(dir, commitHash, relativePath))
  }

  private async gitCheckoutInOrder(dir: string, commitHash: string, relativePath: string): Promise<{ success: boolean; error?: string }> {
    try {
      await this.runGit(dir, ['checkout', commitHash, '--', relativePath])
      return { success: true }
    } catch (err: any) {
      return { success: false, error: err?.message || '检出失败' }
    }
  }
}
