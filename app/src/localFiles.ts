import { Directory, File } from 'expo-file-system'
import { Platform } from 'react-native'
import { sourceFromExpoFile } from './uploadSource'
import type { LocalEntry, LocalFolder } from './localFiles.types'

export const localStorageLabel = Platform.OS === 'android' ? 'Este celular' : null

async function list(folder: Directory): Promise<LocalEntry[]> {
  if (!folder.exists) throw new Error('A pasta não está acessível. Autorize o acesso novamente.')
  return folder.list().map((entry) => entry instanceof Directory
    ? { name: entry.name, id: entry.uri, folder: () => list(entry) }
    : { name: entry.name, id: entry.uri, size: entry.size, source: () => sourceFromExpoFile(new File(entry.uri)) })
}

export async function openLocalStorage(): Promise<LocalFolder | null> {
  try {
    const directory = await Directory.pickDirectoryAsync()
    return { name: directory.name, load: () => list(directory) }
  } catch (error) {
    if (error instanceof Error && error.message.includes('file picker was cancelled')) return null
    throw error
  }
}
