import { Directory, File, FileMode, Paths } from 'expo-file-system'
import * as Sharing from 'expo-sharing'
import {
  CLOUDFLARE_ACCESS_REJECTED_MESSAGE,
  CLOUDFLARE_ACCESS_REQUIRED_MESSAGE,
} from './cloudflareAccess'

const HTML_PEEK_BYTES = 8192
const HTML_PEEK_MAX_SIZE = 1024 * 1024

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
): Promise<File> {
  const downloaded = await File.downloadFileAsync(url, destination, { headers, idempotent: true })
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

export async function downloadServerFile(
  url: string,
  headers: Record<string, string>,
  fileName: string,
  mimeType?: string,
): Promise<void> {
  const directory = new Directory(Paths.cache, 'downloads')
  directory.create({ intermediates: true, idempotent: true })
  const destination = new File(directory, `${Date.now()}-${fileName}`)
  const downloaded = await downloadServerFileTo(url, headers, destination)
  if (await Sharing.isAvailableAsync()) {
    await Sharing.shareAsync(downloaded.uri, {
      mimeType: mimeType || 'application/octet-stream',
      dialogTitle: fileName,
    })
  } else {
    await File.preview(downloaded, { title: fileName, mimeType })
  }
}
