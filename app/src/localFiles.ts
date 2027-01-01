import { Directory, File } from 'expo-file-system'
import { requireOptionalNativeModule } from 'expo-modules-core'
import { Alert, Linking, PermissionsAndroid, Platform } from 'react-native'
import { sourceFromExpoFile } from './uploadSource'
import type { LocalEntry, LocalFolder, LocalOperation, LocalVolume } from './localFiles.types'

type NativeEntry = { name: string; path: string; directory: boolean; modified_ms?: number | null; size: number; uri: string }
type LocalNativeModule = {
  supported(): boolean
  authorized(): boolean
  shouldExplainAccess(): boolean
  requestAccess(): Promise<void>
  volume(): Promise<{ free: number; total: number } | null>
  list(path: string): Promise<NativeEntry[]>
  mutate(operation: LocalOperation, source: string | null, directory: string, name: string | null): Promise<void>
}

const native = Platform.OS === 'android' ? requireOptionalNativeModule<LocalNativeModule>('CaisLocalFiles') : null
export const supportsLocalFiles = Platform.OS === 'android'
export const canAuthorizeLocalFiles = native?.supported() ?? false
export const hasLocalAccess = () => native?.authorized() ?? false
export async function requestLocalAccess() {
  if (!canAuthorizeLocalFiles || hasLocalAccess()) return
  if (Number(Platform.Version) >= 30) {
    await native?.requestAccess()
    return
  }
  const result = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.WRITE_EXTERNAL_STORAGE)
  if (result === PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN) await Linking.openSettings()
}

export function explainFirstLocalAccess() {
  if (!native?.shouldExplainAccess()) return
  Alert.alert('Armazenamento do celular',
    'Autorize o acesso nas configurações para gerenciar seus arquivos. O servidor continua disponível sem essa permissão.', [
      { text: 'Agora não', style: 'cancel' },
      { text: 'Autorizar', onPress: () => {
        void requestLocalAccess().catch(() => Alert.alert('Não foi possível abrir as configurações.'))
      } },
    ], { cancelable: true })
}

async function listNative(path: string): Promise<LocalEntry[]> {
  return (await native!.list(path)).map((entry) => entry.directory
    ? { id: entry.path, name: entry.name, modified_ms: entry.modified_ms, folder: () => listNative(entry.path) }
    : { id: entry.path, name: entry.name, modified_ms: entry.modified_ms, size: entry.size, source: () => sourceFromExpoFile(new File(entry.uri)) })
}

export const mutateLocal = async (operation: LocalOperation, source: string | null, directory: string, name: string | null) => {
  if (!native) throw new Error('Gerenciamento local indisponível.')
  await native.mutate(operation, source, directory, name)
}

export async function listLocalVolumes(): Promise<LocalVolume[]> {
  if (!hasLocalAccess()) return []
  const capacity = await native!.volume()
  return capacity ? [{
    ...capacity, id: 'android-internal', name: 'Armazenamento interno', path: '', load: () => listNative(''),
  }] : []
}

async function list(folder: Directory): Promise<LocalEntry[]> {
  if (!folder.exists) throw new Error('A pasta não está acessível. Autorize o acesso novamente.')
  return folder.list().map((entry) => entry instanceof Directory
    ? { name: entry.name, id: entry.uri, folder: () => list(entry) }
    : { name: entry.name, id: entry.uri, modified_ms: entry.modificationTime, size: entry.size, source: () => sourceFromExpoFile(new File(entry.uri)) })
}

export async function openLocalStorage(): Promise<LocalFolder | null> {
  if (canAuthorizeLocalFiles) return (await listLocalVolumes())[0] ?? null
  try {
    const directory = await Directory.pickDirectoryAsync()
    return { name: directory.name, load: () => list(directory) }
  } catch (error) {
    if (error instanceof Error && error.message.includes('file picker was cancelled')) return null
    throw error
  }
}
