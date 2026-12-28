import { useEffect, useMemo, useState } from 'react'
import { Platform, StyleSheet, Text, View } from 'react-native'
import { PWA_NETWORK_ERROR_EVENT, PWA_RECONNECT_EVENT } from '../pwa'
import { useAppTheme } from '../ThemeProvider'
import { radii, spacing, fonts, type AppColors } from '../theme'
import { GhostButton } from './ui'

export function PwaStatus() {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const [offline, setOffline] = useState(() => (Platform.OS === 'web' ? navigator.onLine === false : false))
  const [serverDown, setServerDown] = useState(false)
  const [retrying, setRetrying] = useState(false)

  useEffect(() => {
    if (Platform.OS !== 'web' || typeof window === 'undefined') return
    const online = () => setOffline(false)
    const offlineEvent = () => setOffline(true)
    const networkError = () => setServerDown(true)
    window.addEventListener('online', online)
    window.addEventListener('offline', offlineEvent)
    window.addEventListener(PWA_NETWORK_ERROR_EVENT, networkError)
    return () => {
      window.removeEventListener('online', online)
      window.removeEventListener('offline', offlineEvent)
      window.removeEventListener(PWA_NETWORK_ERROR_EVENT, networkError)
    }
  }, [])

  async function retry() {
    if (retrying) return
    setRetrying(true)
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 5000)
    try {
      const response = await fetch('/health', { cache: 'no-store', signal: controller.signal })
      const payload = (await response.json()) as { status?: string }
      if (!response.ok || payload.status !== 'ok') throw new Error('servidor indisponível')
      setServerDown(false)
      setOffline(false)
      window.dispatchEvent(new Event(PWA_RECONNECT_EVENT))
    } catch {
      setServerDown(true)
    } finally {
      clearTimeout(timeout)
      setRetrying(false)
    }
  }

  if (Platform.OS !== 'web') return null
  if (!offline && !serverDown) return null

  return (
    <View style={styles.wrap}>
      <View style={[styles.banner, { backgroundColor: colors.dangerSoft, borderColor: colors.danger }]}>
        <Text style={[styles.bannerText, { color: colors.dangerInk }]}>
          <Text style={{ fontFamily: fonts.extraBold }}>Servidor fora do ar.</Text> O Cais está mostrando a
          última versão guardada; pastas e arquivos precisam de conexão.
        </Text>
        <View style={styles.bannerActions}>
          <GhostButton
            title={retrying ? 'Tentando…' : 'Tentar de novo'}
            tone="accent"
            compact
            onPress={() => void retry()}
          />
        </View>
      </View>
    </View>
  )
}

function makeStyles(_colors: AppColors) {
  return StyleSheet.create({
    wrap: {
      alignItems: 'center',
      gap: 6,
      paddingHorizontal: spacing.md,
      paddingTop: 6,
      paddingBottom: 4,
    },
    banner: {
      maxWidth: 720,
      width: '100%',
      borderWidth: 1,
      borderRadius: radii.md,
      paddingHorizontal: 12,
      paddingVertical: 9,
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: 8,
      elevation: 8,
    },
    bannerText: { flex: 1, minWidth: 200, fontSize: 12.5, lineHeight: 18 },
    bannerActions: { flexDirection: 'row', gap: 4, alignItems: 'center' },
  })
}
