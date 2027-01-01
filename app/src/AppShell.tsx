import { Backup, BackupNavigation, BackupShortcut } from './components/Backup'
import { watchGallery, setGalleryActive } from './backupFolders'
import { pause, syncBackup, scope, options, onSelection } from './backup'
import type { LocalFolder } from './localFiles.types'
import { PwaStatus } from './components/PwaStatus'
import { PWA_RECONNECT_EVENT } from './pwa'
import { joinPath } from './fileMeta'
import { isWindowsDesktop } from './desktop'
import { beginDesktopTransfer } from './desktopTransfers'
import { useWindowsUpdate } from './windowsUpdate'
import { formatBytes } from './format'
import { Nuvem } from './components/Nuvem'
import { Ionicons } from '@expo/vector-icons'
import Constants from 'expo-constants'
import * as DeviceInfo from 'expo-device'
import { Directory, File, Paths } from 'expo-file-system'
import { Image } from 'expo-image'
import * as Notifications from 'expo-notifications'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
  Alert,
  AppState,
  BackHandler,
  KeyboardAvoidingView,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import {
  ackTransfer,
  apiUrl,
  authHeadersForConfig,
  configureApi,
  defaultServerUrl,
  deviceLogin,
  friendlyError,
  getJson,
  listDevices,
  listTransferTargets,
  listTransfers,
  type Entry,
  normalizeServerUrl,
  rawUrl,
  revokeMe,
  transferDownloadUrl,
  updateMe,
  type AuthConfig,
  type Device,
  type RootInfo,
  type SearchItem,
  type Transfer,
  type TransferTarget,
} from './api'
import { resolveAndroidBack } from './backNavigation'
import { registerBackgroundTasks } from './background'
import {
  clearCloudflareAccess,
  loadCloudflareAccess,
  sameOrigin,
  saveCloudflareAccess,
} from './cloudflareAccess'
import { emitFilesCommand, emitOpenTarget, type OpenTarget } from './commands'
import { FileBrowser, FileTree } from './components/FileBrowser'
import {
  HeaderSearchField,
  HeaderSearchResults,
  useHeaderSearch,
} from './components/HeaderSearch'
import { SettingsSection } from './components/SettingsSection'
import { TrashSection } from './components/TrashSection'
import {
  GhostButton,
  IconButton,
  ModalPanel,
  Notice,
  PrimaryButton,
  Toast,
  type ToastTone,
} from './components/ui'
import { initials, parentPath } from './fileMeta'
import {
  cacheIncomingTransfer,
  confirmIncomingTransfer,
  downloadIncomingTransfer,
  syncInbox,
} from './inbox'
import {
  chooseDownloadDestination,
  chooseDownloadFolder,
  destinationInFolder,
  releaseDownloadFolder,
  downloadSavedMessage,
  releaseDownloadDestination,
  type DownloadDestination,
  type DownloadFolder,
  type DownloadProgress,
  type DownloadResult,
  downloadServerFile,
  saveLocalFileForDownload,
  shareLocalFile,
  shareServerFile,
} from './download'
import { useNativeAppUpdate } from './nativeUpdate'
import { ensureAndroidChannels, registerPushToken } from './notifications'
import { requiresPushActivation } from './pushGate'
import { Library } from './screens/Library'
import { LoginScreen } from './screens/LoginScreen'
import { TransferScreen } from './screens/TransferScreen'
import {
  accountScope,
  clearConfig,
  DEFAULT_BROWSE_PREFS,
  getOrCreateDeviceId,
  loadBrowsePrefs,
  loadCachedTransfers,
  loadConfig,
  loadLocalInbox,
  saveBrowsePrefs,
  saveCachedTransfers,
  saveConfig,
  updateLocalInbox,
  type BrowsePrefs,
} from './storage'
import { useAppTheme } from './ThemeProvider'
import { brandBlue, control, spacing, fonts, type AppColors } from './theme'
import {
  cancelOutboxJob,
  loadOutboxJobs,
  pickFiles,
  retryOutboxJob,
  sendFilesToDevice,
  shareFileFromServer,
  subscribeTransferEvents,
} from './transfer'
import { updateFailureMessage, useUpdateStatus } from './updateStatus'
import { usePane } from './usePane'
import { useShareInbox } from './useShareInbox'
import type { DownloadFeedback, DownloadFileAction, LocalInboxItem, OutboxJob, ReceivedBatch, ReceivedDownload, ShareFile } from './types'
import type { TreeFileDragPayload } from './webDrag'

type Section = 'albums' | 'photos' | 'files' | 'transfer' | 'profile'

type NavItem = {
  id: Section
  label: string
  icon: keyof typeof Ionicons.glyphMap
  activeIcon: keyof typeof Ionicons.glyphMap
}

const NAV: NavItem[] = [
  { id: 'photos', label: 'Fotos', icon: 'images-outline', activeIcon: 'images' },
  { id: 'albums', label: 'Álbuns', icon: 'albums-outline', activeIcon: 'albums' },
  { id: 'files', label: 'Arquivos', icon: 'folder-outline', activeIcon: 'folder' },
  { id: 'transfer', label: 'Transferências', icon: 'swap-horizontal-outline', activeIcon: 'swap-horizontal' },
]

type BatchDestination = { folder: DownloadFolder; active: () => boolean; signal: AbortSignal }

export function AppShell() {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const insets = useSafeAreaInsets()
  const { width } = useWindowDimensions()
  const desktop = width >= 1000
  const share = useShareInbox()
  const [config, setConfig] = useState<AuthConfig | null | undefined>(undefined)
  const isAdmin = config?.role === 'admin'
  const update = useUpdateStatus(Boolean(config) && isAdmin)
  const configRef = useRef<AuthConfig | null>(null)
  const [backupOpen, showBackup] = useState(false)
  const [section, setSection] = useState<Section>('photos')
  const sectionRef = useRef(section)
  sectionRef.current = section
  const [localOpen, setLocalOpen] = useState(false)
  const [localFolder, setLocalFolder] = useState<LocalFolder>()
  const localBack = useRef<(() => boolean) | null>(null)
  const [filesMode, setFilesMode] = useState<'browse' | 'trash'>('browse')
  const [openTargetRequest, setOpenTargetRequest] = useState<OpenTarget | null>(null)
  const [roots, setRoots] = useState<RootInfo[]>([])
  const [rootsReady, setRootsReady] = useState(false)
  const [browsePrefs, setBrowsePrefs] = useState<BrowsePrefs>(DEFAULT_BROWSE_PREFS)
  const [browsePrefsLoaded, setBrowsePrefsLoaded] = useState(false)
  const pane = usePane(roots, 0, {
    sort: browsePrefs.sort,
    order: browsePrefs.asc ? 'asc' : 'desc',
    enabled: section === 'files' && filesMode === 'browse',
  })
  const search = useHeaderSearch({
    roots,
    initialRoot: pane.root || roots[0]?.name || '',
    onOpenResult: handleOpenSearchResult,
  })
  useEffect(() => showBackup(false), [section, config?.username, config?.serverUrl])
  const [treeVersion, setTreeVersion] = useState(0)
  const [devices, setDevices] = useState<Device[]>([])
  const [jobs, setJobs] = useState<OutboxJob[]>([])
  const [transfers, setTransfers] = useState<Transfer[]>([])
  const [localInbox, setLocalInbox] = useState<LocalInboxItem[]>([])
  const [targets, setTargets] = useState<TransferTarget[]>([])
  const [draftFiles, setDraftFiles] = useState<ShareFile[]>([])
  const [targetUserId, setTargetUserId] = useState<number | null>(null)
  const [loginBusy, setLoginBusy] = useState(false)
  const [loginError, setLoginError] = useState<string | null>(null)
  const [picking, setPicking] = useState(false)
  const [sending, setSending] = useState(false)
  const [syncingInbox, setSyncingInbox] = useState(false)
  const [inboxError, setInboxError] = useState<string | null>(null)
  const [transferHistoryComplete, setTransferHistoryComplete] = useState(false)
  const [transfersError, setTransfersError] = useState<string | null>(null)
  const [sendError, setSendError] = useState<string | null>(null)
  const [pushBusy, setPushBusy] = useState(false)
  const [pushMessage, setPushMessage] = useState<string | null>(null)
  const [logoutConfirmOpen, setLogoutConfirmOpen] = useState(false)
  const [toast, setToast] = useState<{ text: string; tone: ToastTone } | null>(null)
  const pendingBrowserAcks = useRef(new Map<string, DownloadResult>())
  const [fileBatch, setFileBatch] = useState<{ root: string; path: string; total: number; done: number; running: boolean; failed: Entry[]; canceled: Entry[] } | null>(null)
  const [receivedBatch, setReceivedBatch] = useState<ReceivedBatch | null>(null)
  const receivedBatchRef = useRef<AbortController | null>(null)

  const [downloads, setDownloads] = useState<Record<string, DownloadFeedback & { name: string; origin: Section }>>({})
  const downloadTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  const [headerUserWidth, setHeaderUserWidth] = useState(130)
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastUpdateFailureRef = useRef<string | null>(null)
  const lastInboxSyncRef = useRef(0)
  useEffect(() => {
    if (!config) return
    const run = () => {
      void syncBackup(config)
    }
    let stop = () => {}
    let version = 0
    function attach() {
      const id = ++version
      stop()
      if (!config) return
      const current = config
      void options(current)
        .then((prefs) => {
          if (id === version) {
            setGalleryActive(prefs.active && !!prefs.folders.length)
            stop = watchGallery(
              () => void syncBackup(current, true, true),
              scope(current),
              prefs.folders,
            )
          }
        })
        .catch(() => showToast('Não foi possível acompanhar a galeria.'))
    }
    const unsubscribe = onSelection(attach)
    attach()
    run()
    const timer = setInterval(run, 15 * 60 * 1000)
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        attach()
        run()
      }
    })
    if (Platform.OS === 'web') window.addEventListener('online', run)
    return () => {
      version++
      unsubscribe()
      stop()
      clearInterval(timer)
      sub.remove()
      pause(config)
      if (Platform.OS === 'web') window.removeEventListener('online', run)
    }
  }, [config])
  const appStateRef = useRef(AppState.currentState)
  const activeScopeRef = useRef<string | null>(null)
  const targetsKeyRef = useRef<string | null>(null)
  const transferHistoryRef = useRef<{ config: AuthConfig; refreshedAt: number; boundary: string | null; tail: Transfer[] } | null>(null)
  const transfersInFlightRef = useRef<{
    config: AuthConfig
    arrivals: Set<string>
    result: Promise<void>
  } | null>(null)
  const handledArrivals = useRef(new Set<string>())
  const inboxInFlightRef = useRef(false)
  const transferActionBusyRef = useRef(new Set<string>())

  const downloadFeedback = Object.entries(downloads)
    .filter(([, item]) => item.origin !== section)
    .map(([key, item]) => <Toast key={key} text={`${item.text} · ${item.name}`} tone={item.tone} />)

  const showToast = useCallback(
    (text: string, tone: ToastTone = 'success') => {
      setToast({ text, tone })
      if (toastTimer.current) clearTimeout(toastTimer.current)
      toastTimer.current = setTimeout(() => setToast(null), tone === 'warning' ? 5000 : 2800)
    },
    [],
  )

  const showNotice = useCallback((text: string) => showToast(text, 'warning'), [showToast])

  useEffect(() => {
    return () => {
      if (toastTimer.current) clearTimeout(toastTimer.current)
      downloadTimers.current.forEach(clearTimeout)
    }
  }, [])

  useNativeAppUpdate(Boolean(config), showNotice)
  const windowsUpdate = useWindowsUpdate()

  useEffect(() => {
    configRef.current = config ?? null
  }, [config])

  useEffect(() => {
    if (!browsePrefsLoaded) return
    void saveBrowsePrefs(browsePrefs)
  }, [browsePrefs, browsePrefsLoaded])

  const updateBrowsePrefs = useCallback((patch: Partial<BrowsePrefs>) => {
    setBrowsePrefs((previous) => ({ ...previous, ...patch }))
  }, [])

  useEffect(() => {
    if (Platform.OS !== 'web' || !search.open) return
    function onKey(event: KeyboardEvent) {
      if (event.key !== 'Escape') return
      event.preventDefault()
      search.closeSearch()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [search.closeSearch, search.open])

  const refreshJobsNow = useCallback(async () => {
    const cfg = configRef.current
    if (!cfg) {
      setJobs([])
      return
    }
    setJobs(await loadOutboxJobs(cfg))
  }, [])

  const refreshDevicesFor = useCallback(async (cfg: AuthConfig) => {
    try {
      const list = await listDevices(cfg)
      if (activeScopeRef.current !== accountScope(cfg)) return
      setDevices(list)
    } catch {
      // Mantém a última lista.
    }
  }, [])

  const refreshTargetsFor = useCallback(async (cfg: AuthConfig, force = false) => {
    const key = accountScope(cfg)
    if (!force && targetsKeyRef.current === key) return
    targetsKeyRef.current = key
    try {
      const list = await listTransferTargets(cfg)
      if (activeScopeRef.current !== key) return
      setTargets(list)
      setTargetUserId((previous) => {
        if (previous !== null && list.some((target) => target.id === previous)) return previous
        return list.find((target) => !target.current)?.id ?? list[0]?.id ?? null
      })
    } catch {
      // Sem a lista de contas o envio fica desabilitado até a próxima tentativa.
      if (targetsKeyRef.current === key) targetsKeyRef.current = null
    }
  }, [])

  const refreshTransfersFor = useCallback(async (cfg: AuthConfig, arrival?: string) => {
    const isCurrent = () => {
      const current = configRef.current
      return current?.token === cfg.token && accountScope(current) === accountScope(cfg)
    }
    if (!isCurrent()) return
    if (arrival && handledArrivals.current.has(arrival)) return
    if (arrival) {
      handledArrivals.current.add(arrival)
      if (handledArrivals.current.size > 200) {
        const oldest = handledArrivals.current.values().next().value
        if (oldest) handledArrivals.current.delete(oldest)
      }
    }
    const inFlight = transfersInFlightRef.current
    if (inFlight?.config.token === cfg.token && accountScope(inFlight.config) === accountScope(cfg)) {
      if (arrival) inFlight.arrivals.add(arrival)
      return inFlight.result
    }
    const arrivals = new Set<string>()
    const result = (async () => {
      try {
        let page = await listTransfers(cfg, { limit: 100 })
        if (!isCurrent()) return
        const present = new Set(page.transfers.map((transfer) => transfer.id))
        if ([...arrivals].some((id) => !present.has(id))) {
          // O push pode chegar depois de a consulta em curso capturar o histórico.
          arrivals.clear()
          page = await listTransfers(cfg, { limit: 100 })
          if (!isCurrent()) return
        }
        const previous = transferHistoryRef.current
        const sameSession = previous?.config.token === cfg.token &&
          accountScope(previous.config) === accountScope(cfg)
        let tail = sameSession ? previous.tail : []
        const now = Date.now()
        const boundary = page.next_cursor
          ? JSON.stringify([page.next_cursor, page.transfers.at(-1)?.id])
          : null
        const needsTail = boundary !== null &&
          (!sameSession || previous.boundary !== boundary || now - previous.refreshedAt >= 60_000)
        let complete = !needsTail
        if (needsTail) setTransferHistoryComplete(false)
        if (!boundary) {
          tail = []
          transferHistoryRef.current = { config: cfg, refreshedAt: now, boundary, tail }
        } else if (needsTail && Platform.OS !== 'ios' && sectionRef.current === 'transfer') {
          const seen = new Set(page.transfers.map((transfer) => transfer.id))
          const cursors = new Set<string>()
          let cursor = page.next_cursor
          tail = []
          while (cursor && !cursors.has(cursor)) {
            cursors.add(cursor)
            const next = await listTransfers(cfg, { limit: 100, cursor })
            if (!isCurrent()) return
            for (const transfer of next.transfers) {
              if (seen.has(transfer.id)) continue
              seen.add(transfer.id)
              tail.push(transfer)
            }
            cursor = next.next_cursor
          }
          if (cursor) throw new Error('O servidor repetiu uma página do histórico.')
          transferHistoryRef.current = { config: cfg, refreshedAt: now, boundary, tail }
          complete = true
        } else if (needsTail) {
          tail = []
        }
        const latestIds = new Set(page.transfers.map((transfer) => transfer.id))
        const history = [...page.transfers, ...tail.filter((transfer) =>
          !latestIds.has(transfer.id) && transfer.expires_at_ms > Date.now(),
        )]
        setTransfers(history)
        setTransferHistoryComplete(complete)
        setTransfersError(null)
        void saveCachedTransfers(cfg, history)
      } catch (error) {
        if (!isCurrent()) return
        setTransferHistoryComplete(false)
        setTransfersError(
          friendlyError(error, 'não foi possível atualizar o histórico do servidor'),
        )
      }
    })().finally(() => {
      if (transfersInFlightRef.current?.result === result) transfersInFlightRef.current = null
    })
    transfersInFlightRef.current = { config: cfg, arrivals, result }
    return result
  }, [])

  const refreshRoots = useCallback(async () => {
    const scope = activeScopeRef.current
    try {
      const payload = await getJson<{ roots: RootInfo[] }>('/api/roots')
      if (!scope || scope !== activeScopeRef.current) return
      setRoots(payload.roots)
      setRootsReady(true)
    } catch (error) {
      if (scope !== activeScopeRef.current) return
      setRootsReady(true)
      showToast(friendlyError(error, 'falha ao carregar pastas'), 'error')
    }
  }, [showToast])

  const runInboxSync = useCallback(async (cfg: AuthConfig, notify = false) => {
    if (Platform.OS === 'web') {
      setInboxError(null)
      return
    }
    if (inboxInFlightRef.current) return
    inboxInFlightRef.current = true
    setSyncingInbox(true)
    try {
      const result = await syncInbox({ notify })
      if (activeScopeRef.current !== accountScope(cfg)) return
      setInboxError(result.error)
      lastInboxSyncRef.current = Date.now()
    } finally {
      inboxInFlightRef.current = false
      setSyncingInbox(false)
    }
  }, [])

  const refreshAll = useCallback(
    async (cfg: AuthConfig) => {
      configureApi(cfg)
      await Promise.allSettled([
        refreshDevicesFor(cfg),
        refreshTargetsFor(cfg),
        refreshTransfersFor(cfg),
        refreshRoots(),
        runInboxSync(cfg),
        refreshJobsNow(),
      ])
    },
    [
      refreshDevicesFor,
      refreshJobsNow,
      refreshRoots,
      refreshTargetsFor,
      refreshTransfersFor,
      runInboxSync,
    ],
  )

  useEffect(() => {
    let active = true
    void (async () => {
      const [stored, access, prefs] = await Promise.all([
        loadConfig(),
        loadCloudflareAccess(),
        loadBrowsePrefs(),
      ])
      if (!active) return
      setBrowsePrefs(prefs)
      setBrowsePrefsLoaded(true)
      if (stored) configureApi(stored)
      if (stored && access && !sameOrigin(access.baseUrl, stored.serverUrl)) {
        await clearCloudflareAccess()
      }
      if (!active) return
      if (stored) {
        activeScopeRef.current = accountScope(stored)
        const [inbox, cachedTransfers, currentJobs] = await Promise.all([
          loadLocalInbox(stored),
          loadCachedTransfers(stored),
          loadOutboxJobs(stored),
        ])
        if (!active) return
        setLocalInbox(inbox)
        setTransfers(cachedTransfers)
        setJobs(currentJobs)
      } else {
        activeScopeRef.current = null
        setRootsReady(true)
      }
      configRef.current = stored
      setConfig(stored)
      if (stored) {
        await ensureAndroidChannels()
        await registerBackgroundTasks()
        void refreshAll(stored)
      }
    })()
    return () => {
      active = false
    }
  }, [refreshAll])

  useEffect(() => {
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
    const receiveSubscription = Platform.OS === 'android'
      ? Notifications.addNotificationReceivedListener((notification) => {
          const cfg = configRef.current
          const data = notification.request.content.data
          if (cfg && data?.type === 'cais_transfer' && typeof data.transfer_id === 'string') {
            void refreshTransfersFor(cfg, data.transfer_id)
          }
        })
      : null
    const responseSubscription = Notifications.addNotificationResponseReceivedListener(() => {
      setSection('transfer')
      const cfg = configRef.current
      if (cfg) void runInboxSync(cfg)
    })
    try {
      if (Notifications.getLastNotificationResponse()) setSection('transfer')
    } catch {
      // Sem resposta anterior.
    }
    return () => {
      receiveSubscription?.remove()
      responseSubscription.remove()
    }
  }, [refreshTransfersFor, runInboxSync])

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      appStateRef.current = state
      if (state !== 'active') return
      const cfg = configRef.current
      if (!cfg) return
      emitFilesCommand('refresh')
      void refreshJobsNow()
      void refreshDevicesFor(cfg)
      void refreshTransfersFor(cfg)
      void refreshRoots()
      void runInboxSync(cfg)
    })
    return () => subscription.remove()
  }, [refreshDevicesFor, refreshJobsNow, refreshRoots, refreshTransfersFor, runInboxSync])

  useEffect(() => {
    if (Platform.OS !== 'web' || !config) return
    const onOnline = () => {
      const cfg = configRef.current
      if (!cfg) return
      emitFilesCommand('refresh')
      void refreshJobsNow()
      void refreshDevicesFor(cfg)
      void refreshTargetsFor(cfg, true)
      void refreshTransfersFor(cfg)
      void runInboxSync(cfg)
    }
    window.addEventListener('online', onOnline)
    window.addEventListener(PWA_RECONNECT_EVENT, onOnline)
    return () => {
      window.removeEventListener('online', onOnline)
      window.removeEventListener(PWA_RECONNECT_EVENT, onOnline)
    }
  }, [config, refreshDevicesFor, refreshJobsNow, refreshTargetsFor, refreshTransfersFor, runInboxSync])

  useEffect(() => {
    if (!config) return
    let tick = 0
    const timer = setInterval(() => {
      const cfg = configRef.current
      if (!cfg || appStateRef.current !== 'active') return
      void refreshJobsNow()
      tick += 1
      if (Date.now() - lastInboxSyncRef.current > 30_000) void runInboxSync(cfg)
      if (section === 'transfer' && tick % 3 === 0) {
        void refreshTransfersFor(cfg)
      }
      if (section !== 'profile' && tick % 10 === 0) void refreshRoots()
    }, 4000)
    return () => clearInterval(timer)
  }, [config, refreshJobsNow, refreshRoots, refreshTransfersFor, runInboxSync, section])

  useEffect(() => {
    const cfg = configRef.current
    if (!cfg) return
    if (section === 'transfer') {
      void refreshDevicesFor(cfg)
      void refreshTargetsFor(cfg)
      void refreshTransfersFor(cfg)
      void runInboxSync(cfg)
    } else if (section === 'files' || section === 'profile') {
      void refreshRoots()
    }
  }, [refreshDevicesFor, refreshRoots, refreshTargetsFor, refreshTransfersFor, runInboxSync, section])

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
          const destination = new File(
            directory,
            `${Date.now()}-${Math.random().toString(36).slice(2, 7)}-${name}`,
          )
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
        if (configRef.current) setSection('transfer')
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

  async function handleLogin(
    serverUrl: string,
    username: string,
    password: string,
    accessToken?: string,
  ) {
    setLoginBusy(true)
    setLoginError(null)
    try {
      const normalized = normalizeServerUrl(serverUrl || defaultServerUrl())
      const accessInput =
        Platform.OS === 'web' ? undefined : accessToken?.trim() || undefined
      const deviceId = await getOrCreateDeviceId()
      const fallbackName =
        DeviceInfo.modelName ||
        (Platform.OS === 'android' ? 'Android' : Platform.OS === 'ios' ? 'iPhone' : 'Navegador')
      const result = await deviceLogin(
        {
          serverUrl: normalized,
          username: username.trim(),
          password,
          deviceId,
          name: fallbackName,
          platform: Platform.OS === 'web' ? 'web' : Platform.OS,
          appVersion: Constants.expoConfig?.version ?? '0.1.6',
        },
        accessInput ? { accessToken: accessInput } : undefined,
      )
      if (Platform.OS !== 'web') {
        if (accessInput) {
          await saveCloudflareAccess({ baseUrl: normalized, token: accessInput })
        } else {
          const storedAccess = await loadCloudflareAccess()
          if (storedAccess && !sameOrigin(storedAccess.baseUrl, normalized)) {
            await clearCloudflareAccess()
          }
        }
      }
      const nextConfig: AuthConfig = {
        serverUrl: normalized,
        token: result.token,
        deviceId: result.device.id,
        deviceName: result.device.name,
        username: result.user.username,
        role: result.user.role,
      }
      await saveConfig(nextConfig)
      configureApi(nextConfig)
      activeScopeRef.current = accountScope(nextConfig)
      targetsKeyRef.current = null
      transfersInFlightRef.current = null
      transferHistoryRef.current = null
      setTransferHistoryComplete(false)
      receivedBatchRef.current?.abort()
      receivedBatchRef.current = null
      setReceivedBatch(null)
      setFileBatch(null)
      handledArrivals.current.clear()
      inboxInFlightRef.current = false
      lastInboxSyncRef.current = 0
      transferActionBusyRef.current.clear()
      configRef.current = nextConfig
      setConfig(nextConfig)
      setDevices([])
      setJobs([])
      setTransfers([])
      setTransfersError(null)
      setLocalInbox([])
      setTargets([])
      setTargetUserId(null)
      setInboxError(null)
      const [inbox, cachedTransfers, currentJobs] = await Promise.all([
        loadLocalInbox(nextConfig),
        loadCachedTransfers(nextConfig),
        loadOutboxJobs(nextConfig),
      ])
      setLocalInbox(inbox)
      setTransfers(cachedTransfers)
      setJobs(currentJobs)
      setSection('photos')
      setFilesMode('browse')
      search.closeSearch()
      await ensureAndroidChannels()
      await registerBackgroundTasks()
      void refreshAll(nextConfig)
      if (Platform.OS !== 'web') {
        void registerPushToken(nextConfig).then((push) => {
          setPushMessage(push.error)
          if (!push.error) void refreshDevicesFor(nextConfig)
        })
      }
    } catch (failure) {
      setLoginError(friendlyError(failure, 'Não foi possível entrar.'))
    } finally {
      setLoginBusy(false)
    }
  }

  async function handleRename(name: string) {
    const cfg = configRef.current
    if (!cfg) return
    const updated = await updateMe(cfg, { name })
    const next = { ...cfg, deviceName: updated.name }
    await saveConfig(next)
    configRef.current = next
    setConfig(next)
    await refreshDevicesFor(next)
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
      } else if (Platform.OS !== 'web') {
        try {
          const permission = await Notifications.getPermissionsAsync()
          if (permission.status !== 'granted' && !permission.canAskAgain) {
            await Linking.openSettings()
          }
        } catch {
          // Sem acesso às configurações do sistema.
        }
      }
    } finally {
      setPushBusy(false)
    }
  }

  async function handleLogout() {
    setGalleryActive(false)
    if (configRef.current) pause(configRef.current)
    const cfg = configRef.current
    if (cfg) {
      try {
        await revokeMe(cfg)
      } catch {
        // Token local é apagado mesmo sem rede.
      }
    }
    await clearConfig()
    await clearCloudflareAccess()
    configureApi(null)
    configRef.current = null
    activeScopeRef.current = null
    targetsKeyRef.current = null
    transfersInFlightRef.current = null
    transferHistoryRef.current = null
    setTransferHistoryComplete(false)
    receivedBatchRef.current?.abort()
    receivedBatchRef.current = null
    setReceivedBatch(null)
    setFileBatch(null)
    handledArrivals.current.clear()
    inboxInFlightRef.current = false
    lastInboxSyncRef.current = 0
    transferActionBusyRef.current.clear()
    if (toastTimer.current) clearTimeout(toastTimer.current)
    setToast(null)
    downloadTimers.current.forEach(clearTimeout)
    downloadTimers.current.clear()
    setLocalOpen(false)
    pendingBrowserAcks.current.clear()
    setDownloads({})
    setConfig(null)
    setDevices([])
    setJobs([])
    setTransfers([])
    setTransfersError(null)
    setRoots([])
    setDraftFiles([])
    setLocalInbox([])
    setTargets([])
    setTargetUserId(null)
    setInboxError(null)
    setPushMessage(null)
    setOpenTargetRequest(null)
    search.closeSearch()
    setSection('photos')
    setFilesMode('browse')
  }

  async function handlePickFiles() {
    setPicking(true)
    setSendError(null)
    try {
      const files = await pickFiles()
      if (files.length > 0) setDraftFiles((previous) => [...previous, ...files])
    } catch (failure) {
      setSendError(
        friendlyError(failure, 'Não foi possível escolher o arquivo. Tente novamente.'),
      )
    } finally {
      setPicking(false)
    }
  }

  async function handleAddTreeFile(input: TreeFileDragPayload) {
    if (Platform.OS !== 'web') return
    const sourceUrl = apiUrl(rawUrl(input.root, input.path))
    if (draftFiles.some((file) => file.uri === sourceUrl)) {
      showToast('Esse arquivo já está na transferência.')
      return
    }
    setSendError(null)
    try {
      const file = await shareFileFromServer(input)
      setDraftFiles((previous) =>
        previous.some((item) => item.uri === file.uri) ? previous : [...previous, file],
      )
    } catch (failure) {
      setSendError(
        friendlyError(failure, 'Não foi possível adicionar o arquivo à transferência.'),
      )
    }
  }

  async function handleSend() {
    const cfg = configRef.current
    const target = targets.find((item) => item.id === targetUserId)
    if (!cfg || !target || draftFiles.length === 0 || sending) return
    setSending(true)
    setSendError(null)
    try {
      const outcome = await sendFilesToDevice(cfg, draftFiles, target)
      await refreshJobsNow()
      if (outcome.failures.length > 0) {
        setSendError(`Não foi possível enviar: ${outcome.failures.join(' · ')}`)
      }
      if (outcome.startedFileIds.length > 0) {
        const sent = new Set(outcome.startedFileIds)
        setDraftFiles((previous) => previous.filter((file) => !sent.has(file.id)))
      }
      void refreshTransfersFor(cfg)
    } catch (failure) {
      setSendError(friendlyError(failure, 'Não foi possível enviar o arquivo agora.'))
    } finally {
      setSending(false)
    }
  }

  async function handleCancelJob(id: string) {
    const cfg = configRef.current
    if (!cfg) return
    try {
      await cancelOutboxJob(cfg, id)
      await refreshJobsNow()
      void refreshTransfersFor(cfg)
    } catch (failure) {
      setSendError(friendlyError(failure, 'Não foi possível cancelar o envio agora.'))
    }
  }

  async function handleRetryJob(id: string) {
    const cfg = configRef.current
    if (!cfg) return
    const ok = await retryOutboxJob(cfg, id)
    if (!ok) {
      setSendError(
        'Arquivo indisponível. O arquivo original não está mais disponível; escolha o arquivo de novo.',
      )
      return
    }
    setSendError(null)
    await refreshJobsNow()
  }

  function reportTransferError(title: string, failure: unknown, fallback: string) {
    const message = friendlyError(failure, fallback)
    if (Platform.OS === 'web') showToast(`${title}: ${message}`, 'error')
    else Alert.alert(title, message)
  }

  function claimTransferAction(key: string): boolean {
    if (transferActionBusyRef.current.has(key)) return false
    transferActionBusyRef.current.add(key)
    return true
  }

  function releaseTransferAction(key: string) {
    transferActionBusyRef.current.delete(key)
  }

  function fileDownloadKey(root: string, path: string) {
    return JSON.stringify([root, path])
  }

  function sessionIsCurrent(cfg: AuthConfig) {
    const current = configRef.current
    return current?.token === cfg.token && accountScope(current) === accountScope(cfg)
  }

  async function runDownload(
    cfg: AuthConfig,
    key: string,
    name: string,
    download: (onProgress: DownloadProgress, destination: DownloadDestination) => Promise<DownloadResult>,
    afterSave?: (result: DownloadResult) => Promise<void>,
    batch?: BatchDestination,
  ) {
    if (!claimTransferAction(key)) return
    function feedback(text: string, tone: DownloadFeedback['tone'], percent?: number | null) {
      if (!sessionIsCurrent(cfg)) return
      clearTimeout(downloadTimers.current.get(key))
      downloadTimers.current.delete(key)
      setDownloads((previous) => ({ ...previous, [key]: { name, text, tone, percent, origin: section } }))
      if (tone !== 'progress') {
        downloadTimers.current.set(key, setTimeout(() => {
          downloadTimers.current.delete(key)
          setDownloads(({ [key]: _expired, ...remaining }) => remaining)
        }, 5000))
      }
    }

    const finishDesktopTransfer = beginDesktopTransfer()
    feedback('Preparando download…', 'progress')
    let destination: DownloadDestination | null = null
    try {
      destination = batch ? await destinationInFolder(batch.folder, name) : await chooseDownloadDestination(name)
      if (destination === null) {
        if (sessionIsCurrent(cfg)) setDownloads(({ [key]: _canceled, ...remaining }) => remaining)
        return 'canceled' as const
      }
      if (!sessionIsCurrent(cfg) || (batch && !batch.active())) {
        if (sessionIsCurrent(cfg)) feedback('Download cancelado.', 'error')
        return 'canceled' as const
      }
      const result = await download((percent, bytes, saving) => {
        const label = saving ? 'Salvando' : 'Baixando'
        const progress = percent !== null ? ` ${percent}%` : bytes === undefined ? '…' : ` · ${formatBytes(bytes)}`
        if (!batch || batch.active()) feedback(label + progress, 'progress', percent)
      }, destination)
      feedback(downloadSavedMessage(result), 'success')
      try {
        if (sessionIsCurrent(cfg)) await afterSave?.(result)
      } catch {
        // A entrega já ocorreu. A próxima ação pode repetir a persistência.
      }
      return 'saved' as const
    } catch (failure) {
      if (batch?.signal.aborted) {
        feedback('Download cancelado.', 'error')
        return 'canceled' as const
      }
      feedback(friendlyError(failure, 'Não foi possível baixar. Tente novamente.'), 'error')
      return 'failed' as const
    } finally {
      if (destination) await releaseDownloadDestination(destination).catch(() => undefined)
      finishDesktopTransfer()
      if (sessionIsCurrent(cfg)) releaseTransferAction(key)
    }
  }

  async function downloadFileAt(root: string, path: string, name: string, size: number, batch?: BatchDestination) {
    const cfg = config
    if (!cfg || !sessionIsCurrent(cfg)) return 'canceled'
    const key = fileDownloadKey(root, path)
    return runDownload(cfg, key, name, async (onProgress, destination) => {
      const headers = await authHeadersForConfig(cfg)
      if (!sessionIsCurrent(cfg)) throw new Error('Sessão encerrada.')
      return downloadServerFile(apiUrl(rawUrl(root, path)), headers, name, undefined, onProgress, () => sessionIsCurrent(cfg) && (!batch || batch.active()), destination, size, batch?.signal)
    }, undefined, batch)
  }

  const handleDownloadFile: DownloadFileAction = async (root, path, name, size) => {
    const result = await downloadFileAt(root, path, name, size)
    if (result === 'canceled') return result
  }

  async function handleDownloadTransfer(transfer: Transfer, batch?: BatchDestination) {
    const cfg = configRef.current
    if (!cfg) return
    const key = `download:${transfer.id}`
    let cached: File | undefined
    const active = () => sessionIsCurrent(cfg) && (!batch || batch.active())
    return runDownload(cfg, key, transfer.file_name, async (onProgress, destination) => {
      let result: DownloadResult
      if (Platform.OS === 'web') {
        const saved = pendingBrowserAcks.current.get(key)
        if (saved) return saved
        const headers = await authHeadersForConfig(cfg)
        if (!sessionIsCurrent(cfg)) throw new Error('Sessão encerrada.')
        result = await downloadServerFile(
          transferDownloadUrl(cfg, transfer.id), headers, transfer.file_name, transfer.mime_type, onProgress, active, destination, transfer.size, batch?.signal,
        )
      } else {
        cached = await downloadIncomingTransfer(cfg, transfer, onProgress, batch?.signal)
        if (!sessionIsCurrent(cfg)) throw new Error('Sessão encerrada.')
        result = await saveLocalFileForDownload(cached.uri, transfer.file_name, transfer.mime_type, destination, onProgress, active)
      }
      if (Platform.OS === 'web' && !isWindowsDesktop && sessionIsCurrent(cfg)) {
        pendingBrowserAcks.current.set(key, result)
      }
      return result
    }, async (result) => {
      if (cached) {
        const updated = await cacheIncomingTransfer(cfg, transfer, cached, result.uri)
        if (sessionIsCurrent(cfg)) setLocalInbox(updated)
      }
      if (!sessionIsCurrent(cfg)) return
      if (await confirmIncomingTransfer(cfg, transfer.id) && sessionIsCurrent(cfg)) {
        pendingBrowserAcks.current.delete(key)
      }
      if (!batch && sessionIsCurrent(cfg)) void refreshTransfersFor(cfg)
    }, batch)
  }

  async function handleShareTransfer(transfer: Transfer) {
    const cfg = configRef.current
    if (!cfg) return
    const key = `share:${transfer.id}`
    if (!claimTransferAction(key)) return
    try {
      const headers = await authHeadersForConfig(cfg)
      const result = await shareServerFile(
        transferDownloadUrl(cfg, transfer.id),
        headers,
        transfer.file_name,
        transfer.mime_type,
      )
      if (result.canceled) return
      if (result.shared) {
        showToast('Arquivo compartilhado.')
        await confirmIncomingTransfer(cfg, transfer.id)
        if (Platform.OS !== 'web') {
          const scope = accountScope(cfg)
          if (activeScopeRef.current === scope) {
            setLocalInbox(await loadLocalInbox(cfg))
          }
        }
        void refreshTransfersFor(cfg)
      }
    } catch (failure) {
      reportTransferError(
        'Não foi possível compartilhar',
        failure,
        'Tente novamente ou use Baixar para salvar.',
      )
    } finally {
      releaseTransferAction(key)
    }
  }

  async function handleOpenTransfer(transfer: Transfer) {
    const cfg = configRef.current
    if (!cfg || Platform.OS === 'web') return
    const key = `download:${transfer.id}`
    if (!claimTransferAction(key)) return
    try {
      const file = await downloadIncomingTransfer(cfg, transfer)
      await cacheIncomingTransfer(cfg, transfer, file)
      await confirmIncomingTransfer(cfg, transfer.id)
      const scope = accountScope(cfg)
      if (activeScopeRef.current === scope) {
        setLocalInbox(await loadLocalInbox(cfg))
        void refreshTransfersFor(cfg)
      }
      const previewable = await File.canPreview(file, { mimeType: transfer.mime_type })
      if (previewable) {
        await File.preview(file, {
          title: transfer.file_name,
          mimeType: transfer.mime_type,
        })
      } else {
        await shareLocalFile(file.uri, transfer.file_name, transfer.mime_type)
      }
    } catch (failure) {
      reportTransferError(
        'Não foi possível abrir',
        failure,
        'Use Compartilhar para abrir em outro app.',
      )
    } finally {
      releaseTransferAction(key)
    }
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
      else await shareLocalFile(file.uri, item.fileName, item.mimeType)
    } catch (failure) {
      reportTransferError(
        'Não foi possível abrir',
        failure,
        'Use Compartilhar para abrir em outro app.',
      )
    }
  }

  async function handleDownloadInboxItem(item: LocalInboxItem, batch?: BatchDestination) {
    if (Platform.OS === 'web') return
    const cfg = configRef.current
    if (!cfg) return
    const key = `download:${item.transferId}`
    const active = () => sessionIsCurrent(cfg) && (!batch || batch.active())
    return runDownload(cfg, key, item.fileName, async (onProgress, destination) => {
      const file = new File(item.localPath)
      if (!file.exists) throw new Error('Arquivo ausente. Use Baixar no Histórico para buscar o arquivo de novo.')
      return saveLocalFileForDownload(file.uri, item.fileName, item.mimeType, destination, onProgress, active)
    }, async (result) => {
      const updated = await updateLocalInbox(cfg, (items) => items.map((current) =>
        current.transferId === item.transferId ? { ...current, savedToDownloadsUri: result.uri } : current,
      ))
      if (sessionIsCurrent(cfg)) {
        setLocalInbox(updated)
      }
    }, batch)
  }


  async function runDownloadBatch<T>(
    items: T[],
    download: (item: T, batch: BatchDestination) => Promise<unknown>,
    update: (done: number, failed: T[], canceled: T[], running: boolean) => void,
    alreadySaved = 0,
  ) {
    const cfg = configRef.current
    if (!cfg || receivedBatchRef.current || items.length === 0) return
    const run = new AbortController()
    receivedBatchRef.current = run
    const active = () => receivedBatchRef.current === run && !run.signal.aborted && sessionIsCurrent(cfg)
    let folder: DownloadFolder | null = null
    let done = alreadySaved
    let started = false
    const failed: T[] = []
    const canceled: T[] = []
    const report = (running: boolean) => {
      if (receivedBatchRef.current === run && sessionIsCurrent(cfg)) {
        update(done, [...failed], [...canceled], running)
      }
    }
    try {
      folder = await chooseDownloadFolder()
      if (!folder || !active()) return
      started = true
      report(true)
      const destination = folder
      let cursor = 0
      const worker = async () => {
        while (active() && cursor < items.length) {
          const item = items[cursor++]!
          const batch = { folder: destination, active, signal: run.signal }
          const outcome = await download(item, batch)
          if (outcome === 'saved') done += 1
          else if (outcome === 'canceled' || run.signal.aborted) canceled.push(item)
          else failed.push(item)
          report(true)
        }
      }
      await Promise.all([worker(), worker()])
      canceled.push(...items.slice(cursor))
    } catch (error) {
      if (sessionIsCurrent(cfg)) reportTransferError('Falha ao baixar arquivos', error, 'Escolha outro destino.')
    } finally {
      if (folder) await releaseDownloadFolder(folder).catch(() => undefined)
      if (receivedBatchRef.current === run) {
        if (started) report(false)
        receivedBatchRef.current = null
      }
    }
  }

  async function downloadReceivedDay(day: string, items: ReceivedDownload[], retry: boolean) {
    const cfg = configRef.current
    if (!transferHistoryComplete) return
    const previous = retry && receivedBatch?.day === day ? receivedBatch : null
    const pending = previous ? [...previous.failed, ...previous.canceled] : items
    const total = previous?.total ?? items.length
    await runDownloadBatch(pending,
      (item, batch) => 'item' in item
        ? handleDownloadInboxItem(item.item, batch)
        : handleDownloadTransfer(item.transfer, batch),
      (done, failed, canceled, running) => setReceivedBatch({ day, total, done, running, failed, canceled }),
      previous?.done,
    )
    if (cfg && sessionIsCurrent(cfg)) void refreshTransfersFor(cfg)
  }

  async function handleShareInboxItem(item: LocalInboxItem) {
    try {
      const result = await shareLocalFile(item.localPath, item.fileName, item.mimeType)
      if (result.canceled) return
      if (result.shared) showToast('Arquivo compartilhado.')
    } catch (failure) {
      reportTransferError('Não foi possível compartilhar', failure, 'Tente novamente.')
    }
  }

  function navigateTree(root: string, path: string) {
    setLocalOpen(false)
    setSection('files')
    setFilesMode('browse')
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

  function handleOpenSearchResult(root: string, item: SearchItem) {
    navigateTree(root, item.kind === 'directory' ? item.path : parentPath(item.path))
    if (item.kind !== 'directory') {
      setOpenTargetRequest({
        root,
        item: {
          path: item.path,
          name: item.name,
          display_name: item.display_name || item.name,
          unsafe_name: item.unsafe_name ?? false,
          kind: item.kind,
          size: item.size,
          modified_ms: item.modified_ms,
        },
      })
    }
  }

  function navigateSection(next: Section) {
    showBackup(false)
    search.closeSearch()
    setSection(next)
    setLocalOpen(false)
    if (next === 'files') setFilesMode('browse')
  }

  useEffect(() => {
    if (Platform.OS !== 'android') return
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if(backupOpen){showBackup(false);return true}
      if (localOpen && section === 'files' && !search.open) {
        if (!localBack.current?.()) setLocalOpen(false)
        return true
      }
      const action = resolveAndroidBack({
        searchOpen: search.open,
        section,
        filesMode,
        folderPath: pane.path,
      })
      if (action.type === 'close-search') {
        search.closeSearch()
        return true
      }
      if (action.type === 'files-browse') {
        setFilesMode('browse')
        return true
      }
      if (action.type === 'parent-folder') {
        pane.navigate(action.path)
        return true
      }
      if (action.type === 'photos') {
        navigateSection('photos')
        return true
      }
      return false
    })
    return () => subscription.remove()
  }, [backupOpen, filesMode, localOpen, pane.navigate, pane.path, search.closeSearch, search.open, section])

  const sendProps = {
    targets,
    jobs,
    draftFiles,
    targetUserId,
    picking,
    sending,
    sendError,
    onSelectTarget: setTargetUserId,
    onPickFiles: () => void handlePickFiles(),
    onRemoveFile: (id: string) =>
      setDraftFiles((previous) => previous.filter((file) => file.id !== id)),
    onSend: () => void handleSend(),
    onCancelJob: (id: string) => void handleCancelJob(id),
  }

  const currentDevice = devices.find((device) => device.current) ?? null
  const updateFailure = updateFailureMessage(update.status)

  // Ao voltar das configurações do sistema com a permissão concedida, registra
  // o push automaticamente para fechar a exigência de ativação.
  useEffect(() => {
    if (!config || !requiresPushActivation(Platform.OS, currentDevice)) return
    const subscription = AppState.addEventListener('change', (state) => {
      if (state !== 'active') return
      const cfg = configRef.current
      if (!cfg) return
      void Notifications.getPermissionsAsync()
        .then((permission) => {
          if (permission.status !== 'granted') return null
          return registerPushToken(cfg)
        })
        .then((result) => {
          if (!result || result.error) return
          setPushMessage(null)
          void refreshDevicesFor(cfg)
        })
        .catch(() => {
          // O aviso obrigatório continua até a notificação estar ativa.
        })
    })
    return () => subscription.remove()
  }, [config, currentDevice, refreshDevicesFor])

  useEffect(() => {
    if (!isAdmin || !updateFailure) {
      lastUpdateFailureRef.current = null
      return
    }
    if (lastUpdateFailureRef.current === updateFailure) return
    lastUpdateFailureRef.current = updateFailure
    showNotice(`Atualização automática: ${updateFailure}`)
  }, [isAdmin, updateFailure, showNotice])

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
          onLogin={(serverUrl, username, password, accessToken) =>
            void handleLogin(serverUrl, username, password, accessToken)
          }
          onClearError={() => setLoginError(null)}
        />
        <View pointerEvents="box-none" style={styles.toastHost}>
          <PwaStatus />
          {windowsUpdate ? <Toast {...windowsUpdate} /> : null}
        </View>
      </View>
    )
  }

  const content = (() => {
    if(backupOpen)return <ScrollView keyboardShouldPersistTaps="handled"><Backup config={config} onBack={()=>showBackup(false)}/></ScrollView>
    switch (section) {
      case 'photos':
      case 'albums':
        return <Library key={section} section={section} config={config} />
      case 'files':
        if (filesMode === 'trash') {
          return (
            <TrashSection
              onBack={() => setFilesMode('browse')}
              onChanged={() => {
                emitFilesCommand('refresh')
              }}
            />
          )
        }
        return (
          <FileBrowser
            key={JSON.stringify(roots.map(r => r.name))}
            isAdmin={isAdmin}
            roots={roots}
            rootsReady={rootsReady}
            pane={pane}
            treeVersion={treeVersion}
            openTarget={openTargetRequest}
            onOpenTargetHandled={() => setOpenTargetRequest(null)}
            onTreeInvalidate={invalidateTree}
            browsePrefs={browsePrefs}
            onBrowsePrefsChange={updateBrowsePrefs}
            desktopTree={desktop}
            onRefreshRoots={refreshRoots}
            onOpenTrash={() => setFilesMode('trash')}
            onOpenProfile={() => setSection('profile')}
            localOpen={localOpen}
            consumeLocalFolder={() => setLocalFolder(undefined)}
            localFolder={localFolder}
            localBack={localBack}
            onLocalOpen={setLocalOpen}
            fileBatch={fileBatch}
            onCancelDownloadBatch={() => receivedBatchRef.current?.abort()}
            onDownloadFiles={(root, path, entries, retry) => {
              const previous = retry && fileBatch?.root === root && fileBatch.path === path ? fileBatch : null
              const files = previous ? [...previous.failed, ...previous.canceled] : entries.filter((entry) => entry.kind === 'file')
              void runDownloadBatch(files,
                (entry, batch) => downloadFileAt(root, joinPath(path, entry.name), entry.name, entry.size, batch),
                (done, failed, canceled, running) => setFileBatch({ root, path, total: previous?.total ?? files.length, done, running, failed, canceled }),
                previous?.done,
              )
            }}
            onDownloadFile={handleDownloadFile}
            getDownloadFeedback={(root, path) => downloads[fileDownloadKey(root, path)]}
            onToast={(message, tone) => showToast(message, tone)}
          />
        )
      case 'transfer':
        return (
          <TransferScreen
            targets={targets}
            jobs={jobs}
            transfers={transfers}
            draftFiles={draftFiles}
            targetUserId={targetUserId}
            picking={picking}
            sending={sending}
            sendError={sendError}
            inboxItems={localInbox}
            inboxSyncing={syncingInbox}
            inboxError={inboxError}
            transfersError={transfersError}
            transferHistoryComplete={transferHistoryComplete}
            desktop={desktop}
            currentUsername={config.username}
            onSelectTarget={setTargetUserId}
            onPickFiles={() => void handlePickFiles()}
            onRemoveFile={(id) =>
              setDraftFiles((previous) => previous.filter((file) => file.id !== id))
            }
            onSend={() => void handleSend()}
            onCancelJob={(id) => void handleCancelJob(id)}
            onRetryJob={(id) => void handleRetryJob(id)}
            getDownloadFeedback={(id) => downloads[`download:${id}`]}
            onDownloadTransfer={(transfer) => void handleDownloadTransfer(transfer)}
            onShareTransfer={(transfer) => void handleShareTransfer(transfer)}
            onOpenTransfer={(transfer) => void handleOpenTransfer(transfer)}
            receivedBatch={receivedBatch}
            onDownloadDay={(day, items, retry) => void downloadReceivedDay(day, items, retry)}
            onCancelDay={() => {
              receivedBatchRef.current?.abort()
            }}
            onDownloadInbox={(item) => void handleDownloadInboxItem(item)}
            onOpenInbox={(item) => void handleOpenInboxItem(item)}
            onShareInbox={(item) => void handleShareInboxItem(item)}
            onDropTreeFile={(file) => void handleAddTreeFile(file)}
          />
        )
      case 'profile':
        return (
          <SettingsSection
            onOpenFiles={() => navigateSection('files')}
            onOpenLocal={(folder) => { navigateSection('files'); setLocalFolder(folder); setLocalOpen(true) }}
            onOpenRoot={(root) => navigateTree(root, '')}
            config={config}
            desktop={desktop}
            onRootsChanged={async () => {
              await refreshRoots()
              emitFilesCommand('refresh')
            }}
            onRenameDevice={handleRename}
            onUsersChanged={() => {
              const cfg = configRef.current
              if (cfg) void refreshDevicesFor(cfg)
            }}
            onLogout={() => setLogoutConfirmOpen(true)}
            updateStatus={update.status}
            updateLoaded={update.loaded}
          />
        )
      default:
        return null
    }
  })()

  const treeVisible = desktop && roots.length > 0 && section === 'transfer' && !backupOpen
  const desktopSearchWidth = Math.min(340, Math.max(150, width - 1060 - control.height - 4))
  const headerGap = 4
  const searchAnchorLeft = Math.max(
    26,
    width -
      26 -
      headerUserWidth -
      headerGap -
      2 * control.height -
      2 * headerGap -
      desktopSearchWidth,
  )
  // No celular, a logo continua visível; durante a busca o cabeçalho usa
  // menos respiro e o avatar de perfil dá lugar ao campo para a busca caber.
  const mobileSearchWidth = Math.max(120, width - 156)
  const toggleSearch = () => {
    if (search.open) search.closeSearch()
    else search.openSearch()
  }

  return (
    <View style={[styles.root, { paddingTop: insets.top }]}>
      <BackupNavigation.Provider value={() => {
        search.closeSearch()
        showBackup(true)
      }}>
      <Nuvem />
      {desktop ? (
        <View testID="desktop-header" style={styles.topHeader}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Ir para Fotos"
            onPress={() => navigateSection('photos')}
            style={[styles.brand, styles.brandDesktop]}
          >
            <Image
              source={require('../assets/splash-logo.png')}
              style={[styles.brandIcon, styles.brandIconDesktop]}
            />
            <Text
              style={[styles.brandName, styles.brandNameDesktop, { color: 'white' }]}
            >
              Cais
            </Text>
          </Pressable>
          <View testID="desktop-top-nav" style={styles.topNav} accessibilityRole="tablist">
            {NAV.map((item) => {
              const active = section === item.id
              const badge =
                item.id === 'transfer' && localInbox.length > 0 ? localInbox.length : 0
              return (
                <Pressable
                  key={item.id}
                  accessibilityRole="tab"
                  accessibilityLabel={item.label}
                  accessibilityState={{ selected: active }}
                  aria-selected={active}
                  onPress={() => navigateSection(item.id)}
                  style={({ pressed }) => [
                    styles.topNavItem,
                    active && { backgroundColor: 'white' },
                    { opacity: pressed ? 0.7 : 1 },
                  ]}
                >
                  <Ionicons
                    name={active ? item.activeIcon : item.icon}
                    size={14}
                    color={active ? brandBlue : 'white'}
                  />
                  <Text
                    style={[styles.topNavLabel, { color: active ? brandBlue : 'white' }]}
                  >
                    {item.label}
                  </Text>
                  {badge > 0 ? (
                    <View style={styles.badge}>
                      <Text style={styles.badgeText}>{badge > 99 ? '99+' : badge}</Text>
                    </View>
                  ) : null}
                </Pressable>
              )
            })}
          </View>
          <View style={[styles.headerRight, styles.headerRightDesktop]}>
            {roots.length || isAdmin ? <><HeaderSearchField controller={search} targetWidth={desktopSearchWidth} />
            <IconButton
              icon={search.open ? 'close' : 'search-outline'}
              label={search.open ? 'Fechar busca' : 'Buscar arquivos'}
              color="white"
              onPress={toggleSearch}
            /></> : null}
            <BackupShortcut config={config} />
            <View
              style={styles.headerUser}
              accessibilityLabel={`Usuário atual: ${config.username}`}
              onLayout={(event) => setHeaderUserWidth(event.nativeEvent.layout.width)}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Perfil"
                onPress={() => navigateSection('profile')}
                style={({ pressed }) => [
                  styles.avatarButton,
                  styles.avatarButtonDesktop,
                  { opacity: pressed ? 0.7 : 1 },
                ]}
              >
                <View
                  style={[
                    styles.avatar,
                    styles.avatarDesktop,
                    { backgroundColor: colors.accentSoft },
                  ]}
                >
                  <Text
                    style={[
                      styles.avatarText,
                      styles.avatarTextDesktop,
                      { color: colors.accent },
                    ]}
                  >
                    {initials(config.username)}
                  </Text>
                </View>
              </Pressable>
              <View style={{ minWidth: 0 }}>
                <Text style={[styles.userName, styles.userNameDesktop]} numberOfLines={1}>
                  {config.username}
                </Text>
                <Text style={[styles.userSub, styles.userSubDesktop]} numberOfLines={1}>
                  {isAdmin ? 'Administrador' : 'Conta comum'}
                </Text>
              </View>
            </View>
          </View>
        </View>
      ) : null}

      {!desktop && (
        <View
          testID="mobile-header"
          style={[
            styles.brand,
            styles.mobileHeader,
            search.open ? styles.mobileHeaderSearching : { paddingHorizontal: 18 },
            { height: 54 },
          ]}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Ir para Fotos"
            onPress={() => navigateSection('photos')}
            style={[styles.brand, search.open && styles.brandSearching]}
          >
            <Image
              source={require('../assets/splash-logo.png')}
              style={[styles.brandIcon, search.open && styles.brandIconSearching]}
            />
            <Text
              style={[
                styles.brandName,
                search.open && styles.brandNameSearching,
                { color: 'white' },
              ]}
            >
              Cais
            </Text>
          </Pressable>
          <View style={{ flex: 1 }} />
          {roots.length || isAdmin ? <><HeaderSearchField controller={search} targetWidth={mobileSearchWidth} />
          <IconButton
            icon={search.open ? 'close' : 'search-outline'}
            label={search.open ? 'Fechar busca' : 'Buscar arquivos'}
            color="white"
            onPress={toggleSearch}
          /></> : null}
          {!search.open ? <BackupShortcut config={config} /> : null}
          {!search.open ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Perfil"
              onPress={() => navigateSection('profile')}
              style={({ pressed }) => [
                styles.avatarButton,
                styles.mobileAvatarButton,
                { opacity: pressed ? 0.7 : 1 },
              ]}
            >
              <View style={[styles.avatar, { backgroundColor: colors.accentSoft }]}>
                <Text style={[styles.avatarText, { color: colors.accent }]}>
                  {initials(config.username)}
                </Text>
              </View>
            </Pressable>
          ) : null}
        </View>
      )}
      <KeyboardAvoidingView
        testID="keyboard-avoid-view"
        style={styles.bodyArea}
        behavior={Platform.OS === 'ios' ? 'padding' : Platform.OS === 'android' ? 'height' : undefined}
      >
      <View style={[styles.body, !desktop && styles.bodyMobile, desktop && styles.bodyDesktop]}>
        {treeVisible ? (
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
                onNavigate={navigateTree}
                onFilePress={(root, path, entry) => {
                  if (section === 'transfer') {
                    void handleAddTreeFile({
                      root,
                      path,
                      name: entry.name,
                      size: entry.size,
                    })
                    return
                  }
                  emitOpenTarget({
                    root,
                    item: {
                      path,
                      name: entry.name,
                      display_name: entry.display_name || entry.name,
                      unsafe_name: entry.unsafe_name ?? false,
                      kind: entry.kind,
                      size: entry.size,
                      modified_ms: entry.modified_ms,
                    },
                  })
                }}
                allowFileDrag={section === 'transfer'}
                version={treeVersion}
              />
            </View>
          </View>
        ) : null}

        <View
          testID="app-main"
          style={[
            styles.main,
            section === 'transfer' && styles.mainOverlay,
          ]}
        >
          <View style={styles.section}>{content}</View>
        </View>
      </View>
      <HeaderSearchResults
        controller={search}
        desktop={desktop}
        anchorLeft={desktop ? searchAnchorLeft : undefined}
        anchorWidth={desktop ? desktopSearchWidth : undefined}
      />
      </KeyboardAvoidingView>

      {!desktop ? (
        <View
          testID="tab-bar"
          style={[
            styles.tabBar,
            { paddingBottom: Math.max(insets.bottom, 4) },
          ]}
        >
          {NAV.map((item) => {
            const active = section === item.id
            const badge = item.id === 'transfer' && localInbox.length > 0 ? localInbox.length : 0
            return (
              <Pressable
                key={item.id}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                aria-selected={active}
                accessibilityLabel={item.label}
                onPress={() => navigateSection(item.id)}
                style={[styles.tab, item.id === 'transfer' && { flex: 1.38 }]}
              >
                <View
                  testID={`tab-icon-${item.id}`}
                  style={active ? styles.tabIconActive : styles.tabIcon}
                >
                  <Ionicons
                    name={active ? item.activeIcon : item.icon}
                    size={20}
                    color={active ? brandBlue : 'white'}
                  />
                  {badge > 0 ? (
                    <View style={styles.badge}>
                      <Text style={styles.badgeText}>{badge > 99 ? '99+' : badge}</Text>
                    </View>
                  ) : null}
                </View>
                <Text
                  numberOfLines={1} adjustsFontSizeToFit style={[styles.tabLabel, item.id === 'transfer' && { fontSize: width < 380 ? 10 : 11 }]}
                >
                  {item.label}
                </Text>
              </Pressable>
            )
          })}
        </View>
      ) : null}

      {requiresPushActivation(Platform.OS, currentDevice) ? (
        <ModalPanel
          visible
          title="Ative as notificações"
          subtitle={config.deviceName}
          onClose={() => undefined}
          dismissible={false}
          compact
          footer={
            <>
              {pushMessage ? (
                <GhostButton
                  title="Sair da conta"
                  icon="log-out-outline"
                  tone="danger"
                  onPress={() => setLogoutConfirmOpen(true)}
                />
              ) : null}
              {pushMessage ? (
                <GhostButton
                  title="Abrir configurações"
                  icon="settings-outline"
                  onPress={() => void Linking.openSettings()}
                />
              ) : null}
              <PrimaryButton
                title={pushBusy ? 'Ativando…' : 'Ativar notificações'}
                icon="notifications-outline"
                compact
                loading={pushBusy}
                onPress={() => void handleEnablePush()}
              />
            </>
          }
        >
          <Text style={{ color: colors.ink, fontSize: 14, lineHeight: 20 }}>
            As notificações são obrigatórias para avisar quando um arquivo chega. Ative para
            continuar.
          </Text>
          {pushMessage ? <Notice text={pushMessage} tone="error" /> : null}
        </ModalPanel>
      ) : null}

      <ModalPanel
        visible={logoutConfirmOpen}
        title="Sair da conta?"
        subtitle={config.username}
        onClose={() => setLogoutConfirmOpen(false)}
        compact
        footer={
          <>
            <GhostButton title="Cancelar" onPress={() => setLogoutConfirmOpen(false)} />
            <PrimaryButton
              title="Sair"
              icon="log-out-outline"
              tone="danger"
              compact
              onPress={() => {
                setLogoutConfirmOpen(false)
                void handleLogout()
              }}
            />
          </>
        }
      >
        <Notice
          icon="log-out-outline"
          text="O aparelho deixa de receber envios. Os arquivos já baixados continuam no aparelho."
        />
      </ModalPanel>
      <View pointerEvents="box-none" style={styles.toastHost}>
        <PwaStatus serverUrl={config.serverUrl} />
        {windowsUpdate ? <Toast {...windowsUpdate} /> : null}
        {toast ? <Toast text={toast.text} tone={toast.tone} /> : null}
        {downloadFeedback}
      </View>
      </BackupNavigation.Provider>
    </View>
  )
}

function makeStyles(colors: AppColors) {
  return StyleSheet.create({
    root: { flex: 1, backgroundColor: colors.bg },
    loading: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      gap: 12,
      backgroundColor: colors.bg,
    },
    loadingText: { color: colors.muted, fontSize: 14 },
    topHeader: {
      height: 64,
      justifyContent: 'space-between',
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: 26,
      gap: spacing.sm,
    },
    brand: { flexDirection: 'row', alignItems: 'center', gap: 10 },
    brandDesktop: { flex: 1, minWidth: 0, gap: 8 },
    brandSearching: { gap: 6 },
    brandIcon: { width: 34, height: 34, borderRadius: 10 },
    brandIconDesktop: { width: 28, height: 28, borderRadius: 8 },
    brandIconSearching: { width: 28, height: 28, borderRadius: 8 },
    brandName: { fontSize: 24, fontFamily: fonts.extraBold, letterSpacing: -0.4 },
    brandNameDesktop: { fontSize: 20 },
    brandNameSearching: { fontSize: 20 },
    topNav: {
      backgroundColor: 'rgba(8,18,33,0.68)',
      padding: 2,
      borderRadius: 18,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 2,
    },
    topNavItem: {
      height: 32,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      paddingHorizontal: 10,
      borderRadius: 16,
    },
    topNavLabel: { fontSize: 11.5, fontFamily: fonts.bold },
    headerRight: { flexDirection: 'row', alignItems: 'center', gap: 4 },
    headerRightDesktop: { flex: 1, minWidth: 0, justifyContent: 'flex-end' },
    headerUser: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      maxWidth: 200,
    },
    avatarButton: {
      width: control.height,
      height: control.height,
      borderRadius: control.radius,
      alignItems: 'center',
      justifyContent: 'center',
    },
    avatarButtonDesktop: {
      width: control.height,
      height: control.height,
      borderRadius: control.radius,
    },
    mobileAvatarButton: {
      width: control.height,
      height: control.height,
      borderRadius: control.radius,
    },
    avatar: {
      width: 34,
      height: 34,
      borderRadius: 17,
      alignItems: 'center',
      justifyContent: 'center',
    },
    avatarDesktop: { width: 30, height: 30, borderRadius: 15 },
    avatarText: { fontSize: 12, fontFamily: fonts.extraBold },
    avatarTextDesktop: { fontSize: 11 },
    userName: { color: 'white', fontSize: 13, fontFamily: fonts.extraBold },
    userNameDesktop: { fontSize: 12.5 },
    userSub: { color: '#d7e6f8', fontSize: 11 },
    userSubDesktop: { fontSize: 10.5 },
    bodyArea: { flex: 1, minHeight: 0, position: 'relative' },
    body: { flex: 1, flexDirection: 'row', minHeight: 0, gap: 20, paddingHorizontal: 10 },
    bodyMobile: { paddingTop: spacing.sm, paddingBottom: spacing.sm },
    bodyDesktop: { paddingHorizontal: 26, paddingBottom: 26 },
    mobileHeader: { justifyContent: 'space-between' },
    mobileHeaderSearching: { paddingHorizontal: 12, gap: 6 },
    toastHost: {
      position: 'absolute',
      left: 12,
      right: 12,
      bottom: 66,
      alignItems: 'center',
      gap: 6,
      zIndex: 60,
    },
    treeSidebar: { width: 236, padding: 6, borderRadius: 24, overflow: 'hidden' },
    main: { flex: 1, minWidth: 0, borderRadius: 24, overflow: 'hidden', backgroundColor: colors.panel + 'f5' },
    mainOverlay: { backgroundColor: 'transparent' },
    section: { flex: 1, minHeight: 0, borderRadius: 24, overflow: 'hidden' },
    tabBar: {
      flexDirection: 'row',
      paddingTop: 2,
      paddingHorizontal: 6,
    },
    tab: { flex: 1, alignItems: 'center', gap: 1, paddingVertical: 2, minHeight: control.height },
    tabIcon: {
      width: 46,
      height: 32,
      borderRadius: 16,
      alignItems: 'center',
      justifyContent: 'center',
      overflow: 'hidden',
    },
    tabIconActive: {
      width: 46,
      height: 32,
      borderRadius: 16,
      alignItems: 'center',
      justifyContent: 'center',
      overflow: 'hidden',
      backgroundColor: 'white',
    },
    tabLabel: { color: 'white', fontSize: 11, fontFamily: fonts.bold },
    badge: {
      position: 'absolute',
      top: -4,
      right: -6,
      minWidth: 17,
      height: 17,
      borderRadius: 9,
      paddingHorizontal: 4,
      backgroundColor: colors.coral,
      alignItems: 'center',
      justifyContent: 'center',
    },
    badgeText: { color: colors.coralInk, fontSize: 10, fontFamily: fonts.extraBold },
  })
}
