import * as DocumentPicker from 'expo-document-picker'
import { File, FileMode, Paths } from 'expo-file-system'
import * as ImagePicker from 'expo-image-picker'
import type { UploadSource } from './api'
import { sanitizeName } from './format'

function sourceFromExpoFile(file: File, name?: string, mime?: string): UploadSource {
  const safe = sanitizeName(name || file.name || 'arquivo')
  const type = mime || file.type || 'application/octet-stream'
  return {
    name: safe,
    size: file.size ?? 0,
    type,
    lastModified: file.lastModified ?? Date.now(),
    async slice(start, end) {
      const handle = file.open(FileMode.ReadOnly)
      try {
        handle.offset = start
        const bytes = await handle.readBytes(end - start)
        return new Blob([bytes as unknown as BlobPart], { type })
      } finally {
        handle.close()
      }
    },
  }
}

export async function pickUploadSources(options: { camera?: boolean } = {}): Promise<UploadSource[]> {
  if (options.camera) {
    try {
      const permission = await ImagePicker.requestCameraPermissionsAsync()
      if (!permission.granted) return []
      // Qualidade máxima: o arquivo capturado não é recompactado pelo app.
      const result = await ImagePicker.launchCameraAsync({ mediaTypes: ['images', 'videos'], quality: 1 })
      if (result.canceled) return []
      return result.assets.map((asset, index) =>
        sourceFromExpoFile(
          new File(asset.uri),
          asset.fileName || `foto-${Date.now()}-${index}.jpg`,
          asset.mimeType || 'image/jpeg',
        ),
      )
    } catch {
      // Sem câmera disponível, cai no seletor de arquivos de imagem.
    }
  }
  const result = await DocumentPicker.getDocumentAsync({
    multiple: !options.camera,
    copyToCacheDirectory: true,
    type: options.camera ? ['image/*', 'video/*'] : '*/*',
  })
  if (result.canceled) return []
  return result.assets.map((asset) =>
    sourceFromExpoFile(new File(asset.uri), asset.name, asset.mimeType || undefined),
  )
}

export function emptyUploadSource(name: string): UploadSource {
  const safe = sanitizeName(name)
  const file = new File(Paths.cache, `cais-empty-${Date.now()}-${safe}`)
  file.create({ overwrite: true })
  file.write('')
  return sourceFromExpoFile(file, safe, 'text/plain')
}
