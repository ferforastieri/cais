import { desktopInvoke, isWindowsDesktop } from './desktop'
import type { DownloadProgress } from './download'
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
export type DownloadDestination = { ticket: string } | undefined
export async function chooseDownloadDestination(fileName: string): Promise<DownloadDestination | null> {
  if (!isWindowsDesktop) return undefined
  const ticket = await desktopInvoke<string | null>('choose_destination', { name: sanitizeName(fileName) })
  return ticket ? { ticket } : null
}

export async function releaseDownloadDestination(destination: DownloadDestination): Promise<void> {
  if (destination) await desktopInvoke('discard_download', { ticket: destination.ticket })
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
  return _result.location === 'downloads' ? 'Salvo no destino escolhido.' : 'Download iniciado pelo navegador.'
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
  onProgress?: DownloadProgress,
  isCurrent?: () => boolean,
  destination?: DownloadDestination,
  expectedSize?: number,
  signal?: AbortSignal,
): Promise<DownloadResult> {
  const safeName = sanitizeName(fileName)
  const response = await serverFetch(url, { headers, signal }, { allowHtml: true })
  if (!response.ok) throw new Error('não foi possível baixar o arquivo agora')
  const length = Number(response.headers.get('content-length')) || expectedSize || 0
  const encoding = response.headers.get('content-encoding')
  const ticket = destination?.ticket
  if (ticket && !response.body) throw new Error('Não foi possível abrir o fluxo do arquivo.')
  let blob: Blob
  if (response.body && (onProgress || ticket)) {
    const reader = response.body.getReader()
    const chunks: BlobPart[] = []
    let loaded = 0
    let previous: number | null = -1
    let nextUpdate = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (isCurrent && !isCurrent()) {
          await reader.cancel()
          throw new Error('Sessão encerrada.')
        }
        if (ticket) {
          for (let offset = 0; offset < value.byteLength; offset += 1024 * 1024) {
            await desktopInvoke('write_download', value.subarray(offset, offset + 1024 * 1024), {
              headers: { 'x-cais-download': ticket },
            })
          }
        } else {
          chunks.push(value)
        }
        loaded += value.byteLength
        const percent = length > 0 && !encoding && loaded <= length ? Math.min(100, Math.floor(loaded * 100 / length)) : null
        const now = performance.now()
        if ((percent === null || percent !== previous) && now >= nextUpdate) {
          onProgress?.(percent, loaded)
          previous = percent
          nextUpdate = now + 100
        }
      }
    } catch (error) {
      await reader.cancel().catch(() => undefined)
      throw error
    } finally {
      reader.releaseLock()
    }
    if (ticket) {
      if (length > 0 && !encoding && loaded !== length && response.headers.has('content-length')) {
        throw new Error('O download terminou com tamanho diferente do esperado.')
      }
      if (isCurrent && !isCurrent()) throw new Error('Sessão encerrada.')
      await desktopInvoke('finish_download', { ticket })
      return { saved: true, uri: '', location: 'downloads', fileName: safeName }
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

export type DownloadFolder = string
export function chooseDownloadFolder(): Promise<DownloadFolder | null> {
  return desktopInvoke('choose_download_folder')
}

export async function destinationInFolder(folder: DownloadFolder, name: string): Promise<DownloadDestination> {
  const ticket = await desktopInvoke<string>('reserve_download_file', { folder, name: sanitizeName(name) })
  return { ticket }
}

export async function releaseDownloadFolder(folder: DownloadFolder): Promise<void> {
  await desktopInvoke('release_download_folder', { folder })
}
