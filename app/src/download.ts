import { Directory, File, FileMode, Paths } from 'expo-file-system'
import * as Sharing from 'expo-sharing'
import { Platform } from 'react-native'
import {
  CLOUDFLARE_ACCESS_REJECTED_MESSAGE,
  CLOUDFLARE_ACCESS_REQUIRED_MESSAGE,
} from './cloudflareAccess'
import { sanitizeName } from './format'

const HTML_PEEK_BYTES = 8192
const HTML_PEEK_MAX_SIZE = 1024 * 1024

export type DownloadLocation = 'downloads' | 'browser'
export type DownloadResult = {
  saved: true
  uri: string
  location: DownloadLocation
  fileName: string
}
export type ShareResult = { shared: boolean; canceled: boolean }

async function looksLikeAccessHtml(file: File): Promise<boolean> {
  try {
    const size = file.size ?? 0
    if (size <= 0 || size > HTML_PEEK_MAX_SIZE) return false
    const handle = file.open(FileMode.ReadOnly)
    try {
      handle.offset = 0
      const bytes = await handle.readBytes(Math.min(size, HTML_PEEK_BYTES))
      const text = Array.from(bytes, (byte) => String.fromCharCode(byte)).join('')
      return /cloudflareaccess\.com|\/cdn-cgi\/access\/|<title[^>]*>\s*cloudflare\s+access/i.test(text)
    } finally {
      handle.close()
    }
  } catch {
    return false
  }
}

/** Baixa para um arquivo local e recusa a página HTML do Cloudflare Access. */
export async function downloadServerFileTo(
  url: string,
  headers: Record<string, string>,
  destination: File,
  onProgress?: DownloadProgress,
  expectedSize?: number,
  signal?: AbortSignal,
): Promise<File> {
  let previous: number | null | undefined
  const downloaded = await File.downloadFileAsync(url, destination, {
    headers,
    signal,
    idempotent: true,
    onProgress: onProgress && (({ bytesWritten, totalBytes }) => {
      const total = totalBytes > 0 ? totalBytes : expectedSize
      const percent = total && bytesWritten <= total ? Math.min(100, Math.floor(bytesWritten * 100 / total)) : null
      if (percent === null || percent !== previous) onProgress(percent, bytesWritten)
      previous = percent
    }),
  })
  if (await looksLikeAccessHtml(downloaded)) {
    try {
      if (downloaded.exists) downloaded.delete()
    } catch {
      // Limpeza best-effort do HTML salvo no lugar do arquivo.
    }
    const sentToken = Boolean(headers['CF-Access-Client-Id'])
    throw new Error(
      sentToken ? CLOUDFLARE_ACCESS_REJECTED_MESSAGE : CLOUDFLARE_ACCESS_REQUIRED_MESSAGE,
    )
  }
  return downloaded
}

export type DownloadProgress = (percent: number | null, bytes?: number, saving?: boolean) => void
export type DownloadDestination = Directory | undefined

export async function chooseDownloadDestination(fileName: string): Promise<DownloadDestination | null> {
  if (Platform.OS !== 'android') return undefined
  try {
    const folder = await Directory.pickDirectoryAsync()
    assertAvailableName(folder, sanitizeName(fileName))
    return folder
  } catch (error) {
    if ((error as { code?: string })?.code === 'ERR_PICKER_CANCELLED' ||
      (error instanceof Error && error.message.includes('file picker was cancelled'))) return null
    throw error
  }
}

export async function releaseDownloadDestination(_destination: DownloadDestination): Promise<void> {}

export function downloadSavedMessage(result: Pick<DownloadResult, 'location'>): string {
  if (result.location === 'downloads') return 'Salvo na pasta escolhida.'
  return 'Download iniciado pelo navegador.'
}

function assertAvailableName(folder: Directory, name: string) {
  if (folder.list().some((entry) => entry.name.toLowerCase() === name.toLowerCase())) {
    throw new Error('Já existe um arquivo com esse nome. Escolha outra pasta.')
  }
}

export async function saveLocalFileForDownload(
  sourceUri: string,
  fileName: string,
  mimeType?: string,
  folder?: DownloadDestination,
  onProgress?: DownloadProgress,
  isCurrent?: () => boolean,
): Promise<DownloadResult> {
  if (!folder) throw new Error('Escolha uma pasta para salvar o arquivo.')
  if (isCurrent && !isCurrent()) throw new Error('Sessão encerrada.')
  const safeName = sanitizeName(fileName)
  assertAvailableName(folder, safeName)
  const source = new File(sourceUri)
  const total = source.size
  const input = source.open(FileMode.ReadOnly)
  let destination: File | undefined
  try {
    destination = folder.createFile(safeName, mimeType || 'application/octet-stream')
    const output = destination.open(FileMode.WriteOnly)
    try {
      let written = 0
      let previous = -1
      onProgress?.(total ? 0 : null, 0, true)
      for (;;) {
        if (isCurrent && !isCurrent()) throw new Error('Sessão encerrada.')
        const chunk = await input.readBytes(256 * 1024)
        if (!chunk.length) break
        await output.writeBytes(chunk)
        written += chunk.length
        const percent = total && written <= total ? Math.min(100, Math.floor(written * 100 / total)) : null
        if (percent !== previous) onProgress?.(percent, written, true)
        previous = percent ?? -1
      }
      if (written !== total) throw new Error('O tamanho do arquivo mudou durante a gravação.')
      if (isCurrent && !isCurrent()) throw new Error('Sessão encerrada.')
    } finally {
      output.close()
    }
    return { saved: true, uri: destination.uri, location: 'downloads', fileName: destination.name }
  } catch (error) {
    if (destination?.exists) destination.delete()
    throw error
  } finally {
    input.close()
  }
}

export async function downloadServerFile(
  url: string,
  headers: Record<string, string>,
  fileName: string,
  mimeType?: string,
  onProgress?: DownloadProgress,
  isCurrent?: () => boolean,
  folder?: DownloadDestination,
  expectedSize?: number,
  signal?: AbortSignal,
): Promise<DownloadResult> {
  const directory = new Directory(Paths.cache, 'downloads')
  directory.create({ intermediates: true, idempotent: true })
  const destination = new File(directory, `${Date.now()}-${Math.random().toString(36).slice(2)}`)
  try {
    const downloaded = await downloadServerFileTo(url, headers, destination, onProgress, expectedSize, signal)
    return await saveLocalFileForDownload(downloaded.uri, fileName, mimeType, folder, onProgress, isCurrent)
  } finally {
    if (destination.exists) destination.delete()
  }
}

function isShareCancellation(error: unknown): boolean {
  const name = (error as { name?: string } | null)?.name?.toLowerCase() || ''
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase()
  return name === 'aborterror' || name === 'canceled' || /cancel|abort|dismiss/.test(message)
}

/** Compartilhar usa um temporário do cache e a folha nativa, sem marcar como salvo. */
export async function shareServerFile(
  url: string,
  headers: Record<string, string>,
  fileName: string,
  mimeType?: string,
): Promise<ShareResult> {
  const safeName = sanitizeName(fileName)
  const directory = new Directory(Paths.cache, 'share')
  directory.create({ intermediates: true, idempotent: true })
  const destination = new File(directory, `${Date.now()}-${safeName}`)
  const downloaded = await downloadServerFileTo(url, headers, destination)
  return shareLocalFile(downloaded.uri, safeName, mimeType)
}

export async function shareLocalFile(
  fileUri: string,
  fileName: string,
  mimeType?: string,
): Promise<ShareResult> {
  const available = await Sharing.isAvailableAsync()
  if (!available) throw new Error('Compartilhamento indisponível neste aparelho.')
  try {
    await Sharing.shareAsync(fileUri, {
      mimeType: mimeType || 'application/octet-stream',
      dialogTitle: sanitizeName(fileName),
    })
    return { shared: true, canceled: false }
  } catch (error) {
    if (isShareCancellation(error)) return { shared: false, canceled: true }
    throw error
  }
}

export type DownloadFolder = Directory
export async function chooseDownloadFolder(): Promise<DownloadFolder | null> {
  try {
    return await Directory.pickDirectoryAsync()
  } catch (error) {
    if ((error as { code?: string })?.code === 'ERR_PICKER_CANCELLED' ||
      (error instanceof Error && error.message.includes('file picker was cancelled'))) return null
    throw error
  }
}

export async function destinationInFolder(folder: DownloadFolder, name: string): Promise<DownloadDestination> {
  assertAvailableName(folder, sanitizeName(name))
  return folder
}

export async function releaseDownloadFolder(_folder: DownloadFolder): Promise<void> {}
