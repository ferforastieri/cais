import { Directory, File, Paths } from 'expo-file-system'
import * as Sharing from 'expo-sharing'

export async function downloadServerFile(
  url: string,
  headers: Record<string, string>,
  fileName: string,
  mimeType?: string,
): Promise<void> {
  const directory = new Directory(Paths.cache, 'downloads')
  directory.create({ intermediates: true, idempotent: true })
  const destination = new File(directory, `${Date.now()}-${fileName}`)
  const downloaded = await File.downloadFileAsync(url, destination, { headers, idempotent: true })
  if (await Sharing.isAvailableAsync()) {
    await Sharing.shareAsync(downloaded.uri, {
      mimeType: mimeType || 'application/octet-stream',
      dialogTitle: fileName,
    })
  } else {
    await File.preview(downloaded, { title: fileName, mimeType })
  }
}
