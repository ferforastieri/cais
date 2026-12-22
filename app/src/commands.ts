export type FilesCommand =
  | 'new-folder'
  | 'new-text'
  | 'upload'
  | 'camera'
  | 'search'
  | 'path'
  | 'refresh'
  | 'copy'
  | 'move'
  | 'rename'
  | 'delete'

export type OpenTarget = {
  root: string
  item: {
    path: string
    name: string
    display_name: string
    unsafe_name: boolean
    kind: 'file' | 'directory' | 'symlink' | 'other'
    size: number
    modified_ms: number | null
  }
}

type Listener = (command: FilesCommand) => void
type OpenListener = (target: OpenTarget) => void
const listeners = new Set<Listener>()
const openListeners = new Set<OpenListener>()

export function emitFilesCommand(command: FilesCommand): void {
  for (const listener of listeners) {
    try {
      listener(command)
    } catch {
      // Um listener com erro não impede os outros.
    }
  }
}

export function subscribeFilesCommands(listener: Listener): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function emitOpenTarget(target: OpenTarget): void {
  for (const listener of openListeners) {
    try {
      listener(target)
    } catch {
      // Um listener com erro não impede os outros.
    }
  }
}

export function subscribeOpenTarget(listener: OpenListener): () => void {
  openListeners.add(listener)
  return () => openListeners.delete(listener)
}
