import type { File as ExpoFile } from 'expo-file-system'
import { serverFetch } from './api'
import { sanitizeName } from './format'

export type DownloadLocation = 'downloads' | 'browser'
export type DownloadResult = {
  saved: true
  uri: string
  location: DownloadLocation
  fileName: string
}
export type ShareResult = { shared: boolean; canceled: boolean }

export async function downloadServerFileTo(
  _url: string,
  _headers: Record<string, string>,
  _destination: ExpoFile,
): Promise<ExpoFile> {
  throw new Error('Download direto para arquivo está disponível no app Android/iOS.')
}

export function downloadSavedMessage(_result: Pick<DownloadResult, 'location'>): string {
  return 'Download iniciado pelo navegador.'
}

export async function saveLocalFileForDownload(
  _sourceUri: string,
  _fileName: string,
  _mimeType?: string,
): Promise<DownloadResult> {
  throw new Error('Salvar em arquivos está disponível no app Android/iOS.')
}

/**
 * No navegador/PWA, Baixar dispara o download do arquivo pelo próprio browser.
 */
export async function downloadServerFile(
  url: string,
  headers: Record<string, string>,
  fileName: string,
  mimeType?: string,
  onProgress?: (percent: number | null) => void,
  isCurrent?: () => boolean,
): Promise<DownloadResult> {
  const safeName = sanitizeName(fileName)
  const response = await serverFetch(url, { headers }, { allowHtml: true })
  if (!response.ok) throw new Error('não foi possível baixar o arquivo agora')
  const length = Number(response.headers.get('content-length'))
  const encoding = response.headers.get('content-encoding')
  let blob: Blob
  if (response.body && length > 0 && Number.isSafeInteger(length) && !encoding && onProgress) {
    const reader = response.body.getReader()
    const chunks: BlobPart[] = []
    let loaded = 0
    let previous = -1
    let nextUpdate = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        chunks.push(value)
        loaded += value.byteLength
        const percent = Math.min(100, Math.floor(loaded * 100 / length))
        const now = performance.now()
        if (percent !== previous && now >= nextUpdate && percent < 100) {
          onProgress(percent)
          previous = percent
          nextUpdate = now + 100
        }
      }
    } finally {
      reader.releaseLock()
    }
    blob = new Blob(chunks, { type: response.headers.get('content-type') || '' })
  } else {
    onProgress?.(null)
    blob = await response.blob()
  }
  if (isCurrent && !isCurrent()) throw new Error('Sessão encerrada.')
  const typed = mimeType && mimeType !== blob.type ? blob.slice(0, blob.size, mimeType) : blob
  const objectUrl = URL.createObjectURL(typed)
  const anchor = document.createElement('a')
  anchor.href = objectUrl
  anchor.download = safeName
  anchor.rel = 'noopener'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  setTimeout(() => URL.revokeObjectURL(objectUrl), 30_000)
  return { saved: true, uri: objectUrl, location: 'browser', fileName: safeName }
}

/**
 * Compartilhar no navegador exige Web Share API com arquivos. Cancelamento do
 * usuário não é erro; falta de suporte/permissão vira mensagem clara.
 */
export async function shareServerFile(
  url: string,
  headers: Record<string, string>,
  fileName: string,
  mimeType?: string,
): Promise<ShareResult> {
  const safeName = sanitizeName(fileName)
  const nav = typeof navigator === 'undefined' ? null : (navigator as Navigator & {
    share?: (data: { files?: unknown[]; title?: string }) => Promise<void>
    canShare?: (data: { files?: unknown[] }) => boolean
  })
  if (!nav || typeof nav.share !== 'function') {
    throw new Error('Compartilhar arquivos não é suportado neste navegador. Use Baixar para salvar.')
  }
  const response = await serverFetch(url, { headers }, { allowHtml: true })
  if (!response.ok) throw new Error('não foi possível preparar o arquivo para compartilhar')
  const blob = await response.blob()
  const file = new globalThis.File([blob], safeName, {
    type: mimeType || blob.type || 'application/octet-stream',
  })
  if (typeof nav.canShare === 'function' && !nav.canShare({ files: [file] })) {
    throw new Error('Este navegador não permite compartilhar arquivos. Use Baixar para salvar.')
  }
  try {
    await nav.share({ files: [file], title: safeName })
    return { shared: true, canceled: false }
  } catch (error) {
    const name = (error as { name?: string } | null)?.name || ''
    if (name === 'AbortError') return { shared: false, canceled: true }
    if (name === 'NotAllowedError') {
      throw new Error('O navegador bloqueou o compartilhamento. Tente novamente.')
    }
    throw new Error('Não foi possível compartilhar o arquivo neste navegador.')
  }
}

export async function shareLocalFile(
  _fileUri: string,
  _fileName: string,
  _mimeType?: string,
): Promise<ShareResult> {
  throw new Error('Compartilhar arquivo local está disponível no app Android/iOS.')
}
