import { useEffect, useMemo, useRef, useState } from 'react'
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native'
import {
  PWA_INSTALL_EVENT,
  PWA_NETWORK_ERROR_EVENT,
  PWA_RECONNECT_EVENT,
  PWA_UPDATE_EVENT,
  applyPwaUpdate,
} from '../pwa'
import { useAppTheme } from '../ThemeProvider'
import { radii, spacing, fonts, type AppColors } from '../theme'
import { GhostButton, ModalPanel } from './ui'

type InstallPromptEvent = Event & {
  prompt: () => Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

const INSTALL_DISMISS_KEY = 'cais.install-dismissed'
const INSTALL_DISMISS_MS = 7 * 24 * 60 * 60 * 1000

function installDismissed(): boolean {
  try {
    const raw = window.localStorage.getItem(INSTALL_DISMISS_KEY)
    return raw ? Date.now() - Number(raw) < INSTALL_DISMISS_MS : false
  } catch {
    return false
  }
}

function isStandalone(): boolean {
  if (typeof window === 'undefined') return false
  if (typeof window.matchMedia === 'function') {
    for (const mode of ['standalone', 'minimal-ui', 'fullscreen', 'window-controls-overlay']) {
      if (window.matchMedia(`(display-mode: ${mode})`).matches) return true
    }
  }
  return (navigator as Navigator & { standalone?: boolean }).standalone === true
}

function isIos(): boolean {
  return /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
}

function inSecureContext(): boolean {
  return typeof window === 'undefined' || window.isSecureContext !== false
}

function isSmallScreen(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(max-width: 1023px)').matches
    : false
}

export function PwaStatus() {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const [offline, setOffline] = useState(() => (Platform.OS === 'web' ? navigator.onLine === false : false))
  const [serverDown, setServerDown] = useState(false)
  const [updateReady, setUpdateReady] = useState(false)
  const [installed, setInstalled] = useState(() => (Platform.OS === 'web' ? isStandalone() : true))
  const [dismissed, setDismissed] = useState(() => (Platform.OS === 'web' ? installDismissed() : true))
  const [promptEvent, setPromptEvent] = useState<InstallPromptEvent | null>(null)
  const [smallScreen, setSmallScreen] = useState(() => (Platform.OS === 'web' ? isSmallScreen() : false))
  const promptRef = useRef<InstallPromptEvent | null>(null)
  const [installHelp, setInstallHelp] = useState(false)
  const [retrying, setRetrying] = useState(false)

  useEffect(() => {
    if (Platform.OS !== 'web' || typeof window === 'undefined') return
    const online = () => setOffline(false)
    const offlineEvent = () => setOffline(true)
    const networkError = () => setServerDown(true)
    const update = () => setUpdateReady(true)
    const installedEvent = () => {
      setInstalled(true)
      promptRef.current = null
      setPromptEvent(null)
    }
    const installRequest = () => {
      if (!isStandalone()) void install()
    }
    const beforeInstall = (event: Event) => {
      if (!inSecureContext()) return
      event.preventDefault()
      promptRef.current = event as InstallPromptEvent
      setPromptEvent(event as InstallPromptEvent)
    }
    window.addEventListener('online', online)
    window.addEventListener('offline', offlineEvent)
    window.addEventListener(PWA_NETWORK_ERROR_EVENT, networkError)
    window.addEventListener(PWA_UPDATE_EVENT, update)
    window.addEventListener('appinstalled', installedEvent)
    window.addEventListener(PWA_INSTALL_EVENT, installRequest)
    window.addEventListener('beforeinstallprompt', beforeInstall)
    const media = typeof window.matchMedia === 'function' ? window.matchMedia('(max-width: 1023px)') : null
    const onMedia = () => setSmallScreen(Boolean(media?.matches))
    media?.addEventListener?.('change', onMedia)
    return () => {
      media?.removeEventListener?.('change', onMedia)
      window.removeEventListener('online', online)
      window.removeEventListener('offline', offlineEvent)
      window.removeEventListener(PWA_NETWORK_ERROR_EVENT, networkError)
      window.removeEventListener(PWA_UPDATE_EVENT, update)
      window.removeEventListener('appinstalled', installedEvent)
      window.removeEventListener(PWA_INSTALL_EVENT, installRequest)
      window.removeEventListener('beforeinstallprompt', beforeInstall)
    }
  }, [])

  async function install() {
    if (Platform.OS !== 'web') return
    if (!inSecureContext()) {
      setInstallHelp(true)
      return
    }
    const prompt = promptRef.current
    if (prompt) {
      promptRef.current = null
      setPromptEvent(null)
      await prompt.prompt()
      const choice = await prompt.userChoice
      if (choice.outcome === 'accepted') setInstalled(true)
      else dismissInstall()
      return
    }
    setInstallHelp(true)
  }

  function dismissInstall() {
    try {
      window.localStorage.setItem(INSTALL_DISMISS_KEY, String(Date.now()))
    } catch {
      // Sem storage o aviso volta na próxima visita.
    }
    setDismissed(true)
  }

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
  const secure = inSecureContext()
  const showInstall = secure && !installed && !dismissed && (promptEvent !== null || isIos() || smallScreen)
  const down = offline || serverDown

  if (!down && !updateReady && !showInstall && !installHelp) return null

  return (
    <>
      {down || updateReady || showInstall ? (
      <View style={styles.wrap}>
        {down ? (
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
        ) : null}
        {updateReady ? (
          <View style={[styles.banner, { backgroundColor: colors.accentSoft, borderColor: colors.accent }]}>
            <Text style={[styles.bannerText, { color: colors.ink }]}>
              <Text style={{ fontFamily: fonts.extraBold }}>Nova versão do Cais pronta.</Text> Recarregue para
              aplicar o shell novo.
            </Text>
            <View style={styles.bannerActions}>
              <GhostButton title="Recarregar" tone="accent" compact onPress={applyPwaUpdate} />
            </View>
          </View>
        ) : null}
        {showInstall ? (
          <View style={[styles.banner, { backgroundColor: colors.panel, borderColor: colors.lineStrong }]}>
            <Text style={[styles.bannerText, { color: colors.ink }]}>
              <Text style={{ fontFamily: fonts.extraBold }}>Instale o Cais.</Text> Abra como app em tela cheia
              no celular ou no computador.
            </Text>
            <View style={styles.bannerActions}>
              <GhostButton title="Instalar" tone="accent" compact onPress={() => void install()} />
              <GhostButton title="Agora não" compact onPress={dismissInstall} />
            </View>
          </View>
        ) : null}
      </View>
      ) : null}
      <ModalPanel
        visible={installHelp}
        title="Instalar o Cais"
        onClose={() => setInstallHelp(false)}
      >
        <Text style={[styles.bannerText, { color: colors.ink }]}>
          {isIos()
            ? 'No Safari, toque em Compartilhar e depois em “Adicionar à Tela de Início”.'
            : 'No Chrome/Edge, abra o menu do navegador e escolha “Instalar app” ou “Adicionar à tela inicial”.'}
        </Text>
        {!secure ? (
          <Text style={[styles.bannerText, { color: colors.warningInk }]}>
            Instalação e service worker exigem HTTPS (ou localhost). Em HTTP de rede local, use um
            proxy TLS confiável.
          </Text>
        ) : null}
      </ModalPanel>
    </>
  )
}

function makeStyles(colors: AppColors) {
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
