import { PhotoItem, PersonProfile } from '../types/album'
import { isFaceModelReady } from './face-model-storage'
import { detectFacesInImage, loadFaceApiModels } from './face-recognition'
import { getAnalyzedPhotoIdSet, savePhotoFaces, getAllCachedFaceRecords, getLegacyEmptyPhotoIds, deletePhotoFaces } from './face-cache-store'
import { faceCatalog, groupPhotoFaces, usableFace, type FaceCatalog, type PhotoFaceRecord } from './face-grouping'
import { faceImageSource, faceImagePreview } from './face-image-source'
import { archiveLegacyPeople, getPeopleArchiveSourceKey, getStoredPeople, saveAllPeople } from './people-store'

export type IdleClusterStatus =
  | 'uninitialized'
  | 'no_model'
  | 'idle'
  | 'analyzing'
  | 'paused'
  | 'completed'
  | 'error'

export interface IdleClusterState {
  enabled: boolean
  backgroundActive: boolean
  isForceRunning: boolean
  status: IdleClusterStatus
  processedCount: number
  totalCount: number
  facesFoundCount: number
  unreadableCount?: number
  currentPhotoName?: string
  lastActiveTime: number
  isUserInteracting: boolean
}

type StateListener = (state: IdleClusterState) => void

const STORAGE_KEY_ENABLED = 'doujiao_album_idle_cluster_enabled'
const STORAGE_KEY_CLUSTER_ENGINE = 'doujiao_album_cluster_engine_v'
const CURRENT_CLUSTER_ENGINE = 'insightface-512d-v1'
const DEBOUNCE_IDLE_MS = 4000 // 4 秒无交互判定为交互空闲
const GUARANTEED_TICK_MS = 15000 // 15 秒保底心跳机制，确保流水线永不卡死

export class IdleClusterService {
  private static instance: IdleClusterService
  private enabled: boolean = true
  private status: IdleClusterStatus = 'uninitialized'
  private photos: PhotoItem[] = []
  private listeners: Set<StateListener> = new Set()

  private processedCount = 0
  private totalCount = 0
  private facesFoundCount = 0
  private currentPhotoName = ''

  // A single queue owns the current album's face cache and people index.
  private work: Promise<void> = Promise.resolve()
  private preparingPhotos: PhotoItem[] | null = null
  private manualTask: Promise<void> | null = null
  private wakeManualTask?: () => void
  private isRunningLoop = false
  private isPaused = false
  private isUserInteracting = false
  private lastInteractionTime = Date.now()
  private lastProcessedTime = Date.now()
  private idleTimer: any = null
  private heartbeatTimer: any = null

  private onPeopleUpdatedCallback?: (people: PersonProfile[]) => void

  private catalog: FaceCatalog = new Map()
  private unreadable = new Set<string>()
  private sourceGeneration = 0

  private constructor() {
    const storedEnabled = localStorage.getItem(STORAGE_KEY_ENABLED)
    this.enabled = storedEnabled !== null ? storedEnabled === 'true' : true
    this.setupInteractionListeners()
    this.setupGuaranteedHeartbeat()
  }

  public static getInstance(): IdleClusterService {
    if (!IdleClusterService.instance) {
      IdleClusterService.instance = new IdleClusterService()
    }
    return IdleClusterService.instance
  }

  /**
   * 监听用户全量交互事件（鼠标/滚轮/按键/触控），实现极速避让
   */
  private setupInteractionListeners(): void {
    if (typeof window === 'undefined') return

    const handleUserAction = () => {
      this.lastInteractionTime = Date.now()

      if (!this.isUserInteracting) {
        this.isUserInteracting = true
        this.notify()
      }

      if (this.idleTimer) {
        clearTimeout(this.idleTimer)
      }

      // 静止 4 秒后恢复空闲状态并唤醒处理
      this.idleTimer = setTimeout(() => {
        this.isUserInteracting = false
        this.notify()
        this.triggerNextSlice()
      }, DEBOUNCE_IDLE_MS)
    }

    const eventNames = ['mousemove', 'mousedown', 'keydown', 'wheel', 'touchstart', 'scroll']
    for (const evt of eventNames) {
      window.addEventListener(evt, handleUserAction, { passive: true, capture: true })
    }
  }

  /**
   * 建立保底心跳机制：每隔 15 秒检查一次，若长时间未执行则强行插入单张切片，绝不永远卡死
   */
  private setupGuaranteedHeartbeat(): void {
    if (typeof window === 'undefined') return

    this.heartbeatTimer = setInterval(() => {
      if (!this.enabled || this.isPaused || this.manualTask || this.preparingPhotos ||
          !this.photos.length || this.status === 'completed') return

      const elapsed = Date.now() - this.lastProcessedTime
      if (elapsed >= GUARANTEED_TICK_MS && !this.isRunningLoop) {
        console.log('[IdleCluster] 触发 15s 保底推进心跳切片')
        this.triggerNextSlice()
      }
    }, 5000)
  }

  /**
   * 注册更新人物库的回调
   */
  public setOnPeopleUpdated(callback?: (people: PersonProfile[]) => void): void {
    this.onPeopleUpdatedCallback = callback
  }

  /**
   * 订阅状态变化
   */
  public subscribe(listener: StateListener): () => void {
    this.listeners.add(listener)
    listener(this.getState())
    return () => {
      this.listeners.delete(listener)
    }
  }

  public getState(): IdleClusterState {
    return {
      enabled: this.enabled,
      status: this.isPaused && (this.status === 'idle' || this.status === 'analyzing')
        ? 'paused' : this.status,
      isForceRunning: !!this.manualTask,
      backgroundActive: !this.isPaused && (!!this.manualTask || (this.enabled && (
        !!this.preparingPhotos?.length || this.status === 'analyzing' ||
        (this.status === 'idle' && this.processedCount < this.totalCount)
      ))),
      processedCount: this.processedCount,
      totalCount: this.totalCount,
      facesFoundCount: this.facesFoundCount,
      unreadableCount: this.unreadable.size,
      currentPhotoName: this.currentPhotoName,
      lastActiveTime: this.lastProcessedTime,
      isUserInteracting: this.isUserInteracting
    }
  }

  private notify(): void {
    const state = this.getState()
    for (const listener of this.listeners) {
      try {
        listener(state)
      } catch (err) {
        console.error('[IdleCluster] 通知监听器异常:', err)
      }
    }
  }

  /**
   * 切换启用/禁用后台空闲聚类
   */
  public setEnabled(enabled: boolean): void {
    this.enabled = enabled
    localStorage.setItem(STORAGE_KEY_ENABLED, String(enabled))
    this.notify()
    if (enabled) {
      this.triggerNextSlice()
    }
  }

  /**
   * 检查或更换相册来源期间暂停。
   */
  public pause(): void {
    if (this.isPaused) return
    this.isPaused = true
    this.notify()
  }

  /**
   * 恢复运行
   */
  public resume(): void {
    if (!this.isPaused) return
    this.isPaused = false
    this.wakeManualTask?.()
    this.notify()
    void this.triggerNextSlice()
  }

  private async waitUntilResumed(generation: number): Promise<void> {
    while (this.isPaused && generation === this.sourceGeneration) {
      await new Promise<void>(resolve => { this.wakeManualTask = resolve })
      if (generation === this.sourceGeneration) this.wakeManualTask = undefined
    }
  }

  private enqueue(task: (generation: number) => Promise<void>): Promise<void> {
    const generation = this.sourceGeneration
    const next = this.work.then(() => {
      if (generation === this.sourceGeneration) return task(generation)
    })
    this.work = next.catch(() => {})
    return next
  }

  /**
   * 切换相册源时丢弃所有仅属于旧照片命名空间的运行态。
   * sourceGeneration 用于让已经开始的异步识别任务在回写前自动失效。
   */
  public resetForSourceChange(): void {
    this.sourceGeneration++
    this.wakeManualTask?.()
    this.wakeManualTask = undefined
    this.work = Promise.resolve()
    this.preparingPhotos = null
    this.manualTask = null
    this.isRunningLoop = false
    this.photos = []
    this.processedCount = 0
    this.totalCount = 0
    this.facesFoundCount = 0
    this.currentPhotoName = ''
    this.catalog.clear()
    this.unreadable.clear()
    this.status = 'uninitialized'

    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }

    this.notify()
  }

  public async setPhotos(photos: PhotoItem[]): Promise<void> {
    const generation = this.sourceGeneration
    // 快速幂等检查：若照片列表相同（ID一致），仅更新引用，避免重复触发计算与循环
    if (
      !this.preparingPhotos && this.photos.length === photos.length &&
      photos.length > 0 &&
      this.photos.every((p, i) => p.id === photos[i].id) &&
      this.status !== 'uninitialized'
    ) {
      this.photos = photos
      return
    }

    this.preparingPhotos = photos
    const task = this.enqueue(async () => {
      if (this.preparingPhotos === photos) await this.preparePhotos(photos, generation)
    })
    this.notify()
    try {
      await task
    } catch (err) {
      if (generation !== this.sourceGeneration) return
      console.warn('[IdleCluster] 读取人脸索引失败:', err)
      this.status = 'error'
    } finally {
      if (generation === this.sourceGeneration && this.preparingPhotos === photos) {
        this.preparingPhotos = null
        this.notify()
      }
    }
  }

  private async preparePhotos(photos: PhotoItem[], generation: number): Promise<void> {
    this.photos = photos
    this.totalCount = photos.length


    if (photos.length === 0) {
      this.status = 'completed'
      this.processedCount = 0
      this.notify()
      return
    }

    // 快速拉取当前已有缓存的分析进度与已发现面孔数
    const analyzedSet = await getAnalyzedPhotoIdSet()
    if (generation !== this.sourceGeneration) return
    let count = 0
    for (const p of photos) {
      if (analyzedSet.has(p.id)) count++
    }
    this.processedCount = count

    // 同步人脸特征面孔数
    const records = await getAllCachedFaceRecords()
    if (generation !== this.sourceGeneration) return
    const currentPhotoIdSet = new Set(photos.map((p) => p.id))
    const validRecords = records.filter((r) => currentPhotoIdSet.has(r.photoId))
    this.catalog = faceCatalog(validRecords)
    this.facesFoundCount = validRecords.length

    if (this.processedCount >= this.totalCount) {
      const existingPeople = getStoredPeople()
      // Reconcile descriptors saved just before shutdown. Legacy photo-only groups need explicit migration.
      if (existingPeople.some(p => p.grouping) ||
          !existingPeople.some(p => p.photoIds.some(id => currentPhotoIdSet.has(id)))) {
        this.groupCachedRows(validRecords)
      }
      this.status = 'completed'
    } else {
      const ready = await isFaceModelReady()
      if (generation !== this.sourceGeneration) return
      this.status = ready ? 'idle' : 'no_model'
    }
    this.notify()

    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
    }

    // 延迟 5 秒后尝试第一次空闲切片
    this.idleTimer = setTimeout(() => {
      if (generation === this.sourceGeneration) void this.triggerNextSlice()
    }, 5000)
  }

  /**
   * 触发一次单张照片分析切片
   */
  public async triggerNextSlice(): Promise<void> {
    if (this.isRunningLoop || this.manualTask || this.preparingPhotos) return
    if (!this.enabled || this.isPaused) return
    if (this.photos.length === 0 || this.status === 'completed') return

    const generation = this.sourceGeneration

    this.isRunningLoop = true
    try {
      await this.enqueue(async () => {
        if (!this.enabled || this.isPaused || this.manualTask) return
        const modelReady = await isFaceModelReady()
        if (generation !== this.sourceGeneration) return
        if (!modelReady) {
          this.status = 'no_model'
          this.notify()
          return
        }
        if (!this.enabled || this.isPaused) return
        // The model may have become available since the album was opened.
        this.status = 'idle'
        this.notify()
        await this.runIdleSlice()
      })
    } catch (err) {
      if (generation !== this.sourceGeneration) return
      console.warn('[IdleCluster] 空闲人脸扫描失败:', err)
      this.status = 'error'
      this.notify()
    } finally {
      if (generation === this.sourceGeneration) this.isRunningLoop = false
    }
  }

  private async analyzePhoto(photo:PhotoItem, generation:number):Promise<void> {
    let faces:Awaited<ReturnType<typeof detectFacesInImage>>
    try {
      const source=await faceImageSource(photo)
      if (generation!==this.sourceGeneration) return
      if (!source) throw Error('照片暂时无法读取')
      faces=await detectFacesInImage(source,()=>faceImagePreview(photo))
    } catch {
      // A temporary SMB/decoder failure is not evidence that the image contains no faces.
      if (generation===this.sourceGeneration) this.unreadable.add(photo.id)
      return
    }
    if (generation!==this.sourceGeneration) return
    await savePhotoFaces(photo.id, faces)
    if (generation!==this.sourceGeneration) return
    this.unreadable.delete(photo.id)
    const rows=faces.map((f,faceIndex)=>({photoId:photo.id,faceIndex,descriptor:f.descriptor,score:f.score}))
    this.catalog.set(photo.id,rows)
    this.facesFoundCount+=rows.length
    if (rows.length) {
      // Do not attach new 512-d faces onto un-migrated legacy 128-d auto clusters;
      // finishClustering() will wipe old auto clusters and rebuild cleanly with 512-d graph clustering.
      const upgraded = localStorage.getItem(STORAGE_KEY_CLUSTER_ENGINE) === CURRENT_CLUSTER_ENGINE
      if (upgraded) {
        const updated=groupPhotoFaces(rows,getStoredPeople(),this.catalog,false)
        if(updated.changed) {saveAllPeople(updated.people);this.onPeopleUpdatedCallback?.(updated.people)}
      }
    }
  }

  /**
   * 执行单个空闲切片流水线（增量模式）
   */
  private async runIdleSlice(): Promise<void> {
    const generation = this.sourceGeneration

    // 获取已处理过的 photoId 集合
    const analyzedSet = await getAnalyzedPhotoIdSet()
    if (generation !== this.sourceGeneration) return
    const pendingPhotos = this.photos.filter((p) => !analyzedSet.has(p.id) && !this.unreadable.has(p.id))

    if (pendingPhotos.length === 0) {
      this.processedCount = this.photos.length
      await this.finishClustering(generation)
      return
    }

    // 确保深度离线模型已装载
    await loadFaceApiModels()
    if (generation !== this.sourceGeneration || !this.enabled || this.isPaused) return

    this.status = 'analyzing'
    this.lastProcessedTime = Date.now()

    // 取 1 张待检测照片（单切片极轻量原则）
    const targetPhoto = pendingPhotos[0]
    this.currentPhotoName = targetPhoto.name
    this.notify()

    await this.analyzePhoto(targetPhoto,generation)
    if (generation !== this.sourceGeneration) return
    this.processedCount++
    this.lastProcessedTime = Date.now()

    if (this.processedCount >= this.totalCount) {
      await this.finishClustering(generation)
      return
    }

    this.status = 'idle'
    this.notify()

    // 若用户正在连续交互，主动让出主线程退避；若完全静止，温和让出 1200ms 让 CPU 与内存休整，绝不高负载抢占
    const delay = this.isUserInteracting ? DEBOUNCE_IDLE_MS : 1200
    setTimeout(() => {
      if (generation === this.sourceGeneration && !this.isUserInteracting && !this.isPaused && this.enabled) {
        this.triggerNextSlice()
      }
    }, delay)
  }

  private async finishClustering(generation: number): Promise<void> {
    this.status = 'analyzing'
    this.notify()
    await this.runInitialClustering(generation, false)
    if (generation !== this.sourceGeneration) return
    this.status = 'completed'
    this.currentPhotoName = ''
    this.notify()
  }

  public async runInitialClustering(generation=this.sourceGeneration,rebuild=false):Promise<void> {
    const records=await getAllCachedFaceRecords()
    if (generation!==this.sourceGeneration) return
    const current=new Set(this.photos.map(p=>p.id))
    const rows=records.filter(r=>current.has(r.photoId))
    this.catalog=faceCatalog(rows)
    this.groupCachedRows(rows,rebuild)
  }

  private groupCachedRows(rows:PhotoFaceRecord[], rebuild=false):void {
    if (!rows.some(usableFace)) {
      if (rebuild) throw new Error('缓存中没有可用于分组的人脸，现有分组保持不变。')
      return
    }
    const previous=getStoredPeople()
    const needsUpgrade = localStorage.getItem(STORAGE_KEY_CLUSTER_ENGINE) !== CURRENT_CLUSTER_ENGINE
    const effectiveRebuild = rebuild || (needsUpgrade && previous.some(p => p.grouping === 'auto' || (!p.grouping && /^人物\s*\d+$/.test(p.name))))
    // A full cache read also recovers unassigned faces after an interrupted scan.
    let retained=previous
    if (effectiveRebuild) {
      const legacy = previous.filter(p=>!p.grouping)
      if (legacy.length && (rebuild || getPeopleArchiveSourceKey())) {
        archiveLegacyPeople(legacy)
      }
      retained=previous.filter(p=>p.grouping==='manual' || !p.grouping && (!/^人物\s*\d+$/.test(p.name) || !p.photoIds.length))
        .map(p=>p.grouping?p:{...p,grouping:'manual' as const})
    }
    const result=groupPhotoFaces(rows,retained,this.catalog,true)
    localStorage.setItem(STORAGE_KEY_CLUSTER_ENGINE, CURRENT_CLUSTER_ENGINE)
    if (result.changed || effectiveRebuild) {
      saveAllPeople(result.people)
      this.onPeopleUpdatedCallback?.(result.people)
    }
  }

  public resetAndReclusterAll(onProgress?: (p: number, t: number) => void): Promise<void> {
    return this.startManualTask('regroup', onProgress)
  }

  public clearAutoAndRescanAll(onProgress?: (p: number, t: number) => void): Promise<void> {
    return this.startManualTask('fresh-rescan', onProgress)
  }

  public forceRunAll(onProgress?: (p: number, t: number) => void): Promise<void> {
    return this.startManualTask('incremental', onProgress)
  }

  public retryLegacyEmptyPhotos(): Promise<void> {
    return this.startManualTask('legacy-empty')
  }

  private startManualTask(mode: 'regroup' | 'incremental' | 'legacy-empty' | 'fresh-rescan', onProgress?: (p: number, t: number) => void): Promise<void> {
    if (this.manualTask) return this.manualTask
    if (!(this.preparingPhotos ?? this.photos).length) return Promise.resolve()
    const generation = this.sourceGeneration
    const task = this.enqueue(async () => {
      await this.waitUntilResumed(generation)
      if (generation !== this.sourceGeneration) return
      if (mode === 'regroup') {
        this.status='analyzing'
        this.notify()
        await this.runInitialClustering(generation,true)
        if (generation === this.sourceGeneration) {
          const status = this.processedCount >= this.totalCount ? 'completed' :
            await isFaceModelReady() ? 'idle' : 'no_model'
          if (generation === this.sourceGeneration) this.status = status
        }
        return
      }
      const ready = await isFaceModelReady()
      if (generation !== this.sourceGeneration) return
      if (!ready) {
        this.status = 'no_model'
        throw new Error('离线人脸识别模型尚未下载')
      }
      this.status = 'analyzing'
      this.notify()
      await loadFaceApiModels()
      if (generation !== this.sourceGeneration) return
      if (mode === 'fresh-rescan') {
        const previous = getStoredPeople()
        const legacy = previous.filter((p) => !p.grouping)
        if (legacy.length && getPeopleArchiveSourceKey()) archiveLegacyPeople(legacy)
        const keptManual = previous
          .filter((p) => p.grouping === 'manual' || (!p.grouping && (!/^人物\s*\d+$/.test(p.name) || !p.photoIds.length)))
          .map((p) => (p.grouping ? p : { ...p, grouping: 'manual' as const }))
        saveAllPeople(keptManual)
        this.onPeopleUpdatedCallback?.(keptManual)
        localStorage.removeItem(STORAGE_KEY_CLUSTER_ENGINE)
        await deletePhotoFaces(this.photos.map((p) => p.id))
        if (generation !== this.sourceGeneration) return
        this.catalog.clear()
        this.facesFoundCount = 0
        this.processedCount = 0
        this.notify()
      }
      await this.runFullSpeed(generation, mode === 'legacy-empty', onProgress)
    }).catch(err => {
      if (generation !== this.sourceGeneration) return
      if (this.status !== 'no_model') this.status = 'error'
      throw err
    }).finally(() => {
      if (generation === this.sourceGeneration) {
        this.manualTask = null
        this.notify()
      }
    })
    this.manualTask = task
    this.notify()
    return task
  }

  /**
   * 用户点击“立即全速聚类”：跳过空闲避让，增量全速跑完剩余照片
   */
  private async runFullSpeed(generation: number, retryOld: boolean, onProgress?: (p: number, t: number) => void): Promise<void> {
    const unreadable = new Set(this.unreadable)
    this.unreadable.clear()

    const analyzedSet = await getAnalyzedPhotoIdSet()
    const retry = retryOld ? await getLegacyEmptyPhotoIds() : new Set<string>()
    if (generation !== this.sourceGeneration) return
    const pendingPhotos = this.photos.filter((p) => !analyzedSet.has(p.id) || retry.has(p.id) || unreadable.has(p.id))

    // 准确初始化当前已处理的照片数
    this.processedCount = this.photos.length - pendingPhotos.length
    this.notify()


    for (let i = 0; i < pendingPhotos.length; i++) {
      await this.waitUntilResumed(generation)
      if (generation !== this.sourceGeneration) return
      const p = pendingPhotos[i]
      this.currentPhotoName = p.name
      onProgress?.(i, pendingPhotos.length)
      this.notify()

      await this.analyzePhoto(p,generation)
      if (generation !== this.sourceGeneration) return
      this.processedCount++
      await new Promise((r) => setTimeout(r, 20)) // 极短让出保持 UI 响应
    }

    if (generation === this.sourceGeneration) await this.finishClustering(generation)
  }
}
