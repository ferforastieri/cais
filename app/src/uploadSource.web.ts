import * as DocumentPicker from 'expo-document-picker'
import type { UploadSource } from './api'
import { sanitizeName } from './format'

function sourceFromFile(file: File, fallbackName?: string): UploadSource {
  const name = sanitizeName(file.name || fallbackName || 'arquivo')
  return {
    name,
    size: file.size,
    type: file.type || 'application/octet-stream',
    lastModified: file.lastModified || Date.now(),
    async slice(start, end) {
      return file.slice(start, end, file.type || 'application/octet-stream')
    },
  }
}

export async function pickUploadSources(options: { camera?: boolean } = {}): Promise<UploadSource[]> {
  const result = await DocumentPicker.getDocumentAsync({
    multiple: !options.camera,
    copyToCacheDirectory: true,
    type: options.camera ? ['image/*', 'video/*'] : '*/*',
  })
  if (result.canceled) return []
  const sources: UploadSource[] = []
  for (const asset of result.assets) {
    let file = asset.file
    if (!file && asset.uri) {
      try {
        const response = await fetch(asset.uri)
        file = await response.blob() as File
      } catch {
        file = undefined
      }
    }
    if (file) {
      sources.push(sourceFromFile(file, asset.name))
    } else if (asset.uri) {
      const name = sanitizeName(asset.name || 'arquivo')
      const uri = asset.uri
      const size = asset.size ?? 0
      const type = asset.mimeType || 'application/octet-stream'
      sources.push({
        name,
        size,
        type,
        lastModified: asset.lastModified || Date.now(),
        async slice(start, end) {
          const response = await fetch(uri, { headers: { Range: `bytes=${start}-${end - 1}` } })
          return response.blob()
        },
      })
    }
  }
  return sources
}

export function emptyUploadSource(name: string): UploadSource {
  const safe = sanitizeName(name)
  return {
    name: safe,
    size: 0,
    type: 'text/plain',
    lastModified: Date.now(),
    async slice() {
      return new Blob([], { type: 'text/plain' })
    },
  }
}
