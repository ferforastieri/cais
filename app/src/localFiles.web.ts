import { desktopInvoke, isWindowsDesktop } from './desktop'
import { sanitizeName } from './format'
import type { LocalEntry, LocalFolder } from './localFiles.types'

type DesktopEntry = { name: string; path: string; directory: boolean; size: number }
export const localStorageLabel = isWindowsDesktop ? 'Este computador' : null

async function list(path?: string): Promise<LocalEntry[]> {
  const entries = await desktopInvoke<DesktopEntry[]>('list_local', { path })
  return entries.map((entry) => entry.directory
    ? { id: entry.path, name: entry.name, folder: () => list(entry.path) }
    : {
      id: entry.path,
      name: entry.name,
      size: entry.size,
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
  return isWindowsDesktop ? { name: 'Este computador', load: () => list() } : null
}
