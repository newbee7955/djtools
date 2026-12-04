import { getSDK } from '@doujiao/plugin-sdk'
import type { PhotoItem } from '../types/album'
import { createThumbnail } from './thumbnail-cache'

async function createEngine() {
  const { createWorker } = await import('tesseract.js')
  const root = new URL('/album-assets/', location.href).href
  // Tesseract 7 does not reject its initialization promise on a language
  // download failure. Settle cancellation here before creating the worker.
  // One request prepares both files in the host. Tesseract then reads them
  // locally by language code, including on older hosts with bundled assets.
  const response = await fetch(root + 'chi_sim.traineddata.gz')
  if (!response.ok) throw Error('识字模型未就绪，请在「应用设置 → 相册模型」继续下载或导入离线包')
  await response.body?.cancel()
  return new Promise<Awaited<ReturnType<typeof createWorker>>>((resolve, reject) => {
    createWorker('chi_sim+eng', 1, {
      workerPath: root + 'ocr-worker.js',
      workerBlobURL: false,
      corePath: root + 'tesseract-core-simd-lstm.wasm.js',
      langPath: root.slice(0, -1),
      cacheMethod: 'none',
      errorHandler: reject
    }).then(resolve, reject)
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
