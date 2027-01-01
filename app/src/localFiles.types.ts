import type { UploadSource } from './api'

export type LocalEntry = { modified_ms?: number | null; id: string; name: string } & (
  | { folder: () => Promise<LocalEntry[]> }
  | { size: number; source: () => UploadSource }
)

export type LocalFolder = { name: string; load: () => Promise<LocalEntry[]>; path?: string }
export type LocalVolume = LocalFolder & { id: string; free: number; total: number }
export type LocalOperation = 'mkdir' | 'rename' | 'copy' | 'move' | 'trash'
