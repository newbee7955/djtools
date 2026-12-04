import { getSDK } from '@doujiao/plugin-sdk'
import type { PhotoItem } from '../types/album'
import { createThumbnail } from './thumbnail-cache'

async function createEngine() {
  const { createWorker } = await import('tesseract.js')
  const root = new URL('/album-assets/', location.href).href
  return createWorker('chi_sim+eng', 1, {
    workerPath: root + 'ocr-worker.js',
    workerBlobURL: false,
    corePath: root + 'tesseract-core-simd-lstm.wasm.js',
    langPath: root.slice(0, -1),
    cacheMethod: 'none',
    errorHandler: (err) => console.warn('本地识字失败', err)
  })
}
let engine: ReturnType<typeof createEngine> | undefined, idle: number
export async function recognize(p: PhotoItem) {
  const source = p.dataUrl || (await getSDK().workspace.readFile(p.relativePath, 'time-album'))
  const image = await createThumbnail(source, 1800)
  window.clearTimeout(idle)
  try {
    const worker = await (engine ??= createEngine())
    const result = await worker.recognize(image)
    return result.data.text.trim()
  } catch (err) {
    void engine?.then((w) => w.terminate()).catch(() => {})
    engine = undefined
    throw err
  } finally {
    idle = window.setTimeout(() => {
      void engine?.then((w) => w.terminate()).catch(() => {})
      engine = undefined
    }, 30000)
  }
}
