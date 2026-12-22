import { Ionicons } from '@expo/vector-icons'
import Constants from 'expo-constants'
import * as DeviceInfo from 'expo-device'
import { Directory, File, Paths } from 'expo-file-system'
import { Image } from 'expo-image'
import * as Notifications from 'expo-notifications'
import * as Sharing from 'expo-sharing'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
  Alert,
  AppState,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { CaisTransfer } from '../modules/cais-transfer'
import {
  ApiFailure,
  configureApi,
  defaultServerUrl,
  deviceLogin,
  friendlyError,
  getJson,
  listDevices,
  listTransfers,
  normalizeServerUrl,
  revokeMe,
  updateMe,
  type AuthConfig,
  type Device,
  type RootInfo,
  type SearchItem,
  type Transfer,
} from './api'
import { registerBackgroundTasks } from './background'
import { emitFilesCommand, emitOpenTarget, type FilesCommand } from './commands'
import { ChatSection } from './components/ChatSection'
import { FileBrowser, FileTree } from './components/FileBrowser'
import { SettingsSection } from './components/SettingsSection'
import { SearchSection } from './components/SearchSection'
import { TrashSection } from './components/TrashSection'
import {
  Card,
  GhostButton,
  IconButton,
  ModalPanel,
  Notice,
  Pill,
  SectionTitle,
  Toast,
} from './components/ui'
import { initials } from './fileMeta'
import { removeLocalInboxItem, syncInbox } from './inbox'
import {
  ensureAndroidChannels,
  registerPushToken,
} from './notifications'
import { PWA_INSTALL_EVENT } from './pwa'
import { DevicesScreen } from './screens/DevicesScreen'
import { InboxScreen } from './screens/InboxScreen'
import { LoginScreen } from './screens/LoginScreen'
import { SendScreen } from './screens/SendScreen'
import {
  clearConfig,
  getOrCreateDeviceId,
  loadConfig,
  loadLocalInbox,
  saveConfig,
  saveLocalInbox,
} from './storage'
import { useAppTheme } from './ThemeProvider'
import { radii, spacing, type AppColors } from './theme'
import {
  cancelOutboxJob,
  loadOutboxJobs,
  pickFiles,
  retryOutboxJob,
  sendFilesToDevice,
  subscribeTransferEvents,
} from './transfer'
import { updateFailureMessage, useUpdateStatus } from './updateStatus'
import { usePane } from './usePane'
import { useShareInbox } from './useShareInbox'
import type { LocalInboxItem, OutboxJob, ShareFile } from './types'

type Section =
  | 'files'
  | 'send'
  | 'inbox'
  | 'devices'
  | 'search'
  | 'trash'
  | 'chat'
  | 'settings'

const NAV: Array<{ id: Section; label: string; icon: keyof typeof Ionicons.glyphMap; activeIcon: keyof typeof Ionicons.glyphMap }> = [
  { id: 'files', label: 'Arquivos', icon: 'folder-outline', activeIcon: 'folder' },
  { id: 'send', label: 'Enviar', icon: 'paper-plane-outline', activeIcon: 'paper-plane' },
  { id: 'inbox', label: 'Recebidos', icon: 'file-tray-outline', activeIcon: 'file-tray-full' },
  { id: 'devices', label: 'Aparelhos', icon: 'phone-portrait-outline', activeIcon: 'phone-portrait' },
  { id: 'search', label: 'Busca', icon: 'search-outline', activeIcon: 'search' },
  { id: 'trash', label: 'Lixeira', icon: 'trash-outline', activeIcon: 'trash' },
  { id: 'chat', label: 'Chat', icon: 'chatbubbles-outline', activeIcon: 'chatbubbles' },
]

const TAB_SECTIONS: Section[] = ['files', 'send', 'inbox']

export function AppShell() {
  const { colors, mode, toggleTheme } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const insets = useSafeAreaInsets()
  const { width } = useWindowDimensions()
  const desktop = width >= 1000
  const share = useShareInbox()
  const [config, setConfig] = useState<AuthConfig | null | undefined>(undefined)
  const update = useUpdateStatus(Boolean(config))
  const configRef = useRef<AuthConfig | null>(null)
  const [section, setSection] = useState<Section>('files')
  const [moreOpen, setMoreOpen] = useState(false)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [avatarMenuOpen, setAvatarMenuOpen] = useState(false)
  const [mobileUserMenuOpen, setMobileUserMenuOpen] = useState(false)
  const [paletteFilter, setPaletteFilter] = useState('')
  const [roots, setRoots] = useState<RootInfo[]>([])
  const [rootsReady, setRootsReady] = useState(false)
  const pane = usePane(roots, 0)
  const location = { root: pane.root, path: pane.path }
  const [treeFilter, setTreeFilter] = useState('')
  const [treeVersion, setTreeVersion] = useState(0)
  const [devices, setDevices] = useState<Device[]>([])
  const [jobs, setJobs] = useState<OutboxJob[]>([])
  const [transfers, setTransfers] = useState<Transfer[]>([])
  const [localInbox, setLocalInbox] = useState<LocalInboxItem[]>([])
  const [pendingInbox, setPendingInbox] = useState<Transfer[]>([])
  const [draftFiles, setDraftFiles] = useState<ShareFile[]>([])
  const [targetId, setTargetId] = useState<string | null>(null)
  const [loginBusy, setLoginBusy] = useState(false)
  const [loginError, setLoginError] = useState<string | null>(null)
  const [picking, setPicking] = useState(false)
  const [sending, setSending] = useState(false)
  const [syncingInbox, setSyncingInbox] = useState(false)
  const [inboxError, setInboxError] = useState<string | null>(null)
  const [pushBusy, setPushBusy] = useState(false)
  const [pushMessage, setPushMessage] = useState<string | null>(null)
  const [toast, setToast] = useState<{ text: string; tone: 'success' | 'error' } | null>(null)
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastInboxSyncRef = useRef(0)
  const appStateRef = useRef(AppState.currentState)

  const showToast = useCallback((text: string, tone: 'success' | 'error' = 'success') => {
    setToast({ text, tone })
    if (toastTimer.current) clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setToast(null), 2800)
  }, [])

  useEffect(() => {
    return () => {
      if (toastTimer.current) clearTimeout(toastTimer.current)
    }
  }, [])

  useEffect(() => {
    configRef.current = config ?? null
  }, [config])

  const refreshJobsNow = useCallback(async () => {
    setJobs(await loadOutboxJobs())
  }, [])

  const refreshDevicesFor = useCallback(async (cfg: AuthConfig) => {
    try {
      const list = await listDevices(cfg)
      setDevices(list)
      const others = list.filter((device) => !device.current)
      setTargetId((previous) =>
        previous && others.some((device) => device.id === previous) ? previous : (others[0]?.id ?? null),
      )
    } catch {
      // Mantém a última lista.
    }
  }, [])

  const refreshTransfersFor = useCallback(async (cfg: AuthConfig) => {
    try {
      setTransfers(await listTransfers(cfg))
    } catch {
      // Histórico complementar.
    }
  }, [])

  const refreshRoots = useCallback(async () => {
    try {
      const payload = await getJson<{ roots: RootInfo[] }>('/api/roots')
      setRoots(payload.roots)
      setRootsReady(true)
    } catch (error) {
      setRootsReady(true)
      showToast(friendlyError(error, 'falha ao carregar pastas'), 'error')
    }
  }, [showToast])

  const runInboxSync = useCallback(async (cfg: AuthConfig, notify = false) => {
    setSyncingInbox(true)
    try {
      const result = await syncInbox({ notify })
      const saved = await loadLocalInbox()
      setLocalInbox(saved)
      const savedIds = new Set(saved.map((item) => item.transferId))
      setPendingInbox(result.pending.filter((transfer) => !savedIds.has(transfer.id)))
      setInboxError(result.error)
      lastInboxSyncRef.current = Date.now()
    } finally {
      setSyncingInbox(false)
    }
  }, [])

  const refreshAll = useCallback(
    async (cfg: AuthConfig) => {
      configureApi(cfg)
      await Promise.allSettled([
        refreshDevicesFor(cfg),
        refreshTransfersFor(cfg),
        refreshRoots(),
        runInboxSync(cfg),
        refreshJobsNow(),
      ])
    },
    [refreshDevicesFor, refreshJobsNow, refreshRoots, refreshTransfersFor, runInboxSync],
  )

  useEffect(() => {
    let active = true
    void (async () => {
      const stored = await loadConfig()
      const inbox = await loadLocalInbox()
      const currentJobs = await loadOutboxJobs()
      if (!active) return
      setLocalInbox(inbox)
      setJobs(currentJobs)
      if (stored) configureApi(stored)
      configRef.current = stored
      setConfig(stored)
      if (stored) {
        await ensureAndroidChannels()
        await registerBackgroundTasks()
        void refreshAll(stored)
      } else {
        setRootsReady(true)
      }
    })()
    return () => {
      active = false
    }
  }, [refreshAll])

  useEffect(() => {
    if (Platform.OS === 'web') return
    const subscription = subscribeTransferEvents((event) => {
      void refreshJobsNow()
      if (event.status === 'completed' || event.status === 'failed') {
        const cfg = configRef.current
        if (cfg) void refreshTransfersFor(cfg)
      }
    })
    return subscription
  }, [refreshJobsNow, refreshTransfersFor])

  useEffect(() => {
    if (Platform.OS === 'web') return
    const responseSubscription = Notifications.addNotificationResponseReceivedListener(() => {
      setSection('inbox')
      const cfg = configRef.current
      if (cfg) void runInboxSync(cfg)
    })
    try {
      if (Notifications.getLastNotificationResponse()) setSection('inbox')
    } catch {
      // Sem resposta anterior.
    }
    return () => responseSubscription.remove()
  }, [runInboxSync])

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      appStateRef.current = state
      if (state !== 'active') return
      const cfg = configRef.current
      if (!cfg) return
      void refreshJobsNow()
      void refreshDevicesFor(cfg)
      void refreshTransfersFor(cfg)
      void refreshRoots()
      void runInboxSync(cfg)
    })
    return () => subscription.remove()
  }, [refreshDevicesFor, refreshJobsNow, refreshRoots, refreshTransfersFor, runInboxSync])

  useEffect(() => {
    if (!config) return
    let tick = 0
    const timer = setInterval(() => {
      const cfg = configRef.current
      if (!cfg || appStateRef.current !== 'active') return
      void refreshJobsNow()
      if (Date.now() - lastInboxSyncRef.current > 10_000) void runInboxSync(cfg)
      tick += 1
      if (tick % 4 === 0) {
        void refreshDevicesFor(cfg)
        void refreshTransfersFor(cfg)
      }
      if (tick % 12 === 0) void refreshRoots()
    }, 2500)
    return () => clearInterval(timer)
  }, [config, refreshDevicesFor, refreshJobsNow, refreshRoots, refreshTransfersFor, runInboxSync])

  useEffect(() => {
    const cfg = configRef.current
    if (!cfg) return
    if (section === 'send' || section === 'devices') {
      void refreshDevicesFor(cfg)
      void refreshTransfersFor(cfg)
    } else if (section === 'inbox') {
      void runInboxSync(cfg)
    } else if (section === 'files' || section === 'chat') {
      void refreshRoots()
    }
  }, [refreshDevicesFor, refreshRoots, refreshTransfersFor, runInboxSync, section])

  // Atalho Ctrl/Cmd+K para comandos no navegador.
  useEffect(() => {
    if (Platform.OS !== 'web' || typeof window === 'undefined') return
    function onKey(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        const target = event.target as HTMLElement | null
        if (target?.closest('input, textarea, select, [contenteditable="true"]')) return
        event.preventDefault()
        setPaletteOpen((value) => !value)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  useEffect(() => {
    if (!avatarMenuOpen || Platform.OS !== 'web' || typeof window === 'undefined') return
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') setAvatarMenuOpen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [avatarMenuOpen])

  // Copia arquivos recebidos pelo compartilhamento nativo para armazenamento estável.
  useEffect(() => {
    if (Platform.OS === 'web' || share.payloads.length === 0) return
    let cancelled = false
    void (async () => {
      const staged: ShareFile[] = []
      try {
        const directory = new Directory(Paths.document, 'share-staging')
        directory.create({ intermediates: true, idempotent: true })
        for (const payload of share.payloads) {
          if (!payload.contentUri) continue
          const name = (payload.originalName || payload.contentUri.split('/').pop() || 'arquivo')
            .replace(/[/\\]/g, '_')
            .slice(0, 180)
          const source = new File(payload.contentUri)
          if (!source.exists) continue
          const destination = new File(directory, `${Date.now()}-${Math.random().toString(36).slice(2, 7)}-${name}`)
          await source.copy(destination)
          staged.push({
            id: `share-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            name,
            uri: destination.uri,
            mimeType: payload.contentMimeType || payload.mimeType || 'application/octet-stream',
            size: destination.size || payload.contentSize || 0,
            temporary: false,
          })
        }
      } catch {
        staged.length = 0
      }
      if (cancelled) return
      if (staged.length > 0) {
        setDraftFiles((previous) => {
          const known = new Set(previous.map((file) => file.uri))
          return [...previous, ...staged.filter((file) => !known.has(file.uri))]
        })
        if (configRef.current) setSection('send')
      }
      try {
        share.clear()
      } catch {
        // Sem payload nativo restante.
      }
    })()
    return () => {
      cancelled = true
    }
  }, [share.payloads, share.clear])

  async function handleLogin(serverUrl: string, username: string, password: string) {
    setLoginBusy(true)
    setLoginError(null)
    try {
      const normalized = normalizeServerUrl(serverUrl || defaultServerUrl())
      const deviceId = await getOrCreateDeviceId()
      const fallbackName =
        DeviceInfo.modelName || (Platform.OS === 'android' ? 'Android' : Platform.OS === 'ios' ? 'iPhone' : 'Navegador')
      const result = await deviceLogin({
        serverUrl: normalized,
        username: username.trim(),
        password,
        deviceId,
        name: fallbackName,
        platform: Platform.OS === 'web' ? 'web' : Platform.OS,
        appVersion: Constants.expoConfig?.version ?? '0.1.6',
      })
      const nextConfig: AuthConfig = {
        serverUrl: normalized,
        token: result.token,
        deviceId: result.device.id,
        deviceName: result.device.name,
        username: result.user.username,
      }
      await saveConfig(nextConfig)
      configureApi(nextConfig)
      configRef.current = nextConfig
      setConfig(nextConfig)
      setSection('files')
      await ensureAndroidChannels()
      await registerBackgroundTasks()
      void refreshAll(nextConfig)
      void registerPushToken(nextConfig).then((push) => {
        setPushMessage(push.error)
        if (!push.error) void refreshDevicesFor(nextConfig)
      })
    } catch (failure) {
      setLoginError(friendlyError(failure, 'Não foi possível entrar.'))
    } finally {
      setLoginBusy(false)
    }
  }

  async function handleRename(name: string) {
    const cfg = configRef.current
    if (!cfg) return
    try {
      const updated = await updateMe(cfg, { name })
      const next = { ...cfg, deviceName: updated.name }
      await saveConfig(next)
      configRef.current = next
      setConfig(next)
      await refreshDevicesFor(next)
    } catch (failure) {
      Alert.alert('Não foi possível salvar', friendlyError(failure, 'Tente novamente.'))
    }
  }

  async function handleEnablePush() {
    const cfg = configRef.current
    if (!cfg) return
    setPushBusy(true)
    try {
      const result = await registerPushToken(cfg)
      setPushMessage(result.error)
      if (!result.error) {
        await refreshDevicesFor(cfg)
        showToast('Notificações ativadas neste aparelho.')
      }
    } finally {
      setPushBusy(false)
    }
  }

  function handleLogout() {
    Alert.alert(
      'Sair deste aparelho?',
      'O aparelho deixa de receber envios. Os arquivos já baixados continuam no aparelho.',
      [
        { text: 'Cancelar', style: 'cancel' },
        {
          text: 'Sair',
          style: 'destructive',
          onPress: () => {
            void (async () => {
              const cfg = configRef.current
              if (cfg) {
                try {
                  await revokeMe(cfg)
                } catch {
                  // Token local é apagado mesmo sem rede.
                }
              }
              await clearConfig()
              configureApi(null)
              configRef.current = null
              setConfig(null)
              setDevices([])
              setJobs([])
              setTransfers([])
              setRoots([])
              setDraftFiles([])
              setPendingInbox([])
              setTargetId(null)
              setPushMessage(null)
              setSection('files')
              setPaletteOpen(false)
              setMoreOpen(false)
            })()
          },
        },
      ],
    )
  }

  async function handlePickFiles() {
    setPicking(true)
    try {
      const files = await pickFiles()
      if (files.length > 0) setDraftFiles((previous) => [...previous, ...files])
    } catch (failure) {
      Alert.alert('Não foi possível escolher', friendlyError(failure, 'Tente novamente.'))
    } finally {
      setPicking(false)
    }
  }

  async function handleSend() {
    const cfg = configRef.current
    const target = devices.find((device) => device.id === targetId)
    if (!cfg || !target || draftFiles.length === 0 || sending) return
    setSending(true)
    try {
      const outcome = await sendFilesToDevice(cfg, draftFiles, target)
      await refreshJobsNow()
      if (outcome.failures.length > 0) {
        Alert.alert('Alguns arquivos não foram enviados', outcome.failures.join('\n'))
      }
      if (outcome.startedFileIds.length > 0) {
        const sent = new Set(outcome.startedFileIds)
        setDraftFiles((previous) => previous.filter((file) => !sent.has(file.id)))
      }
      void refreshTransfersFor(cfg)
    } finally {
      setSending(false)
    }
  }

  async function handleCancelJob(id: string) {
    const cfg = configRef.current
    if (!cfg) return
    await cancelOutboxJob(cfg, id)
    await refreshJobsNow()
    void refreshTransfersFor(cfg)
  }

  async function handleRetryJob(id: string) {
    const cfg = configRef.current
    if (!cfg) return
    const ok = await retryOutboxJob(cfg, id)
    if (!ok) {
      Alert.alert('Arquivo indisponível', 'O arquivo original não está mais no aparelho. Escolha o arquivo de novo para enviar.')
      return
    }
    await refreshJobsNow()
  }

  async function handleOpenInboxItem(item: LocalInboxItem) {
    try {
      const file = new File(item.localPath)
      if (!file.exists) {
        Alert.alert('Arquivo ausente', 'O arquivo não está mais no armazenamento do app.')
        return
      }
      const previewable = await File.canPreview(file, { mimeType: item.mimeType })
      if (previewable) await File.preview(file, { title: item.fileName, mimeType: item.mimeType })
      else await Sharing.shareAsync(item.localPath, { mimeType: item.mimeType, dialogTitle: item.fileName })
    } catch (failure) {
      Alert.alert('Não foi possível abrir', friendlyError(failure, 'Use Compartilhar para abrir em outro app.'))
    }
  }

  async function handleShareInboxItem(item: LocalInboxItem) {
    try {
      const available = await Sharing.isAvailableAsync()
      if (!available) throw new Error('Compartilhamento indisponível neste aparelho.')
      await Sharing.shareAsync(item.localPath, { mimeType: item.mimeType, dialogTitle: item.fileName })
    } catch (failure) {
      Alert.alert('Não foi possível compartilhar', friendlyError(failure, 'Tente novamente.'))
    }
  }

  async function handleSaveDownloads(item: LocalInboxItem) {
    if (Platform.OS !== 'android') {
      Alert.alert('Use Compartilhar', 'Salvar em Downloads está disponível no app Android. Aqui use Compartilhar para salvar em Arquivos.')
      return
    }
    try {
      const uri = await CaisTransfer.saveToDownloads(item.localPath, item.fileName, item.mimeType)
      const updated = localInbox.map((current) =>
        current.transferId === item.transferId ? { ...current, savedToDownloadsUri: uri } : current,
      )
      setLocalInbox(updated)
      await saveLocalInbox(updated)
      showToast('Salvo em Downloads/Cais')
    } catch (failure) {
      Alert.alert('Não foi possível salvar', friendlyError(failure, 'Tente novamente.'))
    }
  }

  async function handleRemoveInboxItem(item: LocalInboxItem) {
    const updated = await removeLocalInboxItem(item.transferId)
    setLocalInbox(updated)
  }

  function runFilesCommand(command: FilesCommand) {
    setSection('files')
    setTimeout(() => emitFilesCommand(command), 60)
  }

  function navigateTree(root: string, path: string) {
    if (root !== pane.root) {
      pane.setRoot(root)
      if (path) setTimeout(() => pane.navigate(path), 0)
    } else {
      pane.navigate(path)
    }
  }

  function invalidateTree() {
    setTreeVersion((value) => value + 1)
  }

  function openSearchResult(item: SearchItem) {
    emitOpenTarget({ root: location.root, item })
    setSection('files')
  }

  const currentDevice = devices.find((device) => device.current) ?? null
  const selectedSection =
    NAV.find((item) => item.id === section) ?? (section === 'settings' ? { label: 'Configurações' } : undefined)
  const paletteActions: Array<{ label: string; hint?: string; icon: keyof typeof Ionicons.glyphMap; disabled?: boolean; run: () => void }> = [
    { label: 'Abrir caminho…', hint: 'pasta atual', icon: 'arrow-forward-outline', disabled: !location.root, run: () => runFilesCommand('path') },
    { label: 'Nova pasta', icon: 'folder-outline', disabled: !location.root, run: () => runFilesCommand('new-folder') },
    { label: 'Novo texto', icon: 'document-text-outline', disabled: !location.root, run: () => runFilesCommand('new-text') },
    { label: 'Enviar arquivos', icon: 'cloud-upload-outline', disabled: !location.root, run: () => runFilesCommand('upload') },
    { label: 'Tirar foto e enviar', icon: 'camera-outline', disabled: !location.root, run: () => runFilesCommand('camera') },
    { label: 'Renomear seleção', icon: 'create-outline', run: () => runFilesCommand('rename') },
    { label: 'Mover seleção para…', icon: 'arrow-forward-circle-outline', run: () => runFilesCommand('move') },
    { label: 'Copiar seleção para…', icon: 'copy-outline', run: () => runFilesCommand('copy') },
    { label: 'Apagar seleção', icon: 'trash-outline', run: () => runFilesCommand('delete') },
    { label: 'Buscar arquivo', hint: 'nome ou conteúdo', icon: 'search-outline', run: () => setSection('search') },
    { label: 'Abrir lixeira', icon: 'trash-outline', run: () => setSection('trash') },
    { label: 'Agente e chat…', hint: 'pasta atual', icon: 'chatbubbles-outline', run: () => setSection('chat') },
    { label: 'Aparelhos e transferências…', icon: 'phone-portrait-outline', run: () => setSection('devices') },
    { label: 'Configurações…', icon: 'settings-outline', run: () => setSection('settings') },
    { label: mode === 'dark' ? 'Usar tema claro' : 'Usar tema escuro', icon: mode === 'dark' ? 'sunny-outline' : 'moon-outline', run: toggleTheme },
    {
      label: 'Instalar o Cais',
      icon: 'download-outline',
      disabled: Platform.OS !== 'web',
      run: () => {
        if (Platform.OS === 'web' && typeof window !== 'undefined') window.dispatchEvent(new Event(PWA_INSTALL_EVENT))
      },
    },
    { label: 'Sair deste aparelho', icon: 'log-out-outline', run: handleLogout },
  ]
  const filteredPalette = paletteActions.filter((action) => {
    const needle = paletteFilter.trim().toLowerCase()
    return !needle || action.label.toLowerCase().includes(needle) || (action.hint || '').toLowerCase().includes(needle)
  })
  const updateFailure = updateFailureMessage(update.status)

  if (config === undefined) {
    return (
      <View style={[styles.loading, { paddingTop: insets.top }]}>
        <ActivityIndicator size="large" color={colors.accent} />
        <Text style={styles.loadingText}>Abrindo o Cais…</Text>
      </View>
    )
  }

  if (config === null) {
    return (
      <View style={[styles.root, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
        <LoginScreen
          busy={loginBusy}
          error={loginError}
          initialServerUrl={Platform.OS === 'web' ? defaultServerUrl() : ''}
          onLogin={(serverUrl, username, password) => void handleLogin(serverUrl, username, password)}
          onClearError={() => setLoginError(null)}
        />
      </View>
    )
  }

  const content = (() => {
    switch (section) {
      case 'files':
        return (
          <FileBrowser
            roots={roots}
            rootsReady={rootsReady}
            pane={pane}
            treeVersion={treeVersion}
            onTreeInvalidate={invalidateTree}
            desktopTree={desktop}
            onRefreshRoots={refreshRoots}
            onOpenSection={(next) => setSection(next)}
            onToast={(message) => showToast(message)}
          />
        )
      case 'send':
        return (
          <SendScreen
            devices={devices}
            jobs={jobs}
            transfers={transfers}
            draftFiles={draftFiles}
            targetId={targetId}
            picking={picking}
            sending={sending}
            onSelectTarget={setTargetId}
            onPickFiles={() => void handlePickFiles()}
            onRemoveFile={(id) => setDraftFiles((previous) => previous.filter((file) => file.id !== id))}
            onSend={() => void handleSend()}
            onCancelJob={(id) => void handleCancelJob(id)}
            onRetryJob={(id) => void handleRetryJob(id)}
          />
        )
      case 'inbox':
        return (
          <InboxScreen
            items={localInbox}
            pending={pendingInbox}
            syncing={syncingInbox}
            error={inboxError}
            onOpen={(item) => void handleOpenInboxItem(item)}
            onShare={(item) => void handleShareInboxItem(item)}
            onSaveDownloads={(item) => void handleSaveDownloads(item)}
            onRemove={(item) => void handleRemoveInboxItem(item)}
          />
        )
      case 'devices':
        return (
          <DevicesScreen
            config={config}
            devices={devices}
            onRename={handleRename}
            onPushUnavailable={pushMessage}
          />
        )
      case 'search':
        return location.root ? (
          <SearchSection root={location.root} path={location.path} onOpen={openSearchResult} />
        ) : (
          <EmptySection icon="search-outline" title="Abra uma pasta primeiro" description="A busca procura na pasta atual do navegador de arquivos." onGo={() => setSection('files')} />
        )
      case 'trash':
        return (
          <TrashSection
            onChanged={() => {
              emitFilesCommand('refresh')
            }}
          />
        )
      case 'chat': {
        const chatRoot = location.root || roots[0]?.name || ''
        const chatPath = location.root ? location.path : ''
        return chatRoot ? (
          <ChatSection root={chatRoot} path={chatPath} />
        ) : (
          <EmptySection
            icon="chatbubbles-outline"
            title="Abra uma pasta primeiro"
            description="Adicione ou abra uma pasta permitida para conversar com o agente."
            onGo={() => setSection('files')}
          />
        )
      }
      case 'settings':
        return (
          <SettingsSection
            config={config}
            currentDevice={currentDevice}
            pushMessage={pushMessage}
            pushBusy={pushBusy}
            onEnablePush={() => void handleEnablePush()}
            onRootsChanged={async () => {
              await refreshRoots()
              emitFilesCommand('refresh')
            }}
            updateStatus={update.status}
            updateLoaded={update.loaded}
          />
        )
      default:
        return null
    }
  })()

  return (
    <View style={[styles.root, { paddingTop: insets.top }]}>
      <View style={styles.body}>
        {desktop ? (
          <View style={[styles.sidebar, { borderRightColor: colors.line }]}>
            <View style={styles.brandRow}>
              <Image source={require('../assets/icon.png')} style={styles.brandIcon} />
            </View>
            <View style={styles.railSearch}>
              <IconButton icon="search-outline" label="Comandos" onPress={() => setPaletteOpen(true)} />
            </View>
            <ScrollView
              style={{ flex: 1 }}
              contentContainerStyle={{ gap: 4, paddingVertical: 6, alignItems: 'center' }}
            >
              {NAV.map((item) => {
                const active = section === item.id
                return (
                  <Pressable
                    key={item.id}
                    accessibilityRole="button"
                    accessibilityLabel={item.label}
                    accessibilityState={{ selected: active }}
                    onPress={() => setSection(item.id)}
                    style={[
                      styles.navItem,
                      active && { backgroundColor: colors.accentSoft },
                    ]}
                  >
                    <Ionicons
                      name={active ? item.activeIcon : item.icon}
                      size={19}
                      color={active ? colors.accent : colors.muted}
                    />
                    {item.id === 'inbox' && localInbox.length > 0 ? (
                      <View style={styles.badge}>
                        <Text style={styles.badgeText}>
                          {localInbox.length > 99 ? '99+' : localInbox.length}
                        </Text>
                      </View>
                    ) : null}
                  </Pressable>
                )
              })}
            </ScrollView>
            <View style={[styles.railFoot, { borderTopColor: colors.line }]}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={mode === 'dark' ? 'Usar tema claro' : 'Usar tema escuro'}
                onPress={toggleTheme}
                style={({ pressed }) => [styles.railFootButton, { opacity: pressed ? 0.6 : 1 }]}
              >
                <Ionicons
                  name={mode === 'dark' ? 'sunny-outline' : 'moon-outline'}
                  size={18}
                  color={colors.muted}
                />
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Abrir menu do usuário"
                accessibilityState={{ expanded: avatarMenuOpen }}
                onPress={() => setAvatarMenuOpen((value) => !value)}
                style={({ pressed }) => [
                  styles.avatarButton,
                  avatarMenuOpen && { backgroundColor: colors.accentSoft },
                  { opacity: pressed ? 0.7 : 1 },
                ]}
              >
                <View style={[styles.avatar, { backgroundColor: colors.accentSoft }]}>
                  <Text style={[styles.avatarText, { color: colors.accent }]}>
                    {initials(config.username)}
                  </Text>
                </View>
              </Pressable>
            </View>
          </View>
        ) : null}

        {desktop ? (
          <View
            style={[
              styles.treeSidebar,
              { borderRightColor: colors.line, backgroundColor: colors.panel },
            ]}
          >
            <View style={{ flex: 1, minHeight: 0 }}>
              <FileTree
                roots={roots}
                currentRoot={pane.root}
                currentPath={pane.path}
                filter={treeFilter}
                onFilter={setTreeFilter}
                onNavigate={navigateTree}
                version={treeVersion}
              />
            </View>
          </View>
        ) : null}

        <View style={styles.main}>
          {updateFailure ? (
            <View style={{ paddingHorizontal: spacing.md, paddingTop: 8 }}>
              <Notice
                tone="warning"
                icon="cloud-offline-outline"
                text={`Atualização automática: ${updateFailure}`}
                action={<GhostButton title="Detalhes" compact tone="accent" onPress={() => setSection('settings')} />}
              />
            </View>
          ) : null}
          <View style={styles.section}>{content}</View>
        </View>
      </View>

      {!desktop ? (
        <View
          style={[
            styles.tabBar,
            { paddingBottom: Math.max(insets.bottom, 6), backgroundColor: colors.panel, borderTopColor: colors.line },
          ]}
        >
          {[
            { id: 'files' as Section, label: 'Arquivos', icon: 'folder-outline' as const, activeIcon: 'folder' as const },
            { id: 'send' as Section, label: 'Enviar', icon: 'paper-plane-outline' as const, activeIcon: 'paper-plane' as const },
            { id: 'inbox' as Section, label: 'Recebidos', icon: 'file-tray-outline' as const, activeIcon: 'file-tray-full' as const },
          ].map((item) => {
            const active = section === item.id
            const badge = item.id === 'inbox' && localInbox.length > 0 ? localInbox.length : 0
            return (
              <Pressable
                key={item.id}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                accessibilityLabel={item.label}
                onPress={() => setSection(item.id)}
                style={styles.tab}
              >
                <View style={[styles.tabIcon, active && { backgroundColor: colors.accent }]}>
                  <Ionicons name={active ? item.activeIcon : item.icon} size={20} color={active ? colors.accentInk : colors.muted} />
                  {badge > 0 ? (
                    <View style={styles.badge}>
                      <Text style={styles.badgeText}>{badge > 99 ? '99+' : badge}</Text>
                    </View>
                  ) : null}
                </View>
                <Text style={[styles.tabLabel, { color: active ? colors.accent : colors.muted }]}>{item.label}</Text>
              </Pressable>
            )
          })}
          <Pressable
            accessibilityRole="tab"
            accessibilityState={{ selected: !TAB_SECTIONS.includes(section) }}
            accessibilityLabel="Mais"
            onPress={() => setMoreOpen(true)}
            style={styles.tab}
          >
            <View style={[styles.tabIcon, !TAB_SECTIONS.includes(section) && { backgroundColor: colors.accent }]}>
              <Ionicons
                name="grid-outline"
                size={20}
                color={!TAB_SECTIONS.includes(section) ? colors.accentInk : colors.muted}
              />
            </View>
            <Text style={[styles.tabLabel, { color: !TAB_SECTIONS.includes(section) ? colors.accent : colors.muted }]}>
              {!TAB_SECTIONS.includes(section) && selectedSection
                ? selectedSection.label.slice(0, 9)
                : 'Mais'}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {!desktop ? (
        <ModalPanel
          visible={moreOpen}
          title="Navegação"
          onClose={() => {
            setMoreOpen(false)
            setMobileUserMenuOpen(false)
          }}
        >
          <View style={{ gap: 4 }}>
            <View style={styles.moreUserRow}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Abrir menu do usuário"
                accessibilityState={{ expanded: mobileUserMenuOpen }}
                onPress={() => setMobileUserMenuOpen((value) => !value)}
                style={({ pressed }) => [
                  styles.avatarButton,
                  mobileUserMenuOpen && { backgroundColor: colors.accentSoft },
                  { opacity: pressed ? 0.7 : 1 },
                ]}
              >
                <View style={[styles.avatar, { backgroundColor: colors.accentSoft }]}>
                  <Text style={[styles.avatarText, { color: colors.accent }]}>
                    {initials(config.username)}
                  </Text>
                </View>
              </Pressable>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={styles.userName} numberOfLines={1}>{config.username}</Text>
                <Text style={styles.userSub} numberOfLines={1}>{config.deviceName}</Text>
              </View>
              <View style={styles.moreIcons}>
                <IconButton
                  icon={mode === 'dark' ? 'sunny-outline' : 'moon-outline'}
                  label={mode === 'dark' ? 'Usar tema claro' : 'Usar tema escuro'}
                  onPress={() => {
                    setMoreOpen(false)
                    toggleTheme()
                  }}
                />
              </View>
            </View>
            {mobileUserMenuOpen ? (
              <View style={[styles.mobileUserMenu, { borderColor: colors.line, backgroundColor: colors.panel2 }]}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Configurações"
                  onPress={() => {
                    setMoreOpen(false)
                    setMobileUserMenuOpen(false)
                    setSection('settings')
                  }}
                  style={styles.moreRow}
                >
                  <Ionicons name="settings-outline" size={19} color={colors.muted} />
                  <Text style={[styles.moreLabel, { color: colors.ink }]}>Configurações</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Sair deste aparelho"
                  onPress={() => {
                    setMoreOpen(false)
                    setMobileUserMenuOpen(false)
                    handleLogout()
                  }}
                  style={styles.moreRow}
                >
                  <Ionicons name="log-out-outline" size={19} color={colors.danger} />
                  <Text style={[styles.moreLabel, { color: colors.danger }]}>Sair</Text>
                </Pressable>
              </View>
            ) : null}
            <View style={[styles.moreDivider, { backgroundColor: colors.line }]} />
            {NAV.map((item) => {
              const active = section === item.id
              return (
                <Pressable
                  key={item.id}
                  accessibilityRole="button"
                  accessibilityLabel={item.label}
                  onPress={() => {
                    setSection(item.id)
                    setMoreOpen(false)
                  }}
                  style={[styles.moreRow, active && { backgroundColor: colors.accentSoft }]}
                >
                  <Ionicons name={active ? item.activeIcon : item.icon} size={19} color={active ? colors.accent : colors.muted} />
                  <Text style={[styles.moreLabel, { color: colors.ink }]}>{item.label}</Text>
                  {item.id === 'inbox' && localInbox.length > 0 ? <Pill label={String(localInbox.length)} tone="accent" /> : null}
                </Pressable>
              )
            })}
            <View style={[styles.moreDivider, { backgroundColor: colors.line }]} />
            <Pressable
              onPress={() => {
                setMoreOpen(false)
                setPaletteOpen(true)
              }}
              style={styles.moreRow}
            >
              <Ionicons name="list-outline" size={19} color={colors.accent} />
              <Text style={[styles.moreLabel, { color: colors.ink }]}>Comandos</Text>
            </Pressable>
          </View>
        </ModalPanel>
      ) : null}

      <ModalPanel visible={paletteOpen} title="Comandos" subtitle="Ctrl/Cmd+K" onClose={() => setPaletteOpen(false)}>
        <TextInput
          value={paletteFilter}
          onChangeText={setPaletteFilter}
          placeholder="Filtrar ações…"
          placeholderTextColor={colors.faint}
          autoFocus
          autoCapitalize="none"
          autoCorrect={false}
          style={[styles.paletteInput, { backgroundColor: colors.panel2, borderColor: colors.line, color: colors.ink }]}
        />
        <View style={{ gap: 2 }}>
          {filteredPalette.map((action) => (
            <Pressable
              key={action.label}
              disabled={action.disabled}
              onPress={() => {
                setPaletteOpen(false)
                setPaletteFilter('')
                action.run()
              }}
              style={({ pressed }) => [
                styles.paletteRow,
                { opacity: action.disabled ? 0.35 : pressed ? 0.65 : 1 },
              ]}
            >
              <Ionicons name={action.icon} size={18} color={colors.accent} />
              <Text style={[styles.paletteLabel, { color: colors.ink }]}>{action.label}</Text>
              {action.hint ? <Text style={styles.paletteHint}>{action.hint}</Text> : null}
            </Pressable>
          ))}
          {filteredPalette.length === 0 ? <Notice text="Nenhum comando corresponde ao filtro." /> : null}
        </View>
      </ModalPanel>

      <Modal
        visible={desktop && avatarMenuOpen}
        transparent
        animationType="fade"
        onRequestClose={() => setAvatarMenuOpen(false)}
      >
        <View style={{ flex: 1 }}>
          <Pressable
            accessibilityLabel="Fechar menu"
            style={StyleSheet.absoluteFill}
            onPress={() => setAvatarMenuOpen(false)}
          />
          <View
            style={[
              styles.avatarMenu,
              {
                left: 68,
                bottom: Math.max(insets.bottom, 8) + 10,
                backgroundColor: colors.panel,
                borderColor: colors.line,
              },
            ]}
          >
            <View style={styles.avatarMenuHead}>
              <View style={[styles.avatar, { backgroundColor: colors.accentSoft }]}>
                <Text style={[styles.avatarText, { color: colors.accent }]}>
                  {initials(config.username)}
                </Text>
              </View>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={styles.userName} numberOfLines={1}>
                  {config.username}
                </Text>
                <Text style={styles.userSub} numberOfLines={1}>
                  {config.deviceName}
                </Text>
              </View>
            </View>
            <View style={[styles.moreDivider, { backgroundColor: colors.line }]} />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Configurações"
              onPress={() => {
                setAvatarMenuOpen(false)
                setSection('settings')
              }}
              style={({ pressed }) => [styles.avatarMenuItem, { opacity: pressed ? 0.65 : 1 }]}
            >
              <Ionicons name="settings-outline" size={18} color={colors.muted} />
              <Text style={[styles.avatarMenuText, { color: colors.ink }]}>Configurações</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Sair deste aparelho"
              onPress={() => {
                setAvatarMenuOpen(false)
                handleLogout()
              }}
              style={({ pressed }) => [styles.avatarMenuItem, { opacity: pressed ? 0.65 : 1 }]}
            >
              <Ionicons name="log-out-outline" size={18} color={colors.danger} />
              <Text style={[styles.avatarMenuText, { color: colors.danger }]}>Sair</Text>
            </Pressable>
          </View>
        </View>
      </Modal>

      <Toast text={toast?.text ?? null} tone={toast?.tone} />
    </View>
  )
}

function EmptySection({
  icon,
  title,
  description,
  onGo,
}: {
  icon: keyof typeof Ionicons.glyphMap
  title: string
  description: string
  onGo: () => void
}) {
  const { colors } = useAppTheme()
  return (
    <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 }}>
      <Card style={{ alignItems: 'center', gap: 10, maxWidth: 360 }}>
        <Ionicons name={icon} size={34} color={colors.accent} />
        <Text style={{ color: colors.ink, fontSize: 17, fontWeight: '800', textAlign: 'center' }}>{title}</Text>
        <Text style={{ color: colors.muted, fontSize: 13, textAlign: 'center', lineHeight: 19 }}>{description}</Text>
        <GhostButton title="Abrir Arquivos" icon="folder-outline" tone="accent" onPress={onGo} />
      </Card>
    </View>
  )
}

function makeStyles(colors: AppColors) {
  return StyleSheet.create({
    root: { flex: 1, backgroundColor: colors.bg },
    loading: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, backgroundColor: colors.bg },
    loadingText: { color: colors.muted, fontSize: 14 },
    body: { flex: 1, flexDirection: 'row', minHeight: 0 },
    sidebar: {
      width: 60,
      backgroundColor: colors.panel,
      borderRightWidth: 1,
      paddingTop: 8,
      alignItems: 'center',
    },
    brandRow: { alignItems: 'center', paddingBottom: 4 },
    brandIcon: { width: 34, height: 34, borderRadius: 10 },
    railSearch: { paddingBottom: 4 },
    navItem: {
      width: 40,
      height: 40,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: radii.md,
    },
    avatar: { width: 32, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center' },
    avatarText: { fontSize: 12, fontWeight: '900' },
    userName: { color: colors.ink, fontSize: 13, fontWeight: '800' },
    userSub: { color: colors.muted, fontSize: 11 },
    main: { flex: 1, minWidth: 0 },
    railFoot: {
      width: '100%',
      borderTopWidth: 1,
      paddingVertical: 8,
      alignItems: 'center',
      gap: 4,
    },
    railFootButton: {
      width: 34,
      height: 32,
      borderRadius: 9,
      alignItems: 'center',
      justifyContent: 'center',
    },
    avatarButton: {
      width: 38,
      height: 38,
      borderRadius: 12,
      alignItems: 'center',
      justifyContent: 'center',
    },
    avatarMenu: {
      position: 'absolute',
      width: 214,
      borderWidth: 1,
      borderRadius: radii.md,
      padding: 6,
      shadowColor: '#000000',
      shadowOpacity: 0.35,
      shadowRadius: 16,
      shadowOffset: { width: 0, height: 8 },
      elevation: 12,
    },
    avatarMenuHead: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 9,
      paddingHorizontal: 8,
      paddingVertical: 8,
    },
    avatarMenuItem: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingHorizontal: 8,
      paddingVertical: 10,
      borderRadius: radii.sm,
    },
    avatarMenuText: { fontSize: 13.5, fontWeight: '700' },
    mobileUserMenu: { borderWidth: 1, borderRadius: radii.md, padding: 4, marginBottom: 4 },
    treeSidebar: { width: 224, borderRightWidth: 1 },
    section: { flex: 1, minHeight: 0 },
    tabBar: {
      flexDirection: 'row',
      borderTopWidth: 1,
      paddingTop: 6,
      paddingHorizontal: 6,
    },
    tab: { flex: 1, alignItems: 'center', gap: 3, paddingVertical: 4 },
    tabIcon: { width: 44, height: 30, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
    tabLabel: { fontSize: 11, fontWeight: '700' },
    badge: {
      position: 'absolute',
      top: -4,
      right: 0,
      minWidth: 17,
      height: 17,
      borderRadius: 9,
      paddingHorizontal: 4,
      backgroundColor: colors.coral,
      alignItems: 'center',
      justifyContent: 'center',
    },
    badgeText: { color: colors.coralInk, fontSize: 10, fontWeight: '900' },
    moreRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 12, paddingHorizontal: 8, borderRadius: radii.md },
    moreUserRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 6, paddingHorizontal: 4 },
    moreIcons: { flexDirection: 'row', alignItems: 'center', gap: 2 },
    moreLabel: { fontSize: 14, fontWeight: '700', flex: 1 },
    moreDivider: { height: 1, marginVertical: 6 },
    paletteInput: { borderWidth: 1, borderRadius: radii.md, paddingHorizontal: 12, paddingVertical: 10, fontSize: 14 },
    paletteRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 10, paddingHorizontal: 6, borderRadius: radii.sm },
    paletteLabel: { fontSize: 13.5, fontWeight: '600', flex: 1 },
    paletteHint: { color: colors.muted, fontSize: 11.5 },
  })
}
