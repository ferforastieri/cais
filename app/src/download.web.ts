import type { File } from 'expo-file-system'
import { serverFetch } from './api'

export async function downloadServerFileTo(
  _url: string,
  _headers: Record<string, string>,
  _destination: File,
): Promise<File> {
  throw new Error('Download direto para arquivo está disponível no app Android/iOS.')
}

export async function downloadServerFile(
  url: string,
  headers: Record<string, string>,
  fileName: string,
  mimeType?: string,
): Promise<void> {
  const response = await serverFetch(url, { headers }, { allowHtml: true })
  if (!response.ok) throw new Error('não foi possível baixar o arquivo agora')
  const blob = await response.blob()
  const typed = mimeType ? new Blob([blob], { type: mimeType }) : blob
  const objectUrl = URL.createObjectURL(typed)
  const anchor = document.createElement('a')
  anchor.href = objectUrl
  anchor.download = fileName
  anchor.rel = 'noopener'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000)
}
