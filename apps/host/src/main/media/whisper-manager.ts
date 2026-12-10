import { app, net } from 'electron'
import { join, dirname, basename, extname } from 'path'
import {
  existsSync,
  mkdirSync,
  createWriteStream,
  statSync,
  unlinkSync,
  renameSync,
  rmSync,
  readdirSync,
  copyFileSync,
  chmodSync,
  readFileSync,
  writeFileSync,
  openSync,
  closeSync
} from 'fs'
import { spawn, execFile, type ChildProcess } from 'child_process'
import { cpus } from 'node:os'
import { once } from 'events'
import { createHash } from 'crypto'
import { pipeline } from 'node:stream/promises'
import { createWriteStream as createWriteStreamPromise, createReadStream } from 'node:fs'
import yauzl from 'yauzl'
import type {
  TranscribeOptions,
  TranscribeResult,
  TranscribeModelStatus,
  FFmpegConvertProgress
} from '@doujiao/plugin-sdk'
import {
  WHISPER_MODELS,
  WHISPER_VERSION,
  WHISPER_MODEL_MIRRORS,
  WHISPER_BINARY_MIRRORS,
  WHISPER_BINARY_SHA256,
  whisperBinaryAsset,
  whisperBinaryCandidates,
  findWhisperModel,
  pickWhisperBinaryName,
  FALLBACK_ASR_MODELS,
  FALLBACK_LANGUAGE_NAMES,
  isAccessDeniedTranscribeError,
  parseWavPcm16,
  buildWhisperArgs,
  parseWhisperJson,
  formatSrt
} from './whisper-model'
import type { WhisperModelSpec, WhisperModelId } from './whisper-model'
import { FFmpegManager } from './ffmpeg-manager'

export interface WhisperStatus {
  installed: boolean
  path?: string
  models: TranscribeModelStatus[]
  busy: boolean
  /** 已安装但无法启动（依赖运行库缺失/权限异常等） */
  blocked?: boolean
  binaryDir?: string
  /** 接管防护的第三方安全软件名称；为空表示由 Defender 负责 */
  avThirdParty?: string
  /** 无法加载的系统运行时依赖（如 vcomp140.dll 权限被破坏） */
  missingRuntime?: string[]
}

const MAX_TRANSCRIBE_SECONDS = 3 * 3600

export class WhisperManager {
  private static instance: WhisperManager
  private baseDir: string
  private modelsDir: string
  private customPath: string | null = null
  private activeTasks = new Map<string, ChildProcess>()
  private cancelledFallbackTasks = new Set<string>()
  private busyTaskId: string | null = null
  private blockedKnown = false
  private blockedValue = false
  private avThirdPartyCache: string | null | undefined

  private constructor() {
    this.baseDir = join(app.getPath('userData'), 'bin', 'whisper', WHISPER_VERSION, `${process.platform}-${process.arch}`)
    this.modelsDir = join(app.getPath('userData'), 'models', 'whisper')
    mkdirSync(this.baseDir, { recursive: true })
    mkdirSync(this.modelsDir, { recursive: true })
  }

  public static getInstance(): WhisperManager {
    if (!WhisperManager.instance) WhisperManager.instance = new WhisperManager()
    return WhisperManager.instance
  }

  public modelPath(modelId: string): string {
    const spec = findWhisperModel(modelId)
    if (!spec) throw new Error('未知的转写模型')
    return join(this.modelsDir, spec.file)
  }

  public getStatus(): WhisperStatus {
    const path = this.resolveBinary()
    return {
      installed: Boolean(path),
      path: path ?? undefined,
      busy: this.busyTaskId !== null,
      blocked: this.blockedKnown ? this.blockedValue : undefined,
      // 实际 DLL/EXE 位于 Release 子目录，指引与排除项都要用真实目录
      binaryDir: path ? dirname(path) : this.baseDir,
      avThirdParty: this.avThirdPartyCache ?? undefined,
      models: WHISPER_MODELS.map((spec) => {
        const target = join(this.modelsDir, spec.file)
        return existsSync(target)
          ? { modelId: spec.id, installed: true, bytes: statSync(target).size }
          : { modelId: spec.id, installed: false }
      })
    }
  }

  public getBaseDir(): string {
    return this.baseDir
  }

  /** 需要加入白名单的目录：组件根目录与实际存放 DLL/EXE 的 Release 子目录 */
  public getExclusionDirs(): string[] {
    const binary = this.resolveBinary()
    const dirs = new Set<string>([this.baseDir])
    if (binary) dirs.add(dirname(binary))
    return [...dirs]
  }

  public invalidateBlockedCache(): void {
    this.blockedKnown = false
    this.blockedValue = false
    this.avThirdPartyCache = undefined
  }

  /**
   * 检测 whisper 组件依赖的 VC++ 运行时是否可访问。
   * 典型故障：System32\VCOMP140.DLL 权限被破坏（杀软隔离残留或运行库损坏），
   * 导致 ggml-base.dll 加载失败并向上传播为 0xC0000022，看起来像"被拦截"。
   */
  public checkRuntimeDependencies(): string[] {
    if (process.platform !== 'win32') return []
    const sysRoot = process.env.SystemRoot ?? 'C:\\Windows'
    const names = ['vcomp140.dll', 'msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll']
    const failures: string[] = []
    for (const name of names) {
      try {
        const fd = openSync(join(sysRoot, 'System32', name), 'r')
        closeSync(fd)
      } catch {
        failures.push(name)
      }
    }
    return failures
  }



  public async detectThirdPartyAv(): Promise<string | null> {
    if (this.avThirdPartyCache !== undefined) return this.avThirdPartyCache
    const script =
      '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ' +
      "Get-CimInstance -Namespace root/SecurityCenter2 -ClassName AntiVirusProduct | " +
      'Select-Object displayName, productState | ConvertTo-Json -Compress'
    const raw = await new Promise<string>((resolve) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-Command', script],
        { timeout: 20000, windowsHide: true },
        (error, stdout) => resolve(error ? '' : String(stdout).trim())
      )
    })
    let third: string | null = null
    try {
      const parsed = raw ? JSON.parse(raw) : []
      const list: any[] = Array.isArray(parsed) ? parsed : [parsed]
      const hit = list.find(
        (item) => item && typeof item.displayName === 'string' && !/windows defender/i.test(item.displayName)
      )
      third = hit ? String(hit.displayName).trim() : null
    } catch {
      third = null
    }
    this.avThirdPartyCache = third
    return third
  }

  /** 试运行 --version 判断是否被系统拒绝加载（结果缓存，排除项变更后失效） */
  public async checkBlocked(): Promise<boolean> {
    if (this.blockedKnown) return this.blockedValue
    const binary = this.resolveBinary()
    if (!binary) return false
    const code = await new Promise<number | null>((resolve) => {
      try {
        const proc = spawn(binary, ['--version'], { windowsHide: true })
        const timer = setTimeout(() => {
          try {
            proc.kill()
          } catch {}
          resolve(null)
        }, 5000)
        proc.on('close', (exitCode) => {
          clearTimeout(timer)
          resolve(exitCode)
        })
        proc.on('error', () => {
          clearTimeout(timer)
          resolve(null)
        })
      } catch {
        resolve(null)
      }
    })
    this.blockedValue = code === 3221225506 || code === -1073741790
    this.blockedKnown = true
    return this.blockedValue
  }

  /**
   * 把 whisper 组件目录加入 Windows Defender 排除项（经用户确认的提权操作）。
   * 提权子进程的输出/报错会落到临时文件读取，确保失败原因（如篡改防护拒绝）能如实回传给用户，
   * 而不是被 Start-Process 的外层退出码掩盖。
   */
  public async addDefenderExclusion(): Promise<{ excluded: boolean; detail: string }> {
    // Defender 被第三方杀软接管时，排除项写入必然失败：直接给出正确指引，避免弹无意义的 UAC
    const thirdParty = await this.detectThirdPartyAv()
    if (thirdParty) {
      const dirs = this.getExclusionDirs().join(' 与 ')
      return {
        excluded: false,
        detail:
          `当前防护由「${thirdParty}」接管，Windows Defender 已停用，因此 Defender 排除项对该文件不起作用。` +
          `请在${thirdParty}中添加信任目录：${dirs}（以火绒为例：防护中心 → 信任区 → 添加目录，两个目录都加；` +
          '若仍被拦，再在防护日志里搜索 ggml-base.dll，对拦截记录选择“信任”）。'
      }
    }
    const stamp = Date.now()
    const outFile = join(app.getPath('temp'), `dj-whisper-excl-${stamp}.out.txt`)
    const errFile = join(app.getPath('temp'), `dj-whisper-excl-${stamp}.err.txt`)
    const escapedDir = this.baseDir.replace(/'/g, "''")
    const extraDirs = this.getExclusionDirs()
      .filter((dir) => dir !== this.baseDir)
      .map((dir) => `Add-MpPreference -ExclusionPath '${dir.replace(/'/g, "''")}' -ErrorAction SilentlyContinue;`)
      .join(' ')
    const script =
      `try { Add-MpPreference -ExclusionPath '${escapedDir}' -ErrorAction Stop; ${extraDirs} Write-Output 'EXCLUSION_ADDED' } ` +
      `catch { Write-Output ('ADD_FAILED: ' + $_.Exception.Message); exit 1 }`
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    const quote = (value: string) => `'${value.replace(/'/g, "''")}'`
    const outer =
      `$p = Start-Process powershell -Verb RunAs -Wait -PassThru ` +
      `-RedirectStandardOutput ${quote(outFile)} -RedirectStandardError ${quote(errFile)} ` +
      `-ArgumentList '-NoProfile','-EncodedCommand','${encoded}'; Write-Output $p.ExitCode`

    let outerOutput = ''
    try {
      outerOutput = await new Promise<string>((resolve, reject) => {
        execFile(
          'powershell.exe',
          ['-NoProfile', '-Command', outer],
          { timeout: 180_000, windowsHide: false },
          (error, stdout) => {
            if (error && !stdout) reject(new Error(`启动提权失败：${error.message}`))
            else resolve(String(stdout))
          }
        )
      })
    } catch (err) {
      throw new Error(`启动管理员确认失败（可能已取消）：${(err as Error).message}`)
    }

    let elevatedOut = ''
    let elevatedErr = ''
    try {
      elevatedOut = readFileSync(outFile, 'utf8')
    } catch {}
    try {
      elevatedErr = readFileSync(errFile, 'utf8')
    } catch {}
    try {
      unlinkSync(outFile)
    } catch {}
    try {
      unlinkSync(errFile)
    } catch {}
    void outerOutput

    this.invalidateBlockedCache()

    const listed = await new Promise<string>((resolve) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-Command', '(Get-MpPreference).ExclusionPath -join "`n"'],
        { timeout: 20000, windowsHide: true },
        (error, stdout) => resolve(error ? '' : String(stdout))
      )
    })
    const normalize = (value: string) => value.trim().replace(/[\\/]+$/, '').toLowerCase()
    const targets = this.getExclusionDirs().map(normalize)
    const entries = listed
      .split(/\r?\n/)
      .map(normalize)
      .filter((entry) => entry.length > 0)
    const verified = targets.every((target) =>
      entries.some((entry) => entry === target || target.startsWith(`${entry}\\`))
    )

    const failureText = `${elevatedOut}\n${elevatedErr}`.trim()
    let detail: string
    if (verified) {
      detail = '排除项已生效'
    } else if (/tamper|篡改|0x80070005|access.*denied|拒绝访问/i.test(failureText)) {
      detail =
        '被 Windows Defender 的“篡改防护”拒绝：请先在 Windows 安全中心关闭防篡改保护后再点一键修复，或直接在安全中心手动添加该文件夹排除项（手动添加不受篡改防护限制）'
    } else if (failureText) {
      detail = `提权脚本报错：${failureText.slice(-300)}`
    } else {
      detail = '未检测到排除项，可能被篡改防护阻止'
    }
    return { excluded: verified, detail }
  }

  private resolveBinary(): string | null {
    if (this.customPath && existsSync(this.customPath)) return this.customPath
    const candidates = whisperBinaryCandidates({
      userDataDir: app.getPath('userData'),
      appDataDir: app.getPath('appData'),
      platform: process.platform,
      arch: process.arch
    })
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate
    }
    // 预编译 zip 内通常带一层目录（Release/whisper-cli.exe），需要递归查找且保留同目录 DLL；
    // 优先 whisper-cli 而非同包的 main.exe 废弃 shim（见 pickWhisperBinaryName 说明）。
    const found = this.findBinaryRecursive(this.baseDir, 4)
    if (found) return found
    return null
  }

  private findBinaryRecursive(dir: string, depth: number): string | null {
    if (depth < 0) return null
    const collected: string[] = []
    const walk = (current: string, level: number): void => {
      if (level < 0) return
      let entries: import('fs').Dirent[]
      try {
        entries = readdirSync(current, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        const full = join(current, entry.name)
        if (entry.isFile()) collected.push(full)
        else if (entry.isDirectory()) walk(full, level - 1)
      }
    }
    walk(dir, depth)
    const picked = pickWhisperBinaryName(collected.map((file) => basename(file)))
    if (!picked) return null
    return collected.find((file) => basename(file) === picked) ?? null
  }

  public importCustomBinary(sourcePath: string): WhisperStatus {
    if (!existsSync(sourcePath)) throw new Error('指定的文件不存在')
    const target = join(this.baseDir, process.platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli')
    if (sourcePath !== target) {
      const bytes = statSync(sourcePath)
      if (!bytes.isFile() || bytes.size < 1024) throw new Error('该文件不是有效的 whisper 可执行文件')
      copyFileSync(sourcePath, target)
      // whisper-cli 可能依赖同目录 DLL，一并复制避免 0xC0000135
      try {
        for (const name of readdirSync(dirname(sourcePath))) {
          if (/\.dll$/i.test(name)) {
            try {
              copyFileSync(join(dirname(sourcePath), name), join(this.baseDir, name))
            } catch {}
          }
        }
      } catch {}
    }
    if (process.platform !== 'win32') {
      chmodSync(target, 0o755)
    }
    this.customPath = target
    return this.getStatus()
  }

  public async installBinary(onProgress?: (progress: FFmpegConvertProgress) => void): Promise<WhisperStatus> {
    const existing = this.resolveBinary()
    if (existing) {
      this.customPath = existing
      onProgress?.({ taskId: 'whbin', percent: 100, status: 'completed', outputPath: existing })
      return this.getStatus()
    }
    const asset = whisperBinaryAsset(process.platform, process.arch)
    if (!asset) throw new Error(`当前平台 (${process.platform}-${process.arch}) 暂不支持自动安装，请手动导入 whisper-cli`)
    const taskId = 'whbin_' + Date.now()
    const zipPath = join(this.baseDir, 'whisper.zip.part')
    let lastError: unknown = null
    for (const url of WHISPER_BINARY_MIRRORS(asset)) {
      try {
        onProgress?.({ taskId, percent: 0, status: 'running' })
        await this.download(url, zipPath, taskId, onProgress)
        const expectedSha = WHISPER_BINARY_SHA256[asset]
        if (expectedSha) {
          const hash = createHash('sha256')
          await pipeline(createReadStream(zipPath), hash)
          if (hash.digest('hex') !== expectedSha) throw new Error('组件包校验失败')
        }
        await this.extractZip(zipPath, this.baseDir)
        try {
          unlinkSync(zipPath)
        } catch {}
        const resolved = this.resolveBinary()
        if (!resolved) throw new Error('解压后未找到 whisper 可执行文件')
        this.customPath = resolved
        await this.checkBlocked().catch(() => false)
        onProgress?.({ taskId, percent: 100, status: 'completed', outputPath: resolved })
        return this.getStatus()
      } catch (error) {
        lastError = error
        try {
          if (existsSync(zipPath)) unlinkSync(zipPath)
        } catch {}
      }
    }
    throw new Error(`下载 whisper 组件失败：${(lastError as Error)?.message ?? '网络受限'}。可手动导入 whisper-cli。`)
  }

  public async downloadModel(
    modelId: string,
    onProgress?: (progress: FFmpegConvertProgress) => void
  ): Promise<TranscribeModelStatus> {
    const spec = findWhisperModel(modelId)
    if (!spec) throw new Error('未知的转写模型')
    const target = join(this.modelsDir, spec.file)
    if (existsSync(target)) return { modelId: spec.id, installed: true, bytes: statSync(target).size }
    const taskId = 'whmodel_' + Date.now()
    const part = target + '.part'
    let lastError: unknown = null
    for (const url of WHISPER_MODEL_MIRRORS(spec.file)) {
      try {
        await this.download(url, part, taskId, onProgress)
        await this.verify(spec, part)
        if (existsSync(target)) unlinkSync(target)
        renameSync(part, target)
        onProgress?.({ taskId, percent: 100, status: 'completed', outputPath: target })
        return { modelId: spec.id, installed: true, bytes: statSync(target).size }
      } catch (error) {
        lastError = error
        try {
          if (existsSync(part)) unlinkSync(part)
        } catch {}
      }
    }
    throw new Error(`下载模型失败：${(lastError as Error)?.message ?? '网络受限'}`)
  }

  private async verify(spec: WhisperModelSpec, filePath: string): Promise<void> {
    const size = statSync(filePath).size
    if (spec.bytes > 0 && Math.abs(size - spec.bytes) > Math.max(65536, spec.bytes * 0.02)) {
      throw new Error('模型体积校验失败')
    }
    if (!spec.sha256) return
    const hash = createHash('sha256')
    await pipeline(createReadStream(filePath), hash)
    if (hash.digest('hex') !== spec.sha256) throw new Error('模型校验失败')
  }

  private async download(
    url: string,
    destPath: string,
    taskId: string,
    onProgress?: (progress: FFmpegConvertProgress) => void
  ): Promise<void> {
    const res = await net.fetch(url, {
      headers: { 'User-Agent': 'Doujiao-Host/1.6' },
      signal: AbortSignal.timeout(1800000)
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const total = Number(res.headers.get('content-length') || 0)
    const reader = res.body?.getReader()
    if (!reader) throw new Error('无法建立下载数据流')
    const out = createWriteStream(destPath)
    let received = 0
    let lastTick = Date.now()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        received += value.length
        if (!out.write(Buffer.from(value))) await once(out, 'drain')
        const now = Date.now()
        if (onProgress && now - lastTick > 250) {
          lastTick = now
          onProgress({
            taskId,
            percent: total > 0 ? Math.min(99, Math.round((received / total) * 100)) : 0,
            speed: this.humanSize(received),
            status: 'running'
          })
        }
      }
    } finally {
      out.end()
    }
    await once(out, 'finish')
    if (total > 0 && received !== total) throw new Error('下载不完整')
  }

  private humanSize(bytes: number): string {
    if (bytes > 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
    if (bytes > 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
    return `${Math.round(bytes / 1024)} KB`
  }

  private async extractZip(zipPath: string, destDir: string): Promise<void> {
    const zip = await yauzl.openPromise(zipPath, { strictFileNames: true, validateEntrySizes: true })
    try {
      for await (const entry of zip.eachEntry()) {
        const name = entry.fileName.replaceAll('\\', '/')
        if (!name || name.startsWith('/') || name.split('/').some((part) => part === '..')) continue
        const target = join(destDir, name)
        if (entry.fileName.endsWith('/')) {
          mkdirSync(target, { recursive: true })
          continue
        }
        mkdirSync(dirname(target), { recursive: true })
        await pipeline(await zip.openReadStreamPromise(entry), createWriteStreamPromise(target))
      }
    } finally {
      zip.close()
    }
  }

  public cancel(taskId: string): boolean {
    const proc = this.activeTasks.get(taskId)
    if (proc && !proc.killed) {
      try {
        proc.kill('SIGTERM')
        this.activeTasks.delete(taskId)
        return true
      } catch {
        return false
      }
    }
    // 回退管线没有子进程：用取消集合让进度/推理回调尽快中止
    if (taskId === this.busyTaskId) {
      this.cancelledFallbackTasks.add(taskId)
      return true
    }
    return false
  }

  public async transcribe(
    options: TranscribeOptions,
    onProgress?: (progress: FFmpegConvertProgress) => void
  ): Promise<TranscribeResult> {
    if (this.busyTaskId) throw new Error('已有转写任务在进行中，请等待完成或取消后再试')
    const binary = this.resolveBinary()
    const spec = findWhisperModel(options.modelId)
    if (!spec) throw new Error('未知的转写模型')
    const modelFile = join(this.modelsDir, spec.file)
    if (!existsSync(options.inputPath)) throw new Error('输入文件不存在')
    mkdirSync(options.outDir, { recursive: true })

    const ffmpeg = FFmpegManager.getInstance()
    const probe = await ffmpeg.probeMedia(options.inputPath).catch(() => null)
    if (probe?.duration && probe.duration > MAX_TRANSCRIBE_SECONDS) {
      throw new Error('视频超过 3 小时，请先截取片段后再转写')
    }

    const taskId = 'wh_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6)
    this.busyTaskId = taskId
    const tmpDir = join(app.getPath('userData'), 'tmp', 'whisper', taskId)
    mkdirSync(tmpDir, { recursive: true })
    const wavPath = join(tmpDir, 'audio.wav')
    const outBase = join(options.outDir, 'transcript')

    try {
      onProgress?.({ taskId, percent: 0, status: 'running' })
      await this.extractAudio(ffmpeg, options.inputPath, wavPath, probe?.duration ?? 0, taskId, onProgress)

      let parsed: { language: string; segments: { start: number; end: number; text: string }[] }
      let engineLabel: string
      const nativeReady = Boolean(binary) && existsSync(modelFile) && options.engine !== 'builtin'
      if (nativeReady) {
        try {
          parsed = await this.runNativeTranscribe(binary!, modelFile, wavPath, outBase, options, taskId, onProgress)
          engineLabel = `whisper ${spec.id}`
        } catch (err) {
          // ggml DLL 在部分 Windows 上被系统拒绝加载（0xC0000022）时改走 ONNX 回退管线
          if (!isAccessDeniedTranscribeError((err as Error).message)) throw err
          parsed = await this.transcribeWithTransformers(wavPath, options, spec.id, probe?.duration ?? 0, taskId, onProgress)
          engineLabel = `transformers ${FALLBACK_ASR_MODELS[spec.id]} (fallback)`
        }
      } else {
        parsed = await this.transcribeWithTransformers(wavPath, options, spec.id, probe?.duration ?? 0, taskId, onProgress)
        engineLabel = `transformers ${FALLBACK_ASR_MODELS[spec.id]} (fallback)`
      }

      const srtPath = outBase + '.srt'
      const normalized = {
        schema: 1,
        source: options.inputPath,
        engine: engineLabel,
        language: parsed.language,
        generatedAt: new Date().toISOString(),
        segments: parsed.segments
      }
      writeFileSync(outBase + '.json', JSON.stringify(normalized, null, 2), 'utf8')
      writeFileSync(srtPath, formatSrt(parsed.segments), 'utf8')

      onProgress?.({ taskId, percent: 100, status: 'completed', outputPath: outBase + '.json' })
      return {
        success: true,
        taskId,
        outDir: options.outDir,
        transcriptPath: outBase + '.json',
        srtPath,
        segments: parsed.segments,
        language: parsed.language,
        modelId: spec.id
      }
    } finally {
      this.busyTaskId = null
      this.cancelledFallbackTasks.delete(taskId)
      try {
        rmSync(tmpDir, { recursive: true, force: true })
      } catch {}
    }
  }

  private async runNativeTranscribe(
    binary: string,
    modelFile: string,
    wavPath: string,
    outBase: string,
    options: TranscribeOptions,
    taskId: string,
    onProgress?: (progress: FFmpegConvertProgress) => void
  ): Promise<{ language: string; segments: { start: number; end: number; text: string }[] }> {
    const vadPath = join(this.modelsDir, 'ggml-silero-v6.2.0.bin')
    const args = buildWhisperArgs({
      modelPath: modelFile,
      wavPath,
      outBase,
      language: options.language ?? 'auto',
      vadModelPath: existsSync(vadPath) ? vadPath : null,
      threads: cpus().length
    })

    await new Promise<string>((resolve, reject) => {
      const proc = spawn(binary, args, { windowsHide: true })
      this.activeTasks.set(taskId, proc)
      let buffer = ''
      let tail = ''
      let settled = false
      let lastOutputAt = Date.now()
      // 看门狗：进程无任何输出超过 3 分钟视为挂死，明确失败而不是让界面永久卡住
      const watchdog = setInterval(() => {
        if (settled) return
        if (Date.now() - lastOutputAt > 3 * 60 * 1000) {
          try {
            proc.kill('SIGTERM')
          } catch {}
          settled = true
          clearInterval(watchdog)
          this.activeTasks.delete(taskId)
          reject(new Error('转写进程超过 3 分钟没有任何输出，已终止。可能是模型文件损坏或内存不足，建议改用 Base 档重试'))
        }
      }, 15000)
      const done = (fn: () => void) => {
        if (settled) return
        settled = true
        clearInterval(watchdog)
        fn()
      }
      proc.stderr.on('data', (chunk) => {
        lastOutputAt = Date.now()
        const text = chunk.toString()
        buffer += text
        tail = (tail + text).slice(-4000)
        const match = text.match(/progress\s*=\s*(\d{1,3})%/)
        if (match) {
          onProgress?.({
            taskId,
            percent: Math.min(99, Math.max(1, Number(match[1]))),
            status: 'running'
          })
        }
      })
      // whisper-cli 的分段结果走 stdout；必须持续读取否则管道写满会死锁，
      // 同时把尾部输出并入报错信息（shim/参数错误都在 stdout 上）
      proc.stdout.on('data', (chunk) => {
        lastOutputAt = Date.now()
        tail = (tail + chunk.toString()).slice(-4000)
      })
      proc.on('close', (code) => {
        this.activeTasks.delete(taskId)
        done(() => {
          if (code === 0) resolve(buffer)
          else reject(new Error(`转写失败 (退出码 ${code})：${tail.slice(-300) || '无输出，请确认转写组件未被杀毒软件拦截'}`))
        })
      })
      proc.on('error', (err) => {
        this.activeTasks.delete(taskId)
        done(() => reject(new Error(`启动转写组件失败：${err.message}`)))
      })
    })

    const jsonPath = outBase + '.json'
    if (!existsSync(jsonPath)) throw new Error('转写未产出结果文件')
    const raw = JSON.parse(readFileSync(jsonPath, 'utf8'))
    return parseWhisperJson(raw)
  }

  /** 无原生二进制（或原生 DLL 被系统拒绝加载）时的回退转写：transformers.js Whisper ONNX */
  private async transcribeWithTransformers(
    wavPath: string,
    options: TranscribeOptions,
    specId: WhisperModelId,
    durationSec: number,
    taskId: string,
    onProgress?: (progress: FFmpegConvertProgress) => void
  ): Promise<{ language: string; segments: { start: number; end: number; text: string }[] }> {
    // v4 类型对 ASR 管线较宽松，此处用 any 是为兼容其动态签名（与 KB embedder 同法）
    const { env, pipeline }: any = await import('@huggingface/transformers')
    env.allowRemoteModels = true
    env.allowLocalModels = true
    env.useBrowserCache = false
    env.cacheDir = join(app.getPath('userData'), 'models', 'transformers-cache')
    // 关键：Node 原生 fetch 不走 Windows 系统代理（实测直连镜像仅 34KB/s，走代理 3.2MB/s）。
    // 这里改用 Electron 的 net.fetch（Chromium 网络栈，遵循宿主 session 代理）。
    env.fetch = (input: string | URL, init?: any) => net.fetch(String(input), init)
    const modelId = FALLBACK_ASR_MODELS[specId]
    onProgress?.({ taskId, percent: 1, timemark: '正在加载回退转写模型', status: 'running' })
    const loadPipeline = async (remoteHost: string): Promise<any> => {
      env.remoteHost = remoteHost
      return pipeline('automatic-speech-recognition', modelId, {
        dtype: 'q8',
        progress_callback: (info: { status?: string; progress?: number }) => {
          if (this.cancelledFallbackTasks.has(taskId)) throw new Error('转写已取消')
          if (info?.status === 'downloading' && typeof info.progress === 'number') {
            onProgress?.({
              taskId,
              percent: Math.round(info.progress * 20),
              timemark: `正在下载回退转写模型 ${Math.round(info.progress)}%`,
              status: 'running'
            })
          }
        }
      })
    }
    let transcriber: any
    try {
      // 有代理时 huggingface 官方源最快；失败（无代理/被墙）再退回国内镜像
      transcriber = await loadPipeline('https://huggingface.co')
    } catch {
      onProgress?.({ taskId, percent: 1, timemark: '官方源不可用，切换国内镜像', status: 'running' })
      transcriber = await loadPipeline('https://hf-mirror.com')
    }
    try {
      const audio = parseWavPcm16(readFileSync(wavPath))
      const requestedLanguage = options.language && options.language !== 'auto' ? options.language : undefined
      const output: any = await transcriber(audio, {
        chunk_length_s: 30,
        // stride 5s→2s：重叠解码开销减少约 12%，分段精度对报告场景足够
        stride_length_s: 2,
        return_timestamps: true,
        num_beams: 1,
        language: requestedLanguage ? (FALLBACK_LANGUAGE_NAMES[requestedLanguage] ?? requestedLanguage) : undefined,
        callback: (item: { chunks?: { timestamp?: [number, number] }[] }) => {
          if (this.cancelledFallbackTasks.has(taskId)) throw new Error('转写已取消')
          const chunks = item?.chunks
          const last = Array.isArray(chunks) ? chunks[chunks.length - 1]?.timestamp?.[1] : undefined
          if (typeof last === 'number' && durationSec > 0) {
            onProgress?.({
              taskId,
              percent: Math.min(99, 30 + Math.round((last / durationSec) * 65)),
              timemark: `${Math.round(last)}s`,
              status: 'running'
            })
          }
        }
      })
      const chunks: any[] = Array.isArray(output?.chunks) ? output.chunks : []
      const segments = chunks
        .map((chunk: any) => ({
          start: Number(chunk?.timestamp?.[0] ?? 0),
          end: Number(chunk?.timestamp?.[1] ?? 0),
          text: String(chunk?.text ?? '').trim()
        }))
        .filter((segment: { text: string }) => segment.text.length > 0)
      return { language: requestedLanguage ?? 'unknown', segments }
    } finally {
      try {
        await transcriber.dispose?.()
      } catch {}
    }
  }

  private async extractAudio(
    ffmpeg: FFmpegManager,
    inputPath: string,
    wavPath: string,
    duration: number,
    taskId: string,
    onProgress?: (progress: FFmpegConvertProgress) => void
  ): Promise<void> {
    const status = await ffmpeg.getStatus()
    if (!status.installed || !status.path) throw new Error('未检测到 FFmpeg 独立组件')
    mkdirSync(dirname(wavPath), { recursive: true })
    await new Promise<void>((resolve, reject) => {
      const proc = spawn(
        status.path!,
        ['-y', '-i', inputPath, '-vn', '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wavPath],
        { windowsHide: true }
      )
      let stderr = ''
      proc.stderr.on('data', (chunk) => {
        const text = chunk.toString()
        stderr += text
        const match = text.match(/time=\s*(\d+):(\d+):(\d+\.?\d*)/)
        if (!match || !onProgress) return
        const current = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])
        onProgress({
          taskId,
          percent: duration > 0 ? Math.min(20, Math.round((current / duration) * 20)) : 0,
          timemark: `${match[1]}:${match[2]}:${match[3]}`,
          status: 'running'
        })
      })
      proc.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`音轨提取失败 (退出码 ${code})：${stderr.slice(-200)}`))))
      proc.on('error', (err) => reject(new Error(`启动 FFmpeg 失败：${err.message}`)))
    })
  }
}
