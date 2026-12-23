import * as Sharing from 'expo-sharing'
import { useCallback, useEffect, useState } from 'react'
import { AppState, Linking, Platform } from 'react-native'
import type { ResolvedSharePayload } from 'expo-sharing'

/**
 * Recebe os arquivos compartilhados por outros apps via folha de
 * compartilhamento do Android/iOS (plugin do expo-sharing).
 */
export function useShareInbox() {
  const [payloads, setPayloads] = useState<ResolvedSharePayload[]>([])
  const [isResolving, setIsResolving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    if (Platform.OS === 'web') return
    try {
      const raw = Sharing.getSharedPayloads()
      if (!raw.length) {
        setPayloads([])
        return
      }
      setIsResolving(true)
      const resolved = await Sharing.getResolvedSharedPayloadsAsync()
      setPayloads(resolved)
      setError(null)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Falha ao ler o compartilhamento.')
    } finally {
      setIsResolving(false)
    }
  }, [])

  useEffect(() => {
    if (Platform.OS === 'web') return
    void refresh()
    const appState = AppState.addEventListener('change', (state) => {
      if (state === 'active') void refresh()
    })
    const linking = Linking.addEventListener('url', () => {
      void refresh()
    })
    return () => {
      appState.remove()
      linking.remove()
    }
  }, [refresh])

  const clear = useCallback(() => {
    if (Platform.OS !== 'web') {
      try {
        Sharing.clearSharedPayloads()
      } catch {
        // Sem payloads nativos.
      }
    }
    setPayloads([])
    setError(null)
  }, [])

  return { payloads, isResolving, error, clear, refresh }
}
