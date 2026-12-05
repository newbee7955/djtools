import React, { useState, useEffect } from 'react'
import {
  isFaceModelReady,
  downloadFaceModels,
  clearFaceModelCache,
  TOTAL_MODEL_BYTES
} from '../lib/face-model-storage'
import { PhotoItem } from '../types/album'
import { IdleClusterService, IdleClusterState } from '../lib/idle-cluster-service'

interface FaceModelModalProps {
  photos: PhotoItem[]
  idleState: IdleClusterState
  scanIncomplete?: boolean
  onClose: () => void
  onToast: (msg: string) => void
}

export const FaceModelModal: React.FC<FaceModelModalProps> = ({
  photos,
  idleState,
  scanIncomplete,
  onClose,
  onToast
}) => {
  const [isReady, setIsReady] = useState<boolean | null>(null)
  const [isDownloading, setIsDownloading] = useState(false)
  const [downloadProgress, setDownloadProgress] = useState<{
    loadedBytes: number
    totalBytes: number
    percentage: number
    currentFileName: string
  } | null>(null)

  const isClustering = idleState.isForceRunning
  const percent = Math.min(100, Math.round(100 * idleState.processedCount / Math.max(1, idleState.totalCount)))

  // Check initial ready state
  useEffect(() => {
    isFaceModelReady().then(setIsReady)
  }, [])

  // Handle download
  const handleStartDownload = async () => {
    setIsDownloading(true)
    setDownloadProgress({
      loadedBytes: 0,
      totalBytes: TOTAL_MODEL_BYTES,
      percentage: 0,
      currentFileName: '正在连接模型镜像源...'
    })

    try {
      await downloadFaceModels((info) => {
        setDownloadProgress(info)
      })
      setIsReady(true)
      void IdleClusterService.getInstance().triggerNextSlice()
      setIsDownloading(false)
      setDownloadProgress(null)
      onToast('✨ 端侧离线人脸识别模型下载成功，已就绪！')
    } catch (err: any) {
      console.error('Download error:', err)
      setIsDownloading(false)
      setDownloadProgress(null)
      alert(err.message || '模型下载失败，请检查网络后重试')
    }
  }

  // Handle clear cache
  const handleClearCache = async () => {
    if (window.confirm(`确定要清除本地缓存的人脸识别模型吗？（将释放约 ${formatMB(TOTAL_MODEL_BYTES)} MB 存储空间）`)) {
      await clearFaceModelCache()
      setIsReady(false)
      onToast('已清除离线模型缓存')
    }
  }

  // Handle automatic face clustering
  const handleStartClustering = async () => {
    if (photos.length === 0) {
      alert('当前相册没有照片可供聚类')
      return
    }

    const service = IdleClusterService.getInstance()
    try {
      await service.forceRunAll()
      if (service.getState().status !== 'completed') return
      onToast(`人脸聚类完成，识别到 ${service.getState().facesFoundCount} 处面孔`)
      onClose()
    } catch (err: any) {
      alert(err?.message || '人脸聚类失败')
    }
  }

  const formatMB = (bytes: number) => (bytes / (1024 * 1024)).toFixed(1)

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4 select-none">
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl max-w-lg w-full p-6 shadow-2xl space-y-5 text-slate-900 dark:text-white animate-in fade-in zoom-in-95 duration-150">
        {/* Header */}
        <div className="flex items-start justify-between">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-indigo-500/15 text-indigo-600 dark:text-indigo-400 flex items-center justify-center text-2xl shadow-xs">
              🤖
            </div>
            <div>
              <h3 className="text-base font-bold text-slate-900 dark:text-white">
                端侧离线人脸识别与聚类模型
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                InsightFace SCRFD + ArcFace 512 维特征 • 图聚类人物归整
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            disabled={isDownloading}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-800 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 text-xs transition-colors disabled:opacity-40"
          >
            ✕
          </button>
        </div>

        {/* Privacy & Architecture Note */}
        <div className="p-3.5 rounded-xl bg-indigo-500/10 border border-indigo-500/20 text-xs space-y-1.5 text-slate-700 dark:text-slate-300">
          <div className="font-semibold text-indigo-700 dark:text-white flex items-center gap-1.5">
            <span>🔒</span>
            <span>100% 本地离线运行与隐私承诺</span>
          </div>
          <p>
            模型文件仅需从官方镜像下载一次（约 {formatMB(TOTAL_MODEL_BYTES)} MB），将永久缓存在您的本地浏览器 IndexedDB 数据库中。
          </p>
          <p>
            模型加载后所有面孔提取、特征相似度比对均在您的设备内完成，<strong>绝无任何照片、面部数据外流</strong>。
          </p>
        </div>

        {/* Status Card & Action Area */}
        {isReady === null ? (
          <div className="py-6 flex flex-col items-center justify-center gap-2 text-slate-400">
            <div className="w-6 h-6 border-2 border-indigo-500 border-t-transparent rounded-full animate-spin" />
            <span className="text-xs">正在检查本地模型缓存...</span>
          </div>
        ) : isClustering ? (
          /* Clustering in progress */
          <div className="space-y-4 py-2">
            <div className="flex items-center justify-between text-xs gap-2">
              <span className="font-semibold text-slate-900 dark:text-white flex items-center gap-2 min-w-0 truncate">
                <div className="w-3.5 h-3.5 border-2 border-indigo-500 border-t-transparent rounded-full animate-spin shrink-0" />
                <span className="truncate">{idleState.currentPhotoName || '正在全自动扫描并聚类人脸...'}</span>
              </span>
              <span className="text-slate-500 dark:text-slate-400 font-mono shrink-0">
                {idleState.processedCount} / {idleState.totalCount} 张
              </span>
            </div>

            <div className="h-2.5 w-full bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-full overflow-hidden">
              <div
                className="h-full bg-indigo-500 transition-all duration-150 rounded-full"
                style={{
                  width: `${percent}%`
                }}
              />
            </div>

            <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
              <span>已检测到人脸: <strong className="text-indigo-600 dark:text-indigo-400">{idleState.facesFoundCount}</strong> 处</span>
              <span>
                {percent}%
              </span>
            </div>
          </div>
        ) : isDownloading ? (
          /* Downloading in progress */
          <div className="space-y-4 py-2">
            <div className="flex items-center justify-between text-xs">
              <span className="font-semibold text-slate-900 dark:text-white">
                正在下载模型权重包: {downloadProgress?.percentage}%
              </span>
              <span className="text-slate-500 dark:text-slate-400 font-mono">
                {formatMB(downloadProgress?.loadedBytes || 0)} MB / {formatMB(downloadProgress?.totalBytes || 0)} MB
              </span>
            </div>

            <div className="h-2 w-full bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 rounded-full overflow-hidden">
              <div
                className="h-full bg-indigo-500 transition-all duration-300"
                style={{ width: `${downloadProgress?.percentage || 0}%` }}
              />
            </div>

            <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate font-mono">
              当前文件: {downloadProgress?.currentFileName}
            </p>
          </div>
        ) : isReady ? (
          /* Model is ready */
          <div className="space-y-4">
            <div className="p-3.5 rounded-xl bg-emerald-500/10 border border-emerald-500/25 flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <span className="text-xl">✅</span>
                <div>
                  <h4 className="text-xs font-bold text-emerald-600 dark:text-emerald-400">
                    离线人脸识别模型已就绪
                  </h4>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                    已保存在本地数据库中（{formatMB(TOTAL_MODEL_BYTES)} MB），随时可离线使用
                  </p>
                </div>
              </div>
              <button
                onClick={handleClearCache}
                className="px-2.5 py-1 rounded-lg text-xs album-danger-link transition-colors"
                title="删除已下载的模型文件以释放存储空间"
              >
                清除缓存
              </button>
            </div>

            <div className="flex items-center gap-3 pt-2">
              <button
                onClick={handleStartClustering}
                disabled={scanIncomplete}
                className="flex-1 py-2.5 rounded-xl bg-primary text-primary-foreground text-xs font-bold shadow-md flex items-center justify-center gap-2 transition-all active:scale-98"
              >
                <span>⚡</span>
                <span>启动全自动人脸聚类 ({photos.length} 张照片)</span>
              </button>
            </div>
          </div>
        ) : (
          /* Not downloaded */
          <div className="space-y-4">
            <div className="p-4 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs space-y-2">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-slate-900 dark:text-white">包含模型组件：</span>
                <span className="text-slate-500 dark:text-slate-400 font-mono">共 {formatMB(TOTAL_MODEL_BYTES)} MB</span>
              </div>
              <ul className="space-y-1 text-slate-600 dark:text-slate-400 text-[11px] list-disc list-inside">
                <li>InsightFace SCRFD (det_500m)：高精度人脸检测与 5 点对齐（约 2.4 MB）</li>
                <li>InsightFace ArcFace (w600k_mbf)：512 维深度人脸特征提取（约 13.0 MB）</li>
                <li>余弦图聚类引擎：自动聚合多角度/多光线同一人物，避免重复分裂</li>
              </ul>
            </div>

            <button
              onClick={handleStartDownload}
              className="w-full py-2.5 rounded-xl bg-primary text-primary-foreground text-xs font-bold shadow-md flex items-center justify-center gap-2 transition-all active:scale-98"
            >
              <span>⬇️</span>
              <span>立即下载离线模型 (约 {formatMB(TOTAL_MODEL_BYTES)} MB)</span>
            </button>
          </div>
        )}

        {/* Footer */}
        <div className="pt-2 border-t border-slate-200 dark:border-slate-800 flex items-center justify-end">
          <button
            onClick={onClose}
            disabled={isDownloading}
            className="px-4 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 album-secondary text-xs font-medium transition-colors disabled:opacity-40"
          >
            关闭
          </button>
        </div>
      </div>
    </div>
  )
}
