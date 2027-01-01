import { desktopInvoke, isWindowsDesktop } from './desktop'
import { sanitizeName } from './format'
import type { LocalEntry, LocalFolder, LocalOperation, LocalVolume } from './localFiles.types'

type DesktopEntry = { name: string; path: string; directory: boolean; modified_ms?: number | null; size: number; free?: number; total?: number }
export const supportsLocalFiles = isWindowsDesktop
export const canAuthorizeLocalFiles = false
export const hasLocalAccess = () => false
export const explainFirstLocalAccess = () => {}
export const requestLocalAccess = async () => {}
export async function mutateLocal(_operation: LocalOperation, _source: string | null, _directory: string, _name: string | null) {
  throw new Error('Gerenciamento local indisponível.')
}

export async function listLocalVolumes(): Promise<LocalVolume[]> {
  if (!isWindowsDesktop) return []
  const entries = await desktopInvoke<DesktopEntry[]>('list_local', {})
  return entries.flatMap((entry) => entry.free == null || !entry.total ? [] : [{
    id: entry.path, name: entry.name, free: entry.free, total: entry.total, load: () => list(entry.path),
  }])
}

export async function list(path?: string): Promise<LocalEntry[]> {
  const entries = await desktopInvoke<DesktopEntry[]>('list_local', { path })
  return entries.map((entry) => entry.directory
    ? { id: entry.path, name: entry.name, modified_ms: entry.modified_ms, folder: () => list(entry.path) }
    : {
      id: entry.path,
      name: entry.name,
      size: entry.size,
      modified_ms: entry.modified_ms,
      source: () => ({
        name: sanitizeName(entry.name),
        size: entry.size,
        type: 'application/octet-stream',
        async slice(start, end) {
          const buffer = await desktopInvoke<ArrayBuffer>('read_local', {
            path: entry.path, offset: start, length: end - start,
          })
          return new Uint8Array(buffer)
        },
      }),
    })
}
export async function openLocalStorage(): Promise<LocalFolder | null> {
  return isWindowsDesktop ? { name: 'Unidades locais', load: () => list() } : null
}
