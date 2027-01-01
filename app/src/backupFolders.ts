import * as Media from 'expo-media-library/legacy'
import { File } from 'expo-file-system'
import { sourceFromExpoFile } from './uploadSource'
import type { Folder, Item } from './backup'

export const supported = true
export async function chooseFolders(_scope: string): Promise<Folder[]> {
  const permission = await Media.requestPermissionsAsync(false, ['photo', 'video'])
  if (!permission.granted) throw Error('Permita a leitura de fotos e vídeos.')
  return (await Media.getAlbumsAsync({ includeSmartAlbums: true })).map((a) => ({
    id: a.id,
    name: a.title,
  }))
}
export async function* files(
  folder: Folder,
  _scope: string,
  _folders: Folder[],
  _report: (name: string, error: unknown) => void,
): AsyncGenerator<Item> {
  if (!(await Media.getPermissionsAsync(false, ['photo', 'video'])).granted)
    throw Error('Permissão de mídia revogada.')
  let after: string | undefined
  do {
    const page: Media.PagedInfo<Media.Asset> = await Media.getAssetsAsync({
      album: folder.id,
      first: 50,
      after,
      mediaType: ['photo', 'video'],
    })
    for (const asset of page.assets) {
      yield {
        id: asset.id,
        name: asset.filename,
        modified: asset.modificationTime,
        captured: asset.creationTime,
        async open() {
          const info = await Media.getAssetInfoAsync(asset, { shouldDownloadFromNetwork: false })
          if (!info.localUri) throw Error('Original indisponível no aparelho.')
          return sourceFromExpoFile(new File(info.localUri), asset.filename)
        },
      }
    }
    after = page.hasNextPage ? page.endCursor : undefined
  } while (after)
}
