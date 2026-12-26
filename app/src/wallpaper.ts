import * as DocumentPicker from 'expo-document-picker'
import { Directory, File, Paths } from 'expo-file-system'

/** Seleciona uma imagem do aparelho e guarda uma cópia estável no app. */
export async function pickWallpaperImage(): Promise<string | null> {
  const result = await DocumentPicker.getDocumentAsync({
    type: 'image/*',
    multiple: false,
    copyToCacheDirectory: true,
  })
  if (result.canceled) return null
  const asset = result.assets[0]
  if (!asset) return null
  if (asset.mimeType && !asset.mimeType.startsWith('image/')) {
    throw new Error('Escolha um arquivo de imagem.')
  }
  const extension =
    asset.name
      ?.split('.')
      .pop()
      ?.toLowerCase()
      .match(/^(jpe?g|png|webp|gif|bmp|heic)$/)?.[0] ?? 'jpg'
  const directory = new Directory(Paths.document, 'wallpaper')
  directory.create({ intermediates: true, idempotent: true })
  const source = new File(asset.uri)
  const destination = new File(directory, `fundo-${Date.now()}.${extension}`)
  await source.copy(destination)
  return destination.uri
}

/** Remove uma imagem personalizada antiga sem tocar em arquivos fora da pasta do fundo. */
export async function discardWallpaperImage(uri: string | null): Promise<void> {
  if (!uri || !uri.includes('/wallpaper/')) return
  try {
    const file = new File(uri)
    if (file.exists) file.delete()
  } catch {
    // Sem permissão ou já removida.
  }
}
