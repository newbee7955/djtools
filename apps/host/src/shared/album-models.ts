export type AlbumGroup = 'vision' | 'ocr'
export interface AlbumModelStatus {
  id: AlbumGroup
  name: string
  total: number
  bytes: number
  ready: boolean
  busy: boolean
  error?: string
}
export interface AlbumModelAPI {
  albumModelStatus(): Promise<AlbumModelStatus[]>
  albumModelAction(action: 'download' | 'pause' | 'remove' | 'verify', id: AlbumGroup): Promise<void>
  albumModelImport(): Promise<boolean>
}
