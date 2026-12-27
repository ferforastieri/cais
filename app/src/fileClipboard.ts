import type { Entry } from './api'

/** Itens copiados dentro do Cais para colar em outra pasta (estilo gerenciador de arquivos). */
export type FileClipboardItem = {
  root: string
  path: string
  name: string
  kind: Entry['kind']
}

let current: FileClipboardItem[] = []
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

export function getFileClipboardItems(): FileClipboardItem[] {
  return current
}

export function setFileClipboardItems(items: FileClipboardItem[]): void {
  current = items
  notify()
}

export function subscribeFileClipboard(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
