import type { Entry } from './api'

/** Item copiado dentro do Cais para colar em outra pasta (estilo gerenciador de arquivos). */
export type FileClipboardItem = {
  root: string
  path: string
  name: string
  kind: Entry['kind']
}

let current: FileClipboardItem | null = null
const listeners = new Set<() => void>()

function notify() {
  for (const listener of listeners) {
    try {
      listener()
    } catch {
      // Um listener com erro não impede os outros.
    }
  }
}

export function getFileClipboard(): FileClipboardItem | null {
  return current
}

export function setFileClipboard(item: FileClipboardItem | null): void {
  current = item
  notify()
}

export function subscribeFileClipboard(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
