let db: Promise<IDBDatabase> | undefined
async function store(mode: IDBTransactionMode) {
  db ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('time_album_discovery', 1)
    req.onupgradeneeded = () => req.result.createObjectStore('features')
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  return (await db).transaction('features', mode).objectStore('features')
}

export async function readFeatures<T>(scope: string): Promise<Map<string, T>> {
  const s = await store('readonly')
  const req = s.getAll(IDBKeyRange.bound([scope], [scope, []]))
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(new Map(req.result.map((r) => [r.key, r.value])))
    req.onerror = () => reject(req.error)
  })
}

export async function persist(scope: string, key: string, value: unknown) {
  const s = await store('readwrite')
  if (value === undefined) s.delete([scope, key])
  else s.put({ key, value }, [scope, key])
  return new Promise<void>((resolve, reject) => {
    s.transaction.oncomplete = () => resolve()
    s.transaction.onabort = () => reject(s.transaction.error)
  })
}

let worker: Worker | undefined
let idleTimer: number
let seq = 0
const requests = new Map<number, { resolve: (v: Float32Array) => void; reject: (e: Error) => void }>()
export function stopModel() {
  window.clearTimeout(idleTimer)
  worker?.terminate()
  worker = undefined
  for (const req of requests.values()) req.reject(Error('模型已停止'))
  requests.clear()
}
export async function embed(input: string | Uint8Array): Promise<Float32Array> {
  window.clearTimeout(idleTimer)
  if (!worker) {
    worker = new Worker(new URL('./visual.worker.ts', import.meta.url))
    worker.onmessage = ({ data }) => {
      const req = requests.get(data.id)
      requests.delete(data.id)
      if (!requests.size) idleTimer = window.setTimeout(stopModel, 60000)
      if (data.error) req?.reject(Error(data.error))
      else req?.resolve(data.vector)
    }
    worker.onerror = () => stopModel()
  }
  return new Promise((resolve, reject) => {
    const id = ++seq
    requests.set(id, { resolve, reject })
    worker!.postMessage({ id, input })
  })
}

export async function imageBytes(src: string) {
  const res = await fetch(src)
  if (!res.ok) throw Error('无法读取图片')
  return new Uint8Array(await res.arrayBuffer())
}
