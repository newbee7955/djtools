export type ModelId = 'vision' | 'ocr'
export interface ModelStatus {
  id: ModelId
  name: string
  ready: boolean
  busy: boolean
  bytes: number
  total: number
  error?: string
}

export async function modelStatus(id: ModelId): Promise<ModelStatus | undefined> {
  try {
    const response = await fetch(new URL('/album-assets/model-status.json', location.href), { cache: 'no-store' })
    if (!response.ok) return
    const list = await response.json() as ModelStatus[]
    return list.find(row => row.id === id)
  } catch { return } // Older hosts package the models and have no status endpoint.
}
