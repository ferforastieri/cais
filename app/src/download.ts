import { CaisTransfer, isNativeTransferAvailable } from '../modules/cais-transfer'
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
  onProgress?: (percent: number | null) => void,
): Promise<File> {
  let previous: number | null | undefined
  const downloaded = await File.downloadFileAsync(url, destination, {
    headers,
    idempotent: true,
    onProgress: onProgress && (({ bytesWritten, totalBytes }) => {
      const percent = totalBytes > 0 ? Math.min(100, Math.floor(bytesWritten * 100 / totalBytes)) : null
      if (percent !== previous) onProgress(percent)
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

export function downloadSavedMessage(result: Pick<DownloadResult, 'location'>): string {
  if (result.location === 'downloads') return 'Salvo em Downloads/Cais.'
  return 'Download iniciado pelo navegador.'
}

/**
 * Salva uma cópia do arquivo no destino público do aparelho:
 * MediaStore/Downloads no Android.
 */
export async function saveLocalFileForDownload(
  sourceUri: string,
  fileName: string,
  mimeType?: string,
): Promise<DownloadResult> {
  const safeName = sanitizeName(fileName)
  const resolvedMime = mimeType || 'application/octet-stream'
  if (Platform.OS === 'android') {
    if (!isNativeTransferAvailable) {
      throw new Error('Salvar em Downloads está disponível no app Android.')
    }
    const uri = await CaisTransfer.saveToDownloads(sourceUri, safeName, resolvedMime)
    return { saved: true, uri, location: 'downloads', fileName: safeName }
  }
  throw new Error('Salvar em arquivos está disponível no app Android.')
}

/**
 * Baixar é uma ação independente de Compartilhar: salva no destino público
 * do aparelho e nunca se limita ao cache nem abre a folha de compartilhamento.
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
  const resolvedMime = mimeType || 'application/octet-stream'
  if (Platform.OS === 'android') {
    if (!isNativeTransferAvailable) {
      throw new Error('Salvar em Downloads está disponível no app Android.')
    }
    const directory = new Directory(Paths.cache, 'downloads')
    directory.create({ intermediates: true, idempotent: true })
    const destination = new File(directory, `${Date.now()}-${Math.random().toString(36).slice(2)}-${safeName}`)
    try {
      const downloaded = await downloadServerFileTo(url, headers, destination, onProgress)
      if (isCurrent && !isCurrent()) throw new Error('Sessão encerrada.')
      const uri = await CaisTransfer.saveToDownloads(downloaded.uri, safeName, resolvedMime)
      return { saved: true, uri, location: 'downloads', fileName: safeName }
    } finally {
      try {
        if (destination.exists) destination.delete()
      } catch {
        // Cache temporário pode ser limpo pelo sistema.
      }
    }
  }
  throw new Error('Download direto para arquivo está disponível no app Android.')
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
