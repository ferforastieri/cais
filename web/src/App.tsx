import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'

import {
  ApiFailure,
  copyEntry,
  createDirectory,
  deleteEntry,
  friendlyError,
  fileProbeUrl,
  fileUrl,
  formatSize,
  getJson,
  isMediaFile,
  logout,
  mediaKind,
  moveEntry,
  rawUrl,
  renameEntry,
  renewSession,
  resetCsrf,
  sendJson,
  uploadFile,
  type Entry,
  type OverwritePolicy,
  type RootInfo,
  type SavedFile,
  type SearchItem,
  type SessionInfo,
  type TextContent,
} from './api'
import { ActionDialog, PolicyField } from './ActionDialog'
import { ChatPanel } from './ChatPanel'
import { CommandPalette, type PaletteAction } from './CommandPalette'
import { safeDisplayName } from './display'
import { DialogPanel } from './DialogPanel'
import { Editor } from './Editor'
import { isLargeText } from './limits'
import { McpPanel } from './McpPanel'
import { PWA_INSTALL_EVENT, PWA_RECONNECT_EVENT } from './pwa'
import { Pane } from './Pane'
import { SearchPanel } from './SearchPanel'
import { TextViewer } from './TextViewer'
import { TrashPanel } from './TrashPanel'
import { TransferQueue, type TransferTask } from './TransferQueue'
import { UpdateAlert, UpdateButton, UpdateDrawer } from './UpdatePanel'
import { useUpdateStatus } from './updateStatus'
import { UploadQueue, type UploadTask } from './UploadQueue'
import { usePane } from './usePane'
import { useTheme } from './theme'

type AuthState = 'loading' | 'anonymous' | 'ready'
type PaneIndex = 0 | 1

type MediaItem = {
  path: string
  name: string
  size: number
}

type Preview = {
  pane: PaneIndex
  root: string
  path: string
  entry: Entry
}

type DialogState =
  | { kind: 'mkdir'; pane: PaneIndex }
  | { kind: 'rename'; pane: PaneIndex; entry: Entry; entryPath: string }
  | { kind: 'delete'; pane: PaneIndex; entry: Entry; entryPath: string }
  | { kind: 'path'; pane: PaneIndex }
  | { kind: 'transfer'; pane: PaneIndex; entry: Entry; entryPath: string }

type PendingUpload = UploadTask & {
  file: File
  policy: OverwritePolicy
}

function joinPath(base: string, name: string): string {
  return base ? `${base}/${name}` : name
}

function parentPath(path: string): string {
  return path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
}

/// Câmera (getUserMedia e captura) exige contexto seguro; em HTTP de rede
/// local o controle fica desabilitado em vez de falhar sem explicação.
const secureContext = typeof window === 'undefined' || window.isSecureContext !== false

function dialogTitle(dialog: DialogState): string {
  switch (dialog.kind) {
    case 'mkdir':
      return 'Nova pasta'
    case 'rename':
      return 'Renomear item'
    case 'delete':
      return 'Apagar item'
    case 'path':
      return 'Abrir caminho'
    case 'transfer':
      return 'Mover item'
  }
}

function dialogConfirm(dialog: DialogState): string {
  switch (dialog.kind) {
    case 'mkdir':
      return 'Criar pasta'
    case 'rename':
      return 'Renomear'
    case 'delete':
      return 'Apagar'
    case 'path':
      return 'Abrir'
    case 'transfer':
      return 'Mover'
  }
}

function errorMessage(error: unknown): string {
  return friendlyError(error, 'falha inesperada')
}

function App() {
  const [auth, setAuth] = useState<AuthState>('loading')
  const [needsSetup, setNeedsSetup] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const { theme, toggleTheme } = useTheme()

  useEffect(() => {
    const renew = (): void => {
      void renewSession().catch(() => undefined)
    }
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') {
        renew()
      }
    }

    renew()
    document.addEventListener('visibilitychange', onVisible)
    // O TTL mínimo do servidor é 1 h; renovar a cada 30 min é no máximo metade
    // dele e funciona também para o app Android, que usa a mesma interface.
    const timer = window.setInterval(renew, 30 * 60 * 1000)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      window.clearInterval(timer)
    }
  }, [])

  useEffect(() => {
    let active = true

    async function boot(): Promise<void> {
      try {
        const status = await getJson<{ needs_setup: boolean }>('/api/setup/status')
        if (!active) {
          return
        }
        setNeedsSetup(status.needs_setup)

        try {
          await getJson<SessionInfo>('/api/auth/session')
          if (active) {
            setAuth('ready')
          }
        } catch (error) {
          if (error instanceof ApiFailure && error.status === 401) {
            if (active) {
              setAuth('anonymous')
            }
            return
          }
          throw error
        }
      } catch (error) {
        if (active) {
          setFailure(errorMessage(error))
          setAuth('anonymous')
        }
      }
    }

    void boot()
    const onReconnect = (): void => {
      if (!active) {
        return
      }
      setFailure(null)
      void boot()
    }
    window.addEventListener(PWA_RECONNECT_EVENT, onReconnect)
    return () => {
      active = false
      window.removeEventListener(PWA_RECONNECT_EVENT, onReconnect)
    }
  }, [])

  async function signOut(): Promise<void> {
    try {
      await logout()
    } finally {
      resetCsrf()
      setAuth('anonymous')
    }
  }

  if (auth === 'loading') {
    return (
      <main className="grid min-h-svh place-items-center px-6">
        <p className="text-sm text-cais-muted">Carregando o Cais…</p>
      </main>
    )
  }

  if (auth === 'anonymous') {
    return (
      <LoginScreen
        needsSetup={needsSetup}
        initialError={failure}
        onReady={() => {
          setFailure(null)
          setAuth('ready')
        }}
      />
    )
  }

  return <Workspace theme={theme} onToggleTheme={toggleTheme} onLogout={() => void signOut()} />
}

function LoginScreen({
  needsSetup,
  initialError,
  onReady,
}: {
  needsSetup: boolean
  initialError: string | null
  onReady: () => void
}) {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(initialError)

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    setBusy(true)
    setFailure(null)

    try {
      await sendJson<SessionInfo>(
        needsSetup ? '/api/setup' : '/api/auth/login',
        'POST',
        { username, password },
      )
      resetCsrf()
      onReady()
    } catch (error) {
      setFailure(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="auth-shell grid place-items-center px-4 py-10">
      <section className="w-full max-w-sm border border-cais-line bg-cais-panel p-6">
        <div className="flex items-baseline justify-between gap-3 border-b border-cais-line pb-3">
          <span className="cais-brand-mark">Cais</span>
          <span className="font-mono text-[10px] uppercase tracking-[0.14em] text-cais-muted">
            {needsSetup ? 'Primeiro acesso' : 'Acesso'}
          </span>
        </div>
        <h1 className="mt-4 text-2xl font-semibold tracking-tight">Cais</h1>
        <p className="mt-1.5 text-sm leading-relaxed text-cais-muted">
          {needsSetup
            ? 'Crie o administrador único deste servidor. A senha precisa ter pelo menos 12 caracteres.'
            : 'Entre para navegar e editar os arquivos das raízes configuradas.'}
        </p>

        <form className="mt-5 space-y-3" onSubmit={(event) => void submit(event)}>
          <label className="flex flex-col gap-1 text-xs font-semibold">
            Usuário
            <input
              name="username"
              autoComplete="username"
              required
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              className="h-9 border border-cais-line bg-cais-panel-2 px-2 font-normal"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs font-semibold">
            Senha
            <input
              name="password"
              type="password"
              autoComplete={needsSetup ? 'new-password' : 'current-password'}
              required
              minLength={needsSetup ? 12 : undefined}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              className="h-9 border border-cais-line bg-cais-panel-2 px-2 font-normal"
            />
          </label>

          {failure && (
            <p role="alert" className="cais-inline-error">
              {failure}
            </p>
          )}

          <button
            type="submit"
            disabled={busy}
            className="h-9 w-full bg-cais-accent px-3 text-sm font-semibold text-cais-accent-ink disabled:opacity-50"
          >
            {busy ? 'Aguarde…' : needsSetup ? 'Criar administrador' : 'Entrar'}
          </button>
        </form>
      </section>
    </main>
  )
}

function Workspace({
  theme,
  onToggleTheme,
  onLogout,
}: {
  theme: 'light' | 'dark'
  onToggleTheme: () => void
  onLogout: () => void
}) {
  const [roots, setRoots] = useState<RootInfo[]>([])
  const [rootsReady, setRootsReady] = useState(false)
  const [globalFailure, setGlobalFailure] = useState<string | null>(null)
  const [activePane, setActivePane] = useState<PaneIndex>(0)

  const left = usePane(roots, 0)
  const right = usePane(roots, 1)

  const [preview, setPreview] = useState<Preview | null>(null)
  const [previewFailure, setPreviewFailure] = useState<string | null>(null)
  const [file, setFile] = useState<TextContent | null>(null)
  const [media, setMedia] = useState<MediaItem | null>(null)
  const [opening, setOpening] = useState(false)
  const [editorKey, setEditorKey] = useState(0)
  const [dirty, setDirty] = useState(false)
  const [draft, setDraft] = useState<string | null>(null)
  const [pendingAction, setPendingAction] = useState<null | (() => void)>(null)
  const [dialog, setDialog] = useState<DialogState | null>(null)
  const [dialogBusy, setDialogBusy] = useState(false)
  const [dialogError, setDialogError] = useState<string | null>(null)
  const [dialogName, setDialogName] = useState('')
  const [dialogPolicy, setDialogPolicy] = useState<OverwritePolicy>('refuse')
  const [uploadPolicy, setUploadPolicy] = useState<OverwritePolicy>('refuse')

  const [showSearch, setShowSearch] = useState<PaneIndex | null>(null)
  const [showTrash, setShowTrash] = useState(false)
  const [showPalette, setShowPalette] = useState(false)
  const [showUpdate, setShowUpdate] = useState(false)
  const [showMcp, setShowMcp] = useState(false)
  const [showChat, setShowChat] = useState(false)
  const update = useUpdateStatus()

  const [uploads, setUploads] = useState<PendingUpload[]>([])
  const uploadQueue = useRef<PendingUpload[]>([])
  const uploading = useRef(false)
  const uploadInput = useRef<HTMLInputElement>(null)
  const cameraInput = useRef<HTMLInputElement>(null)
  const uploadTarget = useRef<PaneIndex>(0)

  const [transfers, setTransfers] = useState<TransferTask[]>([])
  const transferQueue = useRef<TransferTask[]>([])
  const transferring = useRef(false)

  const drafts = useRef(new Map<string, string>())
  const dirtyRef = useRef(false)

  useEffect(() => {
    let active = true
    getJson<{ roots: RootInfo[] }>('/api/roots')
      .then((payload) => {
        if (active) {
          setRoots(payload.roots)
          setRootsReady(true)
        }
      })
      .catch((error) => {
        if (active) {
          setGlobalFailure(errorMessage(error))
          setRootsReady(true)
        }
      })
    return () => {
      active = false
    }
  }, [])

  const paneAt = useCallback((index: PaneIndex) => (index === 0 ? left : right), [left, right])
  const refreshAll = useCallback(() => {
    left.refresh()
    right.refresh()
  }, [left, right])

  useEffect(() => {
    const paneRoot = activePane === 0 ? left.root : right.root
    const panePath = activePane === 0 ? left.path : right.path
    const readOnly = roots.find((root) => root.name === paneRoot)?.read_only ?? false
    window.CaisAndroid?.setLocation(paneRoot, panePath, readOnly, window.location.origin)
  }, [activePane, left.root, left.path, right.root, right.path, roots])

  useEffect(() => {
    const onNativeRefresh = (): void => {
      refreshAll()
    }
    window.addEventListener('cais:native-refresh', onNativeRefresh)
    return () => window.removeEventListener('cais:native-refresh', onNativeRefresh)
  }, [refreshAll])

  const reconnectLeft = left.reconnect
  const reconnectRight = right.reconnect
  useEffect(() => {
    const onReconnect = (): void => {
      setGlobalFailure(null)
      void (async () => {
        try {
          const payload = await getJson<{ roots: RootInfo[] }>('/api/roots')
          setRoots(payload.roots)
          setGlobalFailure(null)
          reconnectLeft()
          reconnectRight()
        } catch (error) {
          setGlobalFailure(errorMessage(error))
        }
      })()
    }
    window.addEventListener(PWA_RECONNECT_EVENT, onReconnect)
    return () => window.removeEventListener(PWA_RECONNECT_EVENT, onReconnect)
  }, [reconnectLeft, reconnectRight])

  const closePreviewNow = useCallback(() => {
    setPreview(null)
    setFile(null)
    setMedia(null)
    setDraft(null)
    setPreviewFailure(null)
  }, [])

  const requestNavigation = useCallback((action: () => void) => {
    if (dirtyRef.current) {
      setPendingAction(() => action)
      return
    }
    action()
  }, [])

  function navigatePane(index: PaneIndex, next: string): void {
    requestNavigation(() => {
      const pane = paneAt(index)
      pane.navigate(next)
      if (preview?.pane === index) {
        closePreviewNow()
      }
    })
  }

  function changeRoot(index: PaneIndex, root: string): void {
    requestNavigation(() => {
      const pane = paneAt(index)
      pane.setRoot(root)
      if (preview?.pane === index) {
        closePreviewNow()
      }
    })
  }

  async function openText(index: PaneIndex, root: string, entryPath: string, entry: Entry): Promise<void> {
    setPreview({ pane: index, root, path: entryPath, entry })
    setOpening(true)
    setFile(null)
    setMedia(null)
    setPreviewFailure(null)
    setDraft(null)

    try {
      const probe = await getJson<TextContent>(fileProbeUrl(root, entryPath))
      if (probe.binary || isLargeText(probe)) {
        setFile(probe)
        return
      }

      const payload = await getJson<TextContent>(fileUrl(root, entryPath))
      setDraft(drafts.current.get(`${root}:${entryPath}`) ?? null)
      setFile(payload)
      setEditorKey((value) => value + 1)
    } catch (error) {
      setPreviewFailure(errorMessage(error))
      setFile(null)
    } finally {
      setOpening(false)
    }
  }

  function openEntry(index: PaneIndex, entry: Entry): void {
    const pane = paneAt(index)
    const entryPath = joinPath(pane.path, entry.name)

    if (entry.kind === 'directory') {
      navigatePane(index, entryPath)
      return
    }

    requestNavigation(() => {
      if (isMediaFile(entry.name)) {
        setPreview({ pane: index, root: pane.root, path: entryPath, entry })
        setFile(null)
        setPreviewFailure(null)
        setDraft(null)
        setMedia({ path: entryPath, name: entry.name, size: entry.size })
        return
      }
      void openText(index, pane.root, entryPath, entry)
    })
  }

  function onSaved(saved: SavedFile): void {
    if (!preview) {
      return
    }
    drafts.current.delete(`${preview.root}:${saved.path}`)
    setDraft(null)
    dirtyRef.current = false
    setDirty(false)
    setFile((previous) =>
      previous
        ? {
            ...previous,
            hash: saved.hash,
            size: saved.size,
            total_lines: saved.total_lines,
            truncated: false,
          }
        : previous,
    )
    left.patchEntry(saved.path, { size: saved.size, modified_ms: saved.modified_ms ?? undefined })
    right.patchEntry(saved.path, { size: saved.size, modified_ms: saved.modified_ms ?? undefined })
  }

  function reloadPreview(): void {
    if (!preview) {
      return
    }
    drafts.current.delete(`${preview.root}:${preview.path}`)
    setDraft(null)
    dirtyRef.current = false
    setDirty(false)
    void openText(preview.pane, preview.root, preview.path, preview.entry)
  }

  const onDirtyChange = useCallback(
    (nextDirty: boolean, value: string) => {
      dirtyRef.current = nextDirty
      setDirty(nextDirty)
      if (!preview) {
        return
      }
      const key = `${preview.root}:${preview.path}`
      if (nextDirty) {
        drafts.current.set(key, value)
      } else {
        drafts.current.delete(key)
      }
    },
    [preview],
  )

  useEffect(() => {
    if (!dirty) {
      return
    }
    const warn = (event: BeforeUnloadEvent): void => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty])

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        const target = event.target
        if (
          target instanceof HTMLElement &&
          target.closest('input, textarea, select, [contenteditable="true"]')
        ) {
          return
        }
        event.preventDefault()
        setShowPalette((value) => !value)
        return
      }
      if (event.key === 'Escape') {
        if (showPalette) {
          setShowPalette(false)
          return
        }
        if (dialog || pendingAction) {
          if (pendingAction) {
            setPendingAction(null)
          }
          return
        }
        if (showSearch !== null) {
          setShowSearch(null)
          return
        }
        if (showTrash) {
          setShowTrash(false)
          return
        }
        if (showUpdate) {
          setShowUpdate(false)
          return
        }
        if (showMcp) {
          setShowMcp(false)
          return
        }
        if (showChat) {
          setShowChat(false)
          return
        }
        if (preview) {
          event.preventDefault()
          requestNavigation(closePreviewNow)
          return
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    closePreviewNow,
    dialog,
    pendingAction,
    preview,
    requestNavigation,
    showPalette,
    showSearch,
    showTrash,
    showUpdate,
    showMcp,
    showChat,
  ])

  function openDialog(next: DialogState): void {
    setDialog(next)
    setDialogError(null)
    setDialogBusy(false)
    setDialogPolicy('refuse')

    if (next.kind === 'mkdir') {
      setDialogName('')
    } else if (next.kind === 'rename') {
      setDialogName(next.entry.name)
    } else if (next.kind === 'path') {
      setDialogName(paneAt(next.pane).path)
    }
  }

  function closeDialog(): void {
    if (dialogBusy) {
      return
    }
    setDialog(null)
    setDialogError(null)
  }

  async function confirmDialog(): Promise<void> {
    if (!dialog || dialogBusy) {
      return
    }
    setDialogBusy(true)
    setDialogError(null)

    try {
      const pane = paneAt(dialog.pane)
      if (dialog.kind === 'mkdir') {
        const name = dialogName.trim()
        if (!name) {
          throw new Error('informe o nome da pasta')
        }
        await createDirectory(pane.root, joinPath(pane.path, name), dialogPolicy)
      } else if (dialog.kind === 'rename') {
        const name = dialogName.trim()
        if (!name) {
          throw new Error('informe o novo nome')
        }
        const renamed = await renameEntry(pane.root, dialog.entryPath, name, dialogPolicy)
        pane.rekeySelection(dialog.entry.name, renamed.name)
      } else if (dialog.kind === 'delete') {
        await deleteEntry(pane.root, dialog.entryPath)
      } else if (dialog.kind === 'transfer') {
        enqueueTransfer(dialog.pane, dialog.entry, 'move', dialogPolicy)
        setDialog(null)
        return
      } else {
        setDialog(null)
        navigatePane(dialog.pane, dialogName.trim())
        return
      }

      setDialog(null)
      refreshAll()
      if (dialog.kind === 'delete' && preview?.pane === dialog.pane) {
        closePreviewNow()
      }
    } catch (error) {
      setDialogError(errorMessage(error))
      refreshAll()
    } finally {
      setDialogBusy(false)
    }
  }

  function requestUpload(index: PaneIndex): void {
    uploadTarget.current = index
    uploadInput.current?.click()
  }

  function requestCamera(index: PaneIndex): void {
    if (!secureContext) {
      return
    }
    uploadTarget.current = index
    cameraInput.current?.click()
  }

  function enqueueUploads(files: FileList | File[], source: 'files' | 'camera' = 'files'): void {
    const list = Array.from(files)
    if (list.length === 0) {
      return
    }
    const index = uploadTarget.current
    const pane = paneAt(index)
    if (!pane.root) {
      return
    }

    const tasks: PendingUpload[] = list.map((upload, offset) => ({
      id: `${Date.now()}-${offset}-${Math.random().toString(36).slice(2)}`,
      root: pane.root,
      path: joinPath(pane.path, upload.name),
      name: upload.name,
      size: upload.size,
      uploaded: 0,
      status: 'queued',
      file: upload,
      policy: uploadPolicy,
      source,
      type: upload.type || 'tipo não informado',
    }))

    uploadQueue.current.push(...tasks)
    setUploads((previous) => [...previous, ...tasks])
    void pumpUploads()
  }

  async function pumpUploads(): Promise<void> {
    if (uploading.current) {
      return
    }
    uploading.current = true
    try {
      while (true) {
        const task = uploadQueue.current.shift()
        if (!task) {
          break
        }
        setUploads((previous) =>
          previous.map((item) => (item.id === task.id ? { ...item, status: 'uploading' } : item)),
        )
        try {
          await uploadFile(task.root, task.path, task.file, task.policy, (uploaded) => {
            setUploads((previous) =>
              previous.map((item) => (item.id === task.id ? { ...item, uploaded } : item)),
            )
          })
          setUploads((previous) =>
            previous.map((item) =>
              item.id === task.id ? { ...item, status: 'done', uploaded: task.size } : item,
            ),
          )
          refreshAll()
        } catch (error) {
          setUploads((previous) =>
            previous.map((item) =>
              item.id === task.id
                ? { ...item, status: 'error', error: errorMessage(error) }
                : item,
            ),
          )
        }
      }
    } finally {
      uploading.current = false
    }
  }

  function clearFinishedUploads(): void {
    setUploads((previous) =>
      previous.filter((task) => task.status === 'queued' || task.status === 'uploading'),
    )
  }

  function enqueueTransfer(
    source: PaneIndex,
    entry: Entry,
    mode: 'copy' | 'move',
    policy: OverwritePolicy = 'rename',
  ): void {
    const from = paneAt(source)
    const target = paneAt(source === 0 ? 1 : 0)
    if (!from.root || !target.root) {
      return
    }
    const fromPath = joinPath(from.path, entry.name)
    const task: TransferTask = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      mode,
      name: entry.name,
      fromRoot: from.root,
      fromPath,
      toRoot: target.root,
      toPath: joinPath(target.path, entry.name),
      policy,
      status: 'queued',
    }
    transferQueue.current.push(task)
    setTransfers((previous) => [...previous, task])
    void pumpTransfers()
  }

  function openTransferDialog(source: PaneIndex, entry: Entry): void {
    const from = paneAt(source)
    openDialog({
      kind: 'transfer',
      pane: source,
      entry,
      entryPath: joinPath(from.path, entry.name),
    })
  }

  async function pumpTransfers(): Promise<void> {
    if (transferring.current) {
      return
    }
    transferring.current = true
    try {
      while (true) {
        const task = transferQueue.current.shift()
        if (!task) {
          break
        }
        setTransfers((previous) =>
          previous.map((item) => (item.id === task.id ? { ...item, status: 'running' } : item)),
        )
        try {
          const action = task.mode === 'copy' ? copyEntry : moveEntry
          const saved = await action(
            task.fromRoot,
            task.fromPath,
            task.toRoot,
            task.toPath,
            task.policy,
          )
          setTransfers((previous) =>
            previous.map((item) =>
              item.id === task.id
                ? {
                    ...item,
                    status: 'done',
                    error: undefined,
                    name: saved.name,
                    toPath: saved.path,
                  }
                : item,
            ),
          )
          refreshAll()
        } catch (error) {
          setTransfers((previous) =>
            previous.map((item) =>
              item.id === task.id
                ? { ...item, status: 'error', error: errorMessage(error) }
                : item,
            ),
          )
        }
      }
    } finally {
      transferring.current = false
    }
  }

  function retryTransfer(task: TransferTask): void {
    const retried: TransferTask = { ...task, status: 'queued', error: undefined }
    setTransfers((previous) => previous.map((item) => (item.id === task.id ? retried : item)))
    transferQueue.current.push(retried)
    void pumpTransfers()
  }

  function clearFinishedTransfers(): void {
    setTransfers((previous) =>
      previous.filter((task) => task.status === 'queued' || task.status === 'running'),
    )
  }

  function openSearchResult(item: SearchItem): void {
    if (showSearch === null) {
      return
    }
    const index = showSearch
    const pane = paneAt(index)
    const target = item.path
    requestNavigation(() => {
      setShowSearch(null)
      if (item.kind === 'directory') {
        pane.navigate(target)
        if (preview?.pane === index) {
          closePreviewNow()
        }
        return
      }
      const parent = parentPath(target)
      if (parent !== pane.path) {
        pane.navigate(parent)
      }
      if (isMediaFile(item.name)) {
        const entry: Entry = {
          name: item.name,
          display_name: item.display_name,
          unsafe_name: item.unsafe_name,
          kind: item.kind,
          size: item.size,
          modified_ms: item.modified_ms,
          hidden: false,
        }
        setPreview({ pane: index, root: pane.root, path: target, entry })
        setFile(null)
        setMedia({ path: target, name: item.name, size: item.size })
      } else {
        const entry: Entry = {
          name: item.name,
          display_name: item.display_name,
          unsafe_name: item.unsafe_name,
          kind: item.kind,
          size: item.size,
          modified_ms: item.modified_ms,
          hidden: false,
        }
        void openText(index, pane.root, target, entry)
      }
    })
  }

  const active = paneAt(activePane)
  const other = paneAt(activePane === 0 ? 1 : 0)
  const activeRoot = roots.find((item) => item.name === active.root)
  const otherRoot = roots.find((item) => item.name === other.root)
  const activeReadOnly = activeRoot?.read_only ?? false
  const otherWritable = Boolean(other.root) && !(otherRoot?.read_only ?? false)
  const activeSelection = active.selectedEntry

  const searchPane = showSearch !== null ? paneAt(showSearch) : active

  const paletteActions: PaletteAction[] = [
    {
      id: 'path',
      label: 'Abrir caminho…',
      hint: 'painel ativo',
      keywords: 'pasta ir navegar',
      run: () => openDialog({ kind: 'path', pane: activePane }),
    },
    {
      id: 'root',
      label: 'Ir para a raiz',
      keywords: 'topo inicio',
      run: () => navigatePane(activePane, ''),
    },
    {
      id: 'parent',
      label: 'Subir uma pasta',
      keywords: 'voltar acima',
      disabled: !active.path,
      run: () => navigatePane(activePane, parentPath(active.path)),
    },
    {
      id: 'mkdir',
      label: 'Nova pasta',
      keywords: 'criar diretorio',
      disabled: activeReadOnly || !active.root,
      run: () => openDialog({ kind: 'mkdir', pane: activePane }),
    },
    {
      id: 'upload',
      label: 'Enviar arquivos',
      keywords: 'upload subir',
      disabled: activeReadOnly || !active.root,
      run: () => requestUpload(activePane),
    },
    {
      id: 'camera',
      label: secureContext ? 'Tirar foto e enviar' : 'Tirar foto e enviar (exige HTTPS)',
      keywords: 'camera foto imagem',
      disabled: activeReadOnly || !active.root || !secureContext,
      run: () => requestCamera(activePane),
    },
    {
      id: 'search',
      label: 'Buscar arquivo',
      hint: 'nome ou conteúdo',
      keywords: 'procurar localizar',
      disabled: !active.root,
      run: () => setShowSearch(activePane),
    },
    {
      id: 'copy',
      label: 'Copiar seleção para o outro painel',
      keywords: 'transferir duplicar',
      disabled: !activeSelection || !otherWritable,
      run: () => activeSelection && enqueueTransfer(activePane, activeSelection, 'copy'),
    },
    {
      id: 'move',
      label: 'Mover seleção para o outro painel',
      keywords: 'transferir',
      disabled: !activeSelection || !otherWritable || activeReadOnly,
      run: () => activeSelection && openTransferDialog(activePane, activeSelection),
    },
    {
      id: 'theme',
      label: theme === 'dark' ? 'Usar tema claro' : 'Usar tema escuro',
      keywords: 'cor aparência',
      run: onToggleTheme,
    },
    {
      id: 'install',
      label: 'Instalar o Cais',
      keywords: 'pwa tela inicial app aplicativo',
      run: () => window.dispatchEvent(new Event(PWA_INSTALL_EVENT)),
    },
    {
      id: 'trash',
      label: 'Abrir lixeira',
      keywords: 'restaurar apagados',
      run: () => setShowTrash(true),
    },
    {
      id: 'mcp',
      label: 'Tokens MCP…',
      hint: 'agentes',
      keywords: 'mcp token agente ia',
      run: () => setShowMcp(true),
    },
    {
      id: 'chat',
      label: 'Chat com o harness…',
      hint: 'pasta ativa',
      keywords: 'chat harness conversar ia',
      disabled: !active.root,
      run: () => setShowChat(true),
    },
    {
      id: 'switch',
      label: 'Trocar painel ativo',
      keywords: 'alternar lado',
      run: () => setActivePane(activePane === 0 ? 1 : 0),
    },
  ]

  const transferFrom = dialog?.kind === 'transfer' ? paneAt(dialog.pane) : null
  const transferTo =
    dialog?.kind === 'transfer' ? paneAt(dialog.pane === 0 ? 1 : 0) : null
  const transferToPath =
    dialog?.kind === 'transfer' && transferTo
      ? joinPath(transferTo.path, dialog.entry.name)
      : ''
  const transferBlocked = Boolean(
    dialog?.kind === 'transfer' &&
      transferTo?.entries.some((entry) => entry.name === dialog.entry.name),
  )

  return (
    <main className="cais-shell">
      <a
        href="#pane-left"
        className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-[80] focus:bg-cais-panel focus:px-2 focus:py-1"
      >
        Pular para os arquivos
      </a>
      <header className="cais-topbar">
        <div className="cais-brand min-w-0">
          <span className="cais-brand-mark">Cais</span>
          <span className="cais-brand-title">Arquivos</span>
          <span className="hidden font-mono text-[10px] text-cais-muted sm:inline">
            dois painéis
          </span>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => setShowSearch(activePane)}
            disabled={!active.root}
            className="cais-topbar-button"
            aria-label="Buscar"
            title="Buscar arquivo"
          >
            <svg aria-hidden="true" viewBox="0 0 20 20" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="1.8">
              <circle cx="8.5" cy="8.5" r="5" />
              <path d="m12.5 12.5 4 4" strokeLinecap="round" />
            </svg>
            <span className="hidden sm:inline" aria-hidden="true">Buscar</span>
          </button>
          <button
            type="button"
            onClick={() => setShowTrash(true)}
            className="cais-topbar-button"
            aria-label="Lixeira"
            title="Abrir lixeira"
          >
            <svg aria-hidden="true" viewBox="0 0 20 20" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="1.6">
              <path d="M4 6h12M8 6V4h4v2M5.5 6l.7 10h7.6l.7-10" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <span className="hidden sm:inline" aria-hidden="true">Lixeira</span>
          </button>
          <UpdateButton failure={Boolean(update.failure)} onClick={() => setShowUpdate(true)} />
          <button
            type="button"
            onClick={() => setShowMcp(true)}
            className="cais-topbar-button cais-mcp-button"
            aria-label="Tokens MCP"
            title="Tokens de acesso MCP"
          >
            <svg aria-hidden="true" viewBox="0 0 20 20" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="1.7">
              <path d="M7 3v4M13 3v4M5 7h10v3a5 5 0 0 1-10 0V7ZM10 15v2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <span aria-hidden="true">MCP</span>
          </button>
          <button
            type="button"
            onClick={() => setShowChat(true)}
            disabled={!active.root}
            className="cais-topbar-button"
            aria-label="Chat com o harness"
            title="Chat com o harness"
          >
            <svg aria-hidden="true" viewBox="0 0 20 20" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="1.7">
              <path d="M3 4.5h14v9H8l-4 3v-3H3z" strokeLinecap="round" strokeLinejoin="round" />
              <path d="M6.5 8h7M6.5 10.5h4" strokeLinecap="round" />
            </svg>
            <span className="hidden sm:inline" aria-hidden="true">Chat</span>
          </button>
          <button
            type="button"
            onClick={() => setShowPalette(true)}
            className="cais-topbar-button"
            aria-keyshortcuts="Control+K Meta+K"
            aria-label="Comandos"
            title="Paleta de comandos (Ctrl+K)"
          >
            <svg aria-hidden="true" viewBox="0 0 20 20" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="1.7">
              <path d="M4 6h12M4 10h12M4 14h7" strokeLinecap="round" />
            </svg>
            <span className="hidden md:inline" aria-hidden="true">Comandos</span>
            <kbd className="hidden rounded border border-cais-line px-1 font-mono text-[9px] text-cais-muted lg:inline" aria-hidden="true">
              Ctrl K
            </kbd>
          </button>
          <button
            type="button"
            onClick={onToggleTheme}
            className="cais-topbar-button"
            aria-label={theme === 'dark' ? 'Usar tema claro' : 'Usar tema escuro'}
            title={theme === 'dark' ? 'Usar tema claro' : 'Usar tema escuro'}
          >
            {theme === 'dark' ? (
              <svg aria-hidden="true" viewBox="0 0 20 20" className="h-3.5 w-3.5" fill="currentColor">
                <circle cx="10" cy="10" r="3.4" />
                <path d="M10 2v1.8M10 16.2V18M2 10h1.8M16.2 10H18M4.3 4.3l1.3 1.3M14.4 14.4l1.3 1.3M15.7 4.3l-1.3 1.3M5.6 14.4l-1.3 1.3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
              </svg>
            ) : (
              <svg aria-hidden="true" viewBox="0 0 20 20" className="h-3.5 w-3.5" fill="currentColor">
                <path d="M15.5 12.4A5.8 5.8 0 0 1 7.6 4.5 6.2 6.2 0 1 0 15.5 12.4" />
              </svg>
            )}
            <span className="sr-only">Alternar tema</span>
          </button>
          <button type="button" onClick={() => requestNavigation(onLogout)} className="cais-topbar-button" aria-label="Sair" title="Sair">
            <svg aria-hidden="true" viewBox="0 0 20 20" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="1.7">
              <path d="M8 3.5H4.5v13H8M12 6.5 15.5 10 12 13.5M8.5 10h7" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <span className="hidden sm:inline" aria-hidden="true">Sair</span>
          </button>
        </div>
      </header>

      {globalFailure && (
        <p role="alert" className="cais-inline-error mx-2 my-1">
          {globalFailure}
        </p>
      )}

      <UpdateAlert failure={update.failure} onOpen={() => setShowUpdate(true)} />

      <div className="cais-workspace">
        {rootsReady && roots.length === 0 ? (
          <section className="cais-pane col-span-full flex">
            <div className="cais-empty">
              <svg aria-hidden="true" viewBox="0 0 24 24" className="h-7 w-7 text-cais-muted" fill="none" stroke="currentColor" strokeWidth="1.4">
                <path d="M3 7.5h7l1.7 2H21v9H3z" strokeLinejoin="round" />
                <path d="M3 7.5v-2h6l1.7 2" strokeLinejoin="round" opacity=".55" />
              </svg>
              <p className="text-sm font-semibold">Nenhuma raiz configurada.</p>
              <p className="max-w-md text-xs text-cais-muted">
                Adicione pelo menos uma raiz em <code className="font-mono">cais.toml</code> e reinicie o
                servidor para navegar pelos arquivos.
              </p>
            </div>
          </section>
        ) : (
          <>
        <div className="cais-pane-switcher col-span-full flex lg:hidden" role="tablist" aria-label="Painel ativo">
          {(['Origem', 'Destino'] as const).map((label, index) => (
            <button
              key={label}
              type="button"
              role="tab"
              aria-selected={activePane === index}
              onClick={() => setActivePane(index as PaneIndex)}
              className="cais-pane-tab"
            >
              {label} · {paneAt(index as PaneIndex).root || 'raiz'}
            </button>
          ))}
        </div>
        <Pane
          id="left"
          label="Origem"
          pane={left}
          roots={roots}
          active={activePane === 0}
          visible={activePane === 0}
          otherLabel="Destino"
          otherWritable={Boolean(right.root) && !(roots.find((item) => item.name === right.root)?.read_only ?? false)}
          cameraAllowed={secureContext}
          onActivate={() => setActivePane(0)}
          onNavigate={(path) => navigatePane(0, path)}
          onRootChange={(root) => changeRoot(0, root)}
          onOpen={(entry) => openEntry(0, entry)}
          onNewFolder={() => openDialog({ kind: 'mkdir', pane: 0 })}
          onUpload={() => requestUpload(0)}
          onCamera={() => requestCamera(0)}
          onSearch={() => setShowSearch(0)}
          onRename={(entry) => openDialog({ kind: 'rename', pane: 0, entry, entryPath: joinPath(left.path, entry.name) })}
          onDelete={(entry) => openDialog({ kind: 'delete', pane: 0, entry, entryPath: joinPath(left.path, entry.name) })}
          onTransfer={(entry, mode) =>
            mode === 'move' ? openTransferDialog(0, entry) : enqueueTransfer(0, entry, 'copy')
          }
        />
        <Pane
          id="right"
          label="Destino"
          pane={right}
          roots={roots}
          active={activePane === 1}
          visible={activePane === 1}
          otherLabel="Origem"
          otherWritable={Boolean(left.root) && !(roots.find((item) => item.name === left.root)?.read_only ?? false)}
          cameraAllowed={secureContext}
          onActivate={() => setActivePane(1)}
          onNavigate={(path) => navigatePane(1, path)}
          onRootChange={(root) => changeRoot(1, root)}
          onOpen={(entry) => openEntry(1, entry)}
          onNewFolder={() => openDialog({ kind: 'mkdir', pane: 1 })}
          onUpload={() => requestUpload(1)}
          onCamera={() => requestCamera(1)}
          onSearch={() => setShowSearch(1)}
          onRename={(entry) => openDialog({ kind: 'rename', pane: 1, entry, entryPath: joinPath(right.path, entry.name) })}
          onDelete={(entry) => openDialog({ kind: 'delete', pane: 1, entry, entryPath: joinPath(right.path, entry.name) })}
          onTransfer={(entry, mode) =>
            mode === 'move' ? openTransferDialog(1, entry) : enqueueTransfer(1, entry, 'copy')
          }
        />
          </>
        )}
      </div>

      {(uploads.length > 0 || transfers.length > 0) && (
        <div className="cais-dock">
          {transfers.length > 0 && (
            <TransferQueue
              tasks={transfers}
              onClearFinished={clearFinishedTransfers}
              onRetry={retryTransfer}
            />
          )}
          {uploads.length > 0 && (
            <section className="cais-dock-section" aria-label="Envios">
              <div className="cais-dock-head">
                <label className="flex items-center gap-2 text-xs font-semibold">
                  Conflito no envio
                  <select
                    value={uploadPolicy}
                    onChange={(event) => setUploadPolicy(event.target.value as OverwritePolicy)}
                    className="cais-root-select"
                  >
                    <option value="refuse">recusar</option>
                    <option value="rename">renomear</option>
                    <option value="overwrite">sobrescrever</option>
                  </select>
                </label>
              </div>
              <UploadQueue tasks={uploads} onClearFinished={clearFinishedUploads} />
            </section>
          )}
        </div>
      )}

      <input
        ref={uploadInput}
        type="file"
        multiple
        hidden
        onChange={(event) => {
          if (event.target.files) {
            enqueueUploads(event.target.files, 'files')
          }
          event.target.value = ''
        }}
      />

      <input
        ref={cameraInput}
        type="file"
        capture="environment"
        hidden
        onChange={(event) => {
          if (event.target.files) {
            enqueueUploads(event.target.files, 'camera')
          }
          event.target.value = ''
        }}
      />

      {showPalette && (
        <CommandPalette actions={paletteActions} onClose={() => setShowPalette(false)} />
      )}

      {showSearch !== null && (
        <div className="cais-overlay" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget) {
            setShowSearch(null)
          }
        }}>
          <DialogPanel className="cais-drawer" role="dialog" aria-modal="true" aria-label="Buscar arquivos">
            <header className="cais-drawer-head">
              <span className="cais-kicker">Busca</span>
              <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-cais-muted">
                {searchPane.root}:{searchPane.path || '/'}
              </span>
              <button type="button" className="cais-small-button" onClick={() => setShowSearch(null)}>
                Fechar
              </button>
            </header>
            <div className="min-h-0 flex-1 overflow-y-auto p-2">
              <SearchPanel
                root={searchPane.root}
                path={searchPane.path}
                onClose={() => setShowSearch(null)}
                onOpen={openSearchResult}
              />
            </div>
          </DialogPanel>
        </div>
      )}

      {showTrash && (
        <div className="cais-overlay" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget) {
            setShowTrash(false)
          }
        }}>
          <DialogPanel className="cais-drawer" role="dialog" aria-modal="true" aria-label="Lixeira">
            <header className="cais-drawer-head">
              <span className="cais-kicker">Lixeira</span>
              <span className="min-w-0 flex-1 truncate text-[11px] text-cais-muted">
                itens recuperáveis
              </span>
              <button type="button" className="cais-small-button" onClick={() => setShowTrash(false)}>
                Fechar
              </button>
            </header>
            <div className="min-h-0 flex-1 overflow-y-auto p-2">
              <TrashPanel
                onClose={() => setShowTrash(false)}
                onChanged={refreshAll}
              />
            </div>
          </DialogPanel>
        </div>
      )}

      {showUpdate && (
        <UpdateDrawer
          status={update.status}
          loaded={update.loaded}
          onClose={() => setShowUpdate(false)}
          onRefresh={update.refresh}
        />
      )}

      {showMcp && <McpPanel onClose={() => setShowMcp(false)} />}

      {showChat && (
        <ChatPanel
          key={`${active.root}:${active.path}`}
          root={active.root}
          path={active.path}
          onClose={() => setShowChat(false)}
        />
      )}

      {preview && (
        <div className="cais-overlay" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget) {
            requestNavigation(closePreviewNow)
          }
        }}>
          <DialogPanel
            role="dialog"
            aria-modal="true"
            aria-label={`Preview de ${displayName(preview.entry)}`}
            className="cais-drawer"
          >
            <header className="cais-drawer-head">
              <span className="cais-kicker">Preview</span>
              <span className="min-w-0 flex-1 truncate font-mono text-xs font-semibold">
                {safeDisplayName(preview.path)}
              </span>
              <button type="button" className="cais-small-button" onClick={() => requestNavigation(closePreviewNow)}>
                Fechar
              </button>
            </header>
            <div className="min-h-0 flex-1 overflow-y-auto p-3">
              {previewFailure && (
                <p role="alert" className="cais-inline-error">
                  {previewFailure}
                </p>
              )}
              {media ? (
                <MediaPreview root={preview.root} item={media} />
              ) : opening ? (
                <p className="p-4 text-sm text-cais-muted">Carregando arquivo…</p>
              ) : file ? (
                file.binary ? (
                  <BinaryNotice root={preview.root} file={file} />
                ) : isLargeText(file) ? (
                  <TextViewer key={`${preview.root}:${file.path}`} root={preview.root} file={file} />
                ) : (
                  <Editor
                    key={`${preview.root}:${file.path}:${editorKey}`}
                    root={preview.root}
                    file={file}
                    initialDraft={draft}
                    onSaved={onSaved}
                    onReload={reloadPreview}
                    onDirtyChange={onDirtyChange}
                  />
                )
              ) : (
                <p className="p-4 text-sm text-cais-muted">Selecione um arquivo para ver o conteúdo.</p>
              )}
            </div>
          </DialogPanel>
        </div>
      )}

      {dialog && (
        <ActionDialog
          title={dialogTitle(dialog)}
          description={
            dialog.kind === 'mkdir'
              ? `A pasta será criada em ${safeDisplayName(paneAt(dialog.pane).path || paneAt(dialog.pane).root || '/')}.`
              : dialog.kind === 'delete'
                ? 'O item vai para a lixeira e pode ser restaurado até a data de expiração.'
                : dialog.kind === 'path'
                  ? 'Caminho relativo à raiz do painel ativo.'
                  : dialog.kind === 'transfer' && transferFrom && transferTo
                    ? `Mover ${safeDisplayName(dialog.entry.name)} de ${safeDisplayName(transferFrom.root)}:${safeDisplayName(dialog.entryPath)} para ${safeDisplayName(transferTo.root)}:${safeDisplayName(transferToPath)}.`
                    : undefined
          }
          confirmLabel={dialogConfirm(dialog)}
          busy={dialogBusy}
          error={dialogError}
          danger={
            dialog.kind === 'delete' ||
            (dialog.kind === 'transfer' && dialogPolicy === 'overwrite')
          }
          onConfirm={() => void confirmDialog()}
          onClose={closeDialog}
        >
          {dialog.kind === 'transfer' && transferBlocked && (
            <p
              role="status"
              className="border border-cais-warn/50 bg-cais-warn-soft px-3 py-2 text-sm text-cais-warn-ink"
            >
              O destino já tem um item com este nome. Escolha recusar, renomear ou sobrescrever
              antes de mover.
            </p>
          )}
          {dialog.kind === 'path' ? (
            <label className="flex flex-col gap-1 text-sm font-semibold">
              Caminho
              <input
                value={dialogName}
                onChange={(event) => setDialogName(event.target.value)}
                className="h-9 border border-cais-line bg-cais-panel-2 px-2 font-mono text-sm font-normal"
              />
            </label>
          ) : dialog.kind === 'mkdir' || dialog.kind === 'rename' ? (
            <label className="flex flex-col gap-1 text-sm font-semibold">
              {dialog.kind === 'mkdir' ? 'Nome da pasta' : 'Novo nome'}
              <input
                value={dialogName}
                onChange={(event) => setDialogName(event.target.value)}
                className="h-9 border border-cais-line bg-cais-panel-2 px-2 font-normal"
              />
            </label>
          ) : null}

          {dialog.kind === 'delete' ? (
            <p className="border border-cais-warn/40 bg-cais-warn-soft px-3 py-2 text-sm text-cais-warn-ink">
              Nada é apagado de verdade agora; o item fica recuperável na lixeira.
            </p>
          ) : dialog.kind === 'path' ? null : (
            <PolicyField
              value={dialogPolicy}
              onChange={setDialogPolicy}
              allowOverwrite={dialog.kind !== 'mkdir'}
            />
          )}
        </ActionDialog>
      )}

      {pendingAction && (
        <div
          role="presentation"
          className="cais-safe-overlay fixed inset-0 z-[65] grid place-items-center bg-cais-scrim/45 p-4"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              setPendingAction(null)
            }
          }}
        >
          <DialogPanel
            role="dialog"
            aria-modal="true"
            aria-labelledby="dirty-title"
            className="w-full max-w-md border border-cais-line bg-cais-panel p-5"
          >
            <h2 id="dirty-title" className="text-lg font-semibold">
              Alterações não salvas
            </h2>
            <p className="mt-2 text-sm leading-relaxed text-cais-muted">
              Você tem um rascunho aberto. Pode continuar editando, sair guardando o rascunho para
              retomar depois ou descartar a alteração.
            </p>
            <div className="mt-4 flex flex-col gap-2 sm:flex-row">
              <button
                type="button"
                onClick={() => setPendingAction(null)}
                className="h-9 flex-1 bg-cais-accent px-3 text-sm font-semibold text-cais-accent-ink"
              >
                Continuar editando
              </button>
              <button
                type="button"
                onClick={() => {
                  dirtyRef.current = false
                  setDirty(false)
                  const action = pendingAction
                  setPendingAction(null)
                  action()
                }}
                className="h-9 flex-1 border border-cais-line px-3 text-sm font-medium"
              >
                Manter rascunho e sair
              </button>
              <button
                type="button"
                onClick={() => {
                  if (preview) {
                    drafts.current.delete(`${preview.root}:${preview.path}`)
                  }
                  dirtyRef.current = false
                  setDirty(false)
                  const action = pendingAction
                  setPendingAction(null)
                  action()
                }}
                className="h-9 flex-1 border border-cais-danger/50 px-3 text-sm font-medium text-cais-danger"
              >
                Descartar e sair
              </button>
            </div>
          </DialogPanel>
        </div>
      )}
    </main>
  )
}

function displayName(entry: Entry): string {
  return safeDisplayName(entry.display_name ?? entry.name)
}

function BinaryNotice({ root, file }: { root: string; file: TextContent }) {
  return (
    <section aria-label={`Arquivo binário ${safeDisplayName(file.path)}`} className="space-y-3">
      <h2 className="font-mono text-sm font-semibold">{safeDisplayName(file.path)}</h2>
      <p className="border border-cais-warn/40 bg-cais-warn-soft px-3 py-2 text-sm text-cais-warn-ink">
        Arquivo binário ou codificação não reconhecida. O conteúdo não é exibido como texto para não
        mostrar lixo na tela.
      </p>
      <p className="text-sm text-cais-muted">
        {formatSize(file.size)} · {file.mime} · {file.encoding}
      </p>
      <a
        href={rawUrl(root, file.path)}
        className="cais-raw-link inline-flex items-center border border-cais-line bg-cais-panel px-3 py-2 text-sm font-semibold"
      >
        Abrir arquivo bruto
      </a>
    </section>
  )
}

function MediaPreview({ root, item }: { root: string; item: MediaItem }) {
  const source = rawUrl(root, item.path)
  const kind = mediaKind('', item.name)

  return (
    <section aria-label={`Preview de ${safeDisplayName(item.name)}`} className="space-y-3">
      <div>
        <h2 className="truncate font-mono text-sm font-semibold">{safeDisplayName(item.name)}</h2>
        <p className="mt-0.5 text-xs text-cais-muted">
          {kind === 'other' ? 'arquivo' : kind} · {formatSize(item.size)}
        </p>
      </div>

      {kind === 'image' && (
        <img
          src={source}
          alt={`Conteúdo de ${safeDisplayName(item.name)}`}
          className="max-h-[34rem] max-w-full border border-cais-line"
        />
      )}
      {kind === 'pdf' && (
        <p className="border border-cais-line px-3 py-2 text-sm text-cais-muted">
          PDF é servido como download para não executar JavaScript no visualizador dentro da origem
          do app.
        </p>
      )}
      {kind === 'audio' && <audio controls src={source} className="w-full" />}
      {kind === 'video' && <video controls src={source} className="max-h-[34rem] w-full border border-cais-line" />}
      {kind === 'other' && (
        <p className="border border-cais-line px-3 py-2 text-sm text-cais-muted">
          Este tipo não tem preview embutido.
        </p>
      )}

      <a
        href={source}
        className="cais-raw-link inline-flex items-center border border-cais-line bg-cais-panel px-3 py-2 text-sm font-semibold"
      >
        Abrir arquivo bruto
      </a>
    </section>
  )
}

export default App
