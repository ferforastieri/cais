import { Platform } from 'react-native'

export const TREE_DRAG_MIME = 'application/x-cais-tree-file'

export type TreeFileDragPayload = {
  root: string
  path: string
  name: string
  size: number
}

/** Torna uma linha da árvore arrastável no navegador com o caminho do arquivo. */
export function attachTreeDragSource(
  element: unknown,
  payload: TreeFileDragPayload,
): () => void {
  if (Platform.OS !== 'web' || !element) return () => {}
  const node = element as HTMLElement
  if (typeof node.addEventListener !== 'function') return () => {}
  node.setAttribute('draggable', 'true')
  node.style.cursor = 'grab'
  const onDragStart = (event: Event) => {
    const drag = event as DragEvent
    if (!drag.dataTransfer) return
    drag.dataTransfer.effectAllowed = 'copy'
    drag.dataTransfer.setData(TREE_DRAG_MIME, JSON.stringify(payload))
    drag.dataTransfer.setData('text/plain', payload.name)
  }
  node.addEventListener('dragstart', onDragStart)
  return () => {
    node.removeEventListener('dragstart', onDragStart)
    node.removeAttribute('draggable')
  }
}

function payloadFromEvent(event: DragEvent): TreeFileDragPayload | null {
  const raw = event.dataTransfer?.getData(TREE_DRAG_MIME)
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<TreeFileDragPayload>
    if (
      typeof parsed.root !== 'string' ||
      typeof parsed.path !== 'string' ||
      typeof parsed.name !== 'string'
    ) {
      return null
    }
    return {
      root: parsed.root,
      path: parsed.path,
      name: parsed.name,
      size: typeof parsed.size === 'number' ? parsed.size : 0,
    }
  } catch {
    return null
  }
}

/** Aceita o arraste de um arquivo da árvore lateral em um painel no navegador. */
export function attachTreeDropTarget(
  element: unknown,
  handlers: {
    onActiveChange: (active: boolean) => void
    onDrop: (payload: TreeFileDragPayload) => void
  },
): () => void {
  if (Platform.OS !== 'web' || !element) return () => {}
  const node = element as HTMLElement
  if (typeof node.addEventListener !== 'function') return () => {}
  let depth = 0
  const doc = node.ownerDocument
  const view = doc?.defaultView ?? null
  const hasPayload = (event: DragEvent) =>
    Array.from(event.dataTransfer?.types ?? []).includes(TREE_DRAG_MIME)
  const clear = () => {
    depth = 0
    handlers.onActiveChange(false)
  }
  const onDragEnter = (event: Event) => {
    const drag = event as DragEvent
    if (!hasPayload(drag)) return
    drag.preventDefault()
    depth += 1
    handlers.onActiveChange(true)
  }
  const onDragOver = (event: Event) => {
    const drag = event as DragEvent
    if (!hasPayload(drag)) return
    drag.preventDefault()
    if (drag.dataTransfer) drag.dataTransfer.dropEffect = 'copy'
  }
  const onDragLeave = (event: Event) => {
    const drag = event as DragEvent
    if (!hasPayload(drag)) return
    depth = Math.max(0, depth - 1)
    if (depth === 0) handlers.onActiveChange(false)
  }
  const onDrop = (event: Event) => {
    const drag = event as DragEvent
    if (!hasPayload(drag)) return
    drag.preventDefault()
    clear()
    const payload = payloadFromEvent(drag)
    if (payload) handlers.onDrop(payload)
  }
  // Evita que soltar fora do painel abra o nome do arquivo como texto no navegador.
  const onDocumentOver = (event: Event) => {
    const drag = event as DragEvent
    if (hasPayload(drag)) drag.preventDefault()
  }
  const onDocumentDrop = (event: Event) => {
    const drag = event as DragEvent
    if (hasPayload(drag)) {
      drag.preventDefault()
      clear()
    }
  }
  const onDocumentDragEnd = () => clear()
  node.addEventListener('dragenter', onDragEnter)
  node.addEventListener('dragover', onDragOver)
  node.addEventListener('dragleave', onDragLeave)
  node.addEventListener('drop', onDrop)
  doc?.addEventListener('dragover', onDocumentOver)
  doc?.addEventListener('drop', onDocumentDrop)
  view?.addEventListener('dragend', onDocumentDragEnd)
  return () => {
    node.removeEventListener('dragenter', onDragEnter)
    node.removeEventListener('dragover', onDragOver)
    node.removeEventListener('dragleave', onDragLeave)
    node.removeEventListener('drop', onDrop)
    doc?.removeEventListener('dragover', onDocumentOver)
    doc?.removeEventListener('drop', onDocumentDrop)
    view?.removeEventListener('dragend', onDocumentDragEnd)
  }
}
