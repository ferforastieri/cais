import { desktopInvoke, isWindowsDesktop } from './desktop'
import { list } from './localFiles.web'
import type { Folder, Item } from './backup'
import { mediaExtension } from './backupIndex'

type Directory = {
  name: string
  values(): AsyncIterable<Directory | FileSystemFileHandle>
  resolve(other: Directory): Promise<string[] | null>
}
const pick = (window as Window & { showDirectoryPicker?: () => Promise<Directory> })
  .showDirectoryPicker
export const supported = isWindowsDesktop || Boolean(pick && window.indexedDB)
async function handle(key: string, folder?: Directory) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('cais-folders', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('folders')
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  try {
    return await new Promise<Directory>((resolve, reject) => {
      const tx = db.transaction('folders', folder ? 'readwrite' : 'readonly')
      const store = tx.objectStore('folders')
      const req = folder ? store.put(folder, key) : store.get(key)
      tx.oncomplete = () => resolve(req.result)
      tx.onabort = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}
export async function chooseFolders(scope: string): Promise<Folder[]> {
  if (isWindowsDesktop) {
    const path = await desktopInvoke<string | null>('choose_backup_folder', {})
    return path ? [{ id: path, name: path }] : []
  }
  if (!pick) return []
  const dir = await pick.call(window)
  const id = crypto.randomUUID()
  await handle(scope + id, dir)
  return [{ id, name: dir.name }]
}
type Report = (name: string, error: unknown) => void
async function* desktop(path: string, report: Report): AsyncGenerator<Item> {
  for (const entry of await list(path)) {
    if ('folder' in entry) {
      try {
        yield* desktop(entry.id, report)
      } catch (e) {
        report(entry.id, e)
      }
    } else
      yield {
        id: entry.id,
        name: entry.name,
        modified: entry.modified_ms ?? 0,
        size: entry.size,
        open: async () => entry.source(),
      }
  }
}
async function* browser(dir: Directory, path: string, report: Report): AsyncGenerator<Item> {
  for await (const entry of dir.values()) {
    const id = path + '/' + entry.name
    if ('getFile' in entry) {
      if (!mediaExtension(entry.name)) continue
      let file: File
      try {
        file = await entry.getFile()
      } catch (error) {
        if (error instanceof Error && error.name === 'NotAllowedError') throw error
        yield {
          id,
          name: entry.name,
          modified: 0,
          open: async () => {
            throw error
          },
        }
        continue
      }
      yield {
        id,
        name: file.name,
        blob: file,
        modified: file.lastModified,
        size: file.size,
        open: async () => ({
          name: file.name,
          type: file.type,
          size: file.size,
          slice: async (a, b) => file.slice(a, b),
        }),
      }
    } else {
      try {
        yield* browser(entry, id, report)
      } catch (error) {
        report(id, error)
      }
    }
  }
}
export async function* files(
  folder: Folder,
  scope: string,
  folders: Folder[],
  report: Report,
  _since = 0,
): AsyncGenerator<Item> {
  if (isWindowsDesktop) yield* desktop(folder.id, report)
  else {
    const dir = await handle(scope + folder.id)
    for (const other of folders) {
      if (other.id === folder.id) continue
      const relative = await (await handle(scope + other.id)).resolve(dir)
      if (relative && (relative.length || other.id < folder.id)) return
    }
    yield* browser(dir, folder.id, report)
  }
}
type DirectoryObserver = {
  observe(dir: Directory, opts: { recursive: boolean }): Promise<void>
  disconnect(): void
}
export function watchGallery(run: () => void, scope: string, folders: Folder[]) {
  const Observer = (
    window as Window & { FileSystemObserver?: new (notify: () => void) => DirectoryObserver }
  ).FileSystemObserver
  if (!Observer || isWindowsDesktop) return () => {}
  let timer: ReturnType<typeof setTimeout>
  let live = true
  const observer = new Observer(() => {
    if (live) {
      clearTimeout(timer)
      timer = setTimeout(run, 1500)
    }
  })
  for (const folder of folders)
    void handle(scope + folder.id)
      .then((dir) => (live ? observer.observe(dir, { recursive: true }) : undefined))
      .catch(() => {
        /* Reconciliação por foco continua disponível. */
      })
  return () => {
    live = false
    clearTimeout(timer)
    observer.disconnect()
  }
}
export function galleryChanged() {
  return false
}

export function setGalleryActive(_active: boolean) {}
