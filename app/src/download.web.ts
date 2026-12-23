export async function downloadServerFile(
  url: string,
  headers: Record<string, string>,
  fileName: string,
  mimeType?: string,
): Promise<void> {
  const response = await fetch(url, { headers })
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
