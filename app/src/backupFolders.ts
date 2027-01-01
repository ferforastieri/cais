import { requireOptionalNativeModule } from 'expo-modules-core'
import { Platform } from 'react-native'
import * as Network from 'expo-network'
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
async function validateAlbum(folder: Folder) {
  if (!(await Media.getPermissionsAsync(false, ['photo', 'video'])).granted)
    throw Error('Permissão de mídia revogada.')
  // Legacy iOS treats an unresolved collection as a query over the whole library.
  if (
    Platform.OS === 'ios' &&
    !(await Media.getAlbumsAsync({ includeSmartAlbums: true }).catch(() => [])).some(
      (a) => a.id === folder.id,
    )
  )
    throw Error('Acesso revogado ao álbum ' + folder.name + '. Revise a seleção.')
}

export async function* files(
  folder: Folder,
  _scope: string,
  _folders: Folder[],
  _report: (name: string, error: unknown) => void,
  since = 0,
  inventory?: (count: number) => boolean,
): AsyncGenerator<Item> {
  let after: string | undefined
  do {
    await validateAlbum(folder)
    const page: Media.PagedInfo<Media.Asset> = await Media.getAssetsAsync({
      album: folder.id,
      first: 50,
      sortBy: [[Media.SortBy.modificationTime, false]],
      after,
      mediaType: ['photo', 'video'],
    })
    await validateAlbum(folder)
    if (!after && inventory && !inventory(page.totalCount)) since = 0
    for (const asset of page.assets) {
      yield {
        id: asset.id,
        uri: asset.uri,
        name: asset.filename,
        modified: asset.modificationTime,
        captured: asset.creationTime,
        validate: () => validateAlbum(folder),
        async open() {
          await validateAlbum(folder)
          const info = await Media.getAssetInfoAsync(asset, { shouldDownloadFromNetwork: false })
          await validateAlbum(folder)
          if (!info.localUri) throw Error('Original indisponível no aparelho.')
          return sourceFromExpoFile(new File(info.localUri), asset.filename)
        },
      }
    }
    after =
      page.hasNextPage && (!since || (page.assets.at(-1)?.modificationTime ?? 0) >= since)
        ? page.endCursor
        : undefined
  } while (after)
}

export function watchGallery(run: () => void, _scope: string, folders: Folder[]) {
  if (!folders.length) return () => {}
  let timer: ReturnType<typeof setTimeout>
  const notify = () => {
    clearTimeout(timer)
    timer = setTimeout(run, 1500)
  }
  const sub = Media.addListener(notify)
  let last = ''
  const net = Network.addNetworkStateListener((n) => {
    const current = n.isConnected ? (n.type ?? 'connected') : 'offline'
    if (last && last !== current && n.isConnected) notify()
    last = current
  })
  return () => {
    clearTimeout(timer)
    net.remove()
    sub.remove()
  }
}

export function galleryChanged() {
  return (
    Platform.OS === 'android' &&
    !!requireOptionalNativeModule<{ consumeChange(): boolean }>('CaisLocalFiles')?.consumeChange()
  )
}

export function setGalleryActive(active: boolean) {
  if (Platform.OS === 'android')
    void requireOptionalNativeModule<{ watchGallery(active: boolean): Promise<void> }>(
      'CaisLocalFiles',
    )
      ?.watchGallery(active)
      .catch(() => console.warn('Observador indisponível'))
}
