import { FilesetResolver, UniversalEmbedder } from '@mediapipe/tasks-retrieval'

let engine: Promise<UniversalEmbedder> | undefined
async function load() {
  const root = new URL('/album-assets/', self.location.href).href
  const wasm = await FilesetResolver.forRetrievalTasks(root.slice(0, -1))
  const response = await fetch(root + 'visual.litertlm')
  if (!response.ok) throw Error('搜图模型未就绪，请在「应用设置 → 相册模型」继续下载或导入离线包')
  const modelAssetBuffer = new Uint8Array(await response.arrayBuffer())
  return UniversalEmbedder.createFromOptions(wasm, {
    baseOptions: { modelAssetBuffer, delegate: 'CPU' },
    l2Normalize: true
  })
}

// Serialize calls into the WASM runtime. The UI dispatches one background photo at a time.
let chain = Promise.resolve()
self.onmessage = ({ data: { id, input } }) => {
  const loading = (engine ??= load())
  chain = chain.then(async () => {
    try {
      const model = await loading
      const output = typeof input === 'string' ? await model.embedText(input) : await model.embedImage(input)
      const vector = output.embeddings[0].floatEmbedding
      if (!vector?.length || !vector.every(Number.isFinite)) throw Error('特征提取失败')
      self.postMessage({ id, vector: new Float32Array(vector) })
    } catch (err) {
      if (loading === engine) engine = undefined
      self.postMessage({ id, error: String(err) })
    }
  })
}
