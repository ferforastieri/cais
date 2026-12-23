import * as ImagePicker from 'expo-image-picker'
import type { PickedChatImage } from './api'

export async function pickChatImages(limit: number): Promise<PickedChatImage[]> {
  const permission = await ImagePicker.requestMediaLibraryPermissionsAsync()
  if (!permission.granted) {
    throw new Error('Permita o acesso às fotos para anexar imagens.')
  }
  const result = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ['images'],
    allowsMultipleSelection: limit > 1,
    selectionLimit: limit,
    base64: true,
    quality: 0.85,
  })
  if (result.canceled) return []
  const picked: PickedChatImage[] = []
  for (const [index, asset] of result.assets.entries()) {
    if (!asset.base64) throw new Error('Não foi possível ler a imagem escolhida.')
    const mime = asset.mimeType || 'image/jpeg'
    const name =
      asset.fileName ||
      `imagem-${Date.now()}-${index}.${mime.includes('png') ? 'png' : 'jpg'}`
    picked.push({
      name,
      mime,
      size: asset.fileSize ?? Math.floor((asset.base64.length * 3) / 4),
      data: asset.base64,
      previewUri: `data:${mime};base64,${asset.base64}`,
    })
  }
  return picked
}
