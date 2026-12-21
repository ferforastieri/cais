import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'

import {
  ApiFailure,
  copyEntry,
  createDirectory,
  deleteEntry,
  friendlyError,
  fileProbeUrl,
  fileUrl,
  getJson,
  isMediaFile,
  logout,
  moveEntry,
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
import { AgentDialog } from './AgentDialog'
import { ChatPanel } from './ChatPanel'
import { CommandPalette, type PaletteAction } from './CommandPalette'
import { safeDisplayName } from './display'
import { DialogPanel } from './DialogPanel'
import { isLargeText } from './limits'
import { isTextLike } from './fileKinds'
import { MediaViewer, type ViewerItem } from './MediaViewer'
import { PWA_INSTALL_EVENT, PWA_RECONNECT_EVENT } from './pwa'
import { SearchPanel } from './SearchPanel'
import { SettingsDialog } from './SettingsDialog'
import { TrashPanel } from './TrashPanel'
import { UpdateAlert, UpdateDrawer } from './UpdatePanel'
import { useUpdateStatus } from './updateStatus'
import { UploadQueue, type UploadTask } from './UploadQueue'
import { usePane } from './usePane'
import { WorkspaceScreen } from './WorkspaceScreen'
import { useTheme } from './theme'

type AuthState = 'loading' | 'anonymous' | 'ready'

type Preview = {
  root: string
  path: string
  entry: Entry
}

type DialogState =
  | { kind: 'mkdir' }
  | { kind: 'new-text' }
  | { kind: 'rename'; entry: Entry; entryPath: string }
  | { kind: 'delete'; entry: Entry; entryPath: string }
  | { kind: 'path' }
  | { kind: 'transfer'; mode: 'copy' | 'move'; entry: Entry; entryPath: string }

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
    case 'new-text':
      return 'Novo texto'
    case 'rename':
      return 'Renomear item'
    case 'delete':
      return 'Apagar item'
    case 'path':
      return 'Abrir caminho'
    case 'transfer':
      return dialog.mode === 'copy' ? 'Copiar item' : 'Mover item'
  }
}

function dialogConfirm(dialog: DialogState): string {
  switch (dialog.kind) {
    case 'mkdir':
      return 'Criar pasta'
    case 'new-text':
      return 'Criar texto'
    case 'rename':
      return 'Renomear'
    case 'delete':
      return 'Apagar'
    case 'path':
      return 'Abrir'
    case 'transfer':
      return dialog.mode === 'copy' ? 'Copiar' : 'Mover'
  }
}

function errorMessage(error: unknown): string {
  return friendlyError(error, 'falha inesperada')
}

function App() {
  const [auth, setAuth] = useState<AuthState>('loading')
  const [needsSetup, setNeedsSetup] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [username, setUsername] = useState('')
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
          const session = await getJson<SessionInfo>('/api/auth/session')
          if (active) {
            setUsername(session.user?.username ?? '')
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
        onReady={(name) => {
          setFailure(null)
          setUsername(name)
          setAuth('ready')
        }}
      />
    )
  }

  return (
    <Workspace
      theme={theme}
      username={username}
      onToggleTheme={toggleTheme}
      onLogout={() => void signOut()}
    />
  )
}

function LoginScreen({
  needsSetup,
  initialError,
  onReady,
}: {
  needsSetup: boolean
  initialError: string | null
  onReady: (username: string) => void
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
      onReady(username.trim())
    } catch (error) {
      setFailure(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="auth-shell grid place-items-center px-4 py-10">
      <section className="w-full max-w-sm border border-cais-line bg-cais-panel p-6">
        <div className="flex items-center justify-between gap-3 border-b border-cais-line pb-3">
          <span className="flex items-center gap-2">
            <img src="/favicon.svg" alt="" className="cais-logo-img" />
            <span className="cais-brand-mark">Cais</span>
          </span>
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
  username,
  onToggleTheme,
  onLogout,
}: {
  theme: 'light' | 'dark'
  username: string
  onToggleTheme: () => void
  onLogout: () => void
}) {
  const [roots, setRoots] = useState<RootInfo[]>([])
  const [rootsReady, setRootsReady] = useState(false)
  const [globalFailure, setGlobalFailure] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const pane = usePane(roots, 0)

  const [preview, setPreview] = useState<Preview | null>(null)
  const [previewFailure, setPreviewFailure] = useState<string | null>(null)
  const [file, setFile] = useState<TextContent | null>(null)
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
  const [dialogTargetRoot, setDialogTargetRoot] = useState('')
  const [dialogTargetPath, setDialogTargetPath] = useState('')
  const [uploadPolicy, setUploadPolicy] = useState<OverwritePolicy>('refuse')

  const [showSearch, setShowSearch] = useState(false)
  const [showTrash, setShowTrash] = useState(false)
  const [showPalette, setShowPalette] = useState(false)
  const [showUpdate, setShowUpdate] = useState(false)
  const [showAgent, setShowAgent] = useState(false)
  const [showSettings, setShowSettings] = useState(false)
  const [showChat, setShowChat] = useState(false)
  const [treeVersion, setTreeVersion] = useState(0)
  const update = useUpdateStatus()

  const [uploads, setUploads] = useState<PendingUpload[]>([])
  const uploadQueue = useRef<PendingUpload[]>([])
  const uploading = useRef(false)
  const uploadInput = useRef<HTMLInputElement>(null)
  const cameraInput = useRef<HTMLInputElement>(null)

  const drafts = useRef(new Map<string, string>())
  const dirtyRef = useRef(false)
  const noticeTimer = useRef<number | null>(null)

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

  const paneRoot = pane.root
  const setPaneRoot = pane.setRoot
  const refreshRoots = useCallback(async () => {
    try {
      const payload = await getJson<{ roots: RootInfo[] }>('/api/roots')
      setRoots(payload.roots)
      setRootsReady(true)
      setGlobalFailure(null)
      setTreeVersion((value) => value + 1)
      if (paneRoot && !payload.roots.some((root) => root.name === paneRoot)) {
        setPaneRoot(payload.roots[0]?.name ?? '')
      }
    } catch (error) {
      setGlobalFailure(errorMessage(error))
    }
  }, [paneRoot, setPaneRoot])

  const showNotice = useCallback((text: string) => {
    setNotice(text)
    if (noticeTimer.current) {
      window.clearTimeout(noticeTimer.current)
    }
    noticeTimer.current = window.setTimeout(() => setNotice(null), 2600)
  }, [])

  useEffect(() => {
    return () => {
      if (noticeTimer.current) {
        window.clearTimeout(noticeTimer.current)
      }
    }
  }, [])

  useEffect(() => {
    const readOnly = roots.find((root) => root.name === pane.root)?.read_only ?? false
    window.CaisAndroid?.setLocation(pane.root, pane.path, readOnly, window.location.origin)
  }, [pane.root, pane.path, roots])

  const paneRefresh = pane.refresh
  const refreshAll = useCallback(() => {
    paneRefresh()
    setTreeVersion((value) => value + 1)
  }, [paneRefresh])

  useEffect(() => {
    const onNativeRefresh = (): void => {
      refreshAll()
    }
    window.addEventListener('cais:native-refresh', onNativeRefresh)
    return () => window.removeEventListener('cais:native-refresh', onNativeRefresh)
  }, [refreshAll])

  const reconnect = pane.reconnect
  useEffect(() => {
    const onReconnect = (): void => {
      setGlobalFailure(null)
      void (async () => {
        try {
          const payload = await getJson<{ roots: RootInfo[] }>('/api/roots')
          setRoots(payload.roots)
          setGlobalFailure(null)
          reconnect()
        } catch (error) {
          setGlobalFailure(errorMessage(error))
        }
      })()
    }
    window.addEventListener(PWA_RECONNECT_EVENT, onReconnect)
    return () => window.removeEventListener(PWA_RECONNECT_EVENT, onReconnect)
  }, [reconnect])

  const closePreviewNow = useCallback(() => {
    setPreview(null)
    setFile(null)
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

  function navigate(next: string): void {
    requestNavigation(() => {
      pane.navigate(next)
      if (preview) {
        closePreviewNow()
      }
    })
  }

  function changeRoot(root: string): void {
    requestNavigation(() => {
      pane.setRoot(root)
      if (preview) {
        closePreviewNow()
      }
    })
  }

  async function openText(root: string, entryPath: string, entry: Entry): Promise<void> {
    setPreview({ root, path: entryPath, entry })
    setOpening(true)
    setFile(null)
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

  function openEntry(entry: Entry): void {
    const entryPath = joinPath(pane.path, entry.name)

    if (entry.kind === 'directory') {
      navigate(entryPath)
      return
    }

    requestNavigation(() => {
      if (isMediaFile(entry.name)) {
        setPreview({ root: pane.root, path: entryPath, entry })
        setFile(null)
        setPreviewFailure(null)
        setDraft(null)
        return
      }
      void openText(pane.root, entryPath, entry)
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
    pane.patchEntry(saved.path, { size: saved.size, modified_ms: saved.modified_ms ?? undefined })
    showNotice('Arquivo salvo.')
  }

  function reloadPreview(): void {
    if (!preview) {
      return
    }
    drafts.current.delete(`${preview.root}:${preview.path}`)
    setDraft(null)
    dirtyRef.current = false
    setDirty(false)
    void openText(preview.root, preview.path, preview.entry)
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
        if (showSearch) {
          setShowSearch(false)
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
        if (showAgent) {
          setShowAgent(false)
          return
        }
        if (showSettings) {
          setShowSettings(false)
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
    showAgent,
    showSettings,
    showChat,
  ])

  function openDialog(next: DialogState): void {
    setDialog(next)
    setDialogError(null)
    setDialogBusy(false)
    setDialogPolicy('refuse')

    if (next.kind === 'mkdir' || next.kind === 'new-text') {
      setDialogName('')
    } else if (next.kind === 'rename') {
      setDialogName(next.entry.name)
    } else if (next.kind === 'path') {
      setDialogName(pane.path)
    } else if (next.kind === 'transfer') {
      setDialogTargetRoot(pane.root)
      setDialogTargetPath(pane.path)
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
      if (dialog.kind === 'mkdir') {
        const name = dialogName.trim()
        if (!name) {
          throw new Error('informe o nome da pasta')
        }
        await createDirectory(pane.root, joinPath(pane.path, name), dialogPolicy)
        showNotice('Pasta criada.')
      } else if (dialog.kind === 'new-text') {
        const name = dialogName.trim()
        if (!name) {
          throw new Error('informe o nome do arquivo')
        }
        const target = joinPath(pane.path, name)
        const empty = new File([''], name, { type: 'text/plain' })
        await uploadFile(pane.root, target, empty, dialogPolicy, () => undefined)
        setDialog(null)
        refreshAll()
        void openText(pane.root, target, {
          name,
          kind: 'file',
          size: 0,
          modified_ms: Date.now(),
          hidden: false,
        })
        showNotice('Texto criado.')
        return
      } else if (dialog.kind === 'rename') {
        const name = dialogName.trim()
        if (!name) {
          throw new Error('informe o novo nome')
        }
        const renamed = await renameEntry(pane.root, dialog.entryPath, name, dialogPolicy)
        pane.rekeySelection(dialog.entry.name, renamed.name)
        showNotice('Item renomeado.')
      } else if (dialog.kind === 'delete') {
        await deleteEntry(pane.root, dialog.entryPath)
        if (preview && preview.path === dialog.entryPath) {
          closePreviewNow()
        }
        showNotice('Item movido para a lixeira.')
      } else if (dialog.kind === 'transfer') {
        const folder = dialogTargetPath.trim().replace(/^\/+|\/+$/g, '')
        if (!dialogTargetRoot) {
          throw new Error('escolha a raiz de destino')
        }
        const target = joinPath(folder, dialog.entry.name)
        const action = dialog.mode === 'copy' ? copyEntry : moveEntry
        await action(pane.root, dialog.entryPath, dialogTargetRoot, target, dialogPolicy)
        if (dialog.mode === 'move' && preview && preview.path === dialog.entryPath) {
          closePreviewNow()
        }
        showNotice(dialog.mode === 'copy' ? 'Item copiado.' : 'Item movido.')
      } else {
        setDialog(null)
        navigate(dialogName.trim())
        return
      }

      setDialog(null)
      refreshAll()
    } catch (error) {
      setDialogError(errorMessage(error))
      if (dialog.kind === 'delete') {
        refreshAll()
      }
    } finally {
      setDialogBusy(false)
    }
  }

  function requestUpload(): void {
    uploadInput.current?.click()
  }

  function requestCamera(): void {
    if (!secureContext) {
      return
    }
    cameraInput.current?.click()
  }

  function enqueueUploads(files: FileList | File[], source: 'files' | 'camera' = 'files'): void {
    const list = Array.from(files)
    if (list.length === 0 || !pane.root) {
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

  function openTransferDialog(entry: Entry, mode: 'copy' | 'move'): void {
    openDialog({
      kind: 'transfer',
      mode,
      entry,
      entryPath: joinPath(pane.path, entry.name),
    })
  }

  async function moveByDrag(
    dragged: { entry: Entry; path: string },
    targetRoot: string,
    targetPath: string,
  ): Promise<void> {
    const fromPath = joinPath(dragged.path, dragged.entry.name)
    const target = joinPath(targetPath, dragged.entry.name)
    if (targetRoot === pane.root && targetPath === pane.path) {
      showNotice('O arquivo já está nesta pasta.')
      return
    }
    try {
      await moveEntry(pane.root, fromPath, targetRoot, target, 'refuse')
      refreshAll()
      showNotice(`Movido para ${targetPath || targetRoot}.`)
    } catch (error) {
      if (error instanceof ApiFailure && error.status === 409) {
        openDialog({
          kind: 'transfer',
          mode: 'move',
          entry: dragged.entry,
          entryPath: fromPath,
        })
        setDialogTargetRoot(targetRoot)
        setDialogTargetPath(targetPath)
        setDialogPolicy('rename')
        setDialogError('O destino já tem um item com este nome. Escolha o que fazer.')
        return
      }
      setGlobalFailure(errorMessage(error))
    }
  }

  function openSearchResult(item: SearchItem): void {
    const target = item.path
    requestNavigation(() => {
      setShowSearch(false)
      if (item.kind === 'directory') {
        pane.navigate(target)
        if (preview) {
          closePreviewNow()
        }
        return
      }
      const parent = parentPath(target)
      if (parent !== pane.path) {
        pane.navigate(parent)
      }
      const entry: Entry = {
        name: item.name,
        display_name: item.display_name,
        unsafe_name: item.unsafe_name,
        kind: item.kind,
        size: item.size,
        modified_ms: item.modified_ms,
        hidden: false,
      }
      if (isMediaFile(item.name)) {
        setPreview({ root: pane.root, path: target, entry })
        setFile(null)
      } else {
        void openText(pane.root, target, entry)
      }
    })
  }

  const rootInfo = roots.find((item) => item.name === pane.root)
  const readOnly = rootInfo?.read_only ?? false
  const selected = pane.selectedEntry

  const paletteActions: PaletteAction[] = [
    {
      id: 'path',
      label: 'Abrir caminho…',
      hint: 'pasta atual',
      keywords: 'pasta ir navegar',
      run: () => openDialog({ kind: 'path' }),
    },
    {
      id: 'root',
      label: 'Ir para a raiz',
      keywords: 'topo inicio',
      run: () => navigate(''),
    },
    {
      id: 'parent',
      label: 'Subir uma pasta',
      keywords: 'voltar acima',
      disabled: !pane.path,
      run: () => navigate(parentPath(pane.path)),
    },
    {
      id: 'mkdir',
      label: 'Nova pasta',
      keywords: 'criar diretorio',
      disabled: readOnly || !pane.root,
      run: () => openDialog({ kind: 'mkdir' }),
    },
    {
      id: 'new-text',
      label: 'Novo texto',
      keywords: 'criar arquivo escrever',
      disabled: readOnly || !pane.root,
      run: () => openDialog({ kind: 'new-text' }),
    },
    {
      id: 'upload',
      label: 'Enviar arquivos',
      keywords: 'upload subir',
      disabled: readOnly || !pane.root,
      run: requestUpload,
    },
    {
      id: 'camera',
      label: secureContext ? 'Tirar foto e enviar' : 'Tirar foto e enviar (exige HTTPS)',
      keywords: 'camera foto imagem',
      disabled: readOnly || !pane.root || !secureContext,
      run: requestCamera,
    },
    {
      id: 'search',
      label: 'Buscar arquivo',
      hint: 'nome ou conteúdo',
      keywords: 'procurar localizar',
      disabled: !pane.root,
      run: () => setShowSearch(true),
    },
    {
      id: 'copy',
      label: 'Copiar seleção para…',
      keywords: 'transferir duplicar',
      disabled: !selected || readOnly,
      run: () => selected && openTransferDialog(selected, 'copy'),
    },
    {
      id: 'move',
      label: 'Mover seleção para…',
      keywords: 'transferir',
      disabled: !selected || readOnly,
      run: () => selected && openTransferDialog(selected, 'move'),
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
      id: 'agent',
      label: 'Agente…',
      keywords: 'harness ia terminal mcp',
      run: () => setShowAgent(true),
    },
    {
      id: 'settings',
      label: 'Pastas permitidas…',
      keywords: 'configuração raízes acesso ajustes pastas',
      run: () => setShowSettings(true),
    },
    {
      id: 'chat',
      label: 'Chat com o harness…',
      hint: 'pasta atual',
      keywords: 'chat harness conversar ia',
      disabled: !pane.root,
      run: () => setShowChat(true),
    },
  ]

  const siblings: ViewerItem[] = preview
    ? pane.entries
        .filter((entry) => entry.kind !== 'directory' && (isMediaFile(entry.name) || isTextLike(entry.name)))
        .map((entry) => ({ entry, path: joinPath(pane.path, entry.name) }))
    : []

  return (
    <WorkspaceScreen
      roots={roots}
      rootsReady={rootsReady}
      pane={pane}
      rootReadOnly={readOnly}
      theme={theme}
      username={username}
      updateFailure={Boolean(update.failure)}
      onOpenUpdate={() => setShowUpdate(true)}
      onNavigate={navigate}
      onRootChange={changeRoot}
      onOpen={openEntry}
      onPreview={(entry) => {
        const entryPath = joinPath(pane.path, entry.name)
        requestNavigation(() => {
          if (isMediaFile(entry.name)) {
            setPreview({ root: pane.root, path: entryPath, entry })
            setFile(null)
            setPreviewFailure(null)
            setDraft(null)
          } else {
            void openText(pane.root, entryPath, entry)
          }
        })
      }}
      onNewFolder={() => openDialog({ kind: 'mkdir' })}
      onNewText={() => openDialog({ kind: 'new-text' })}
      onUpload={requestUpload}
      onCamera={requestCamera}
      cameraAllowed={secureContext}
      onSearch={() => setShowSearch(true)}
      onTrash={() => setShowTrash(true)}
      onAgent={() => setShowAgent(true)}
      onSettings={() => setShowSettings(true)}
      onToggleTheme={onToggleTheme}
      onLogout={onLogout}
      onRename={(entry) =>
        openDialog({ kind: 'rename', entry, entryPath: joinPath(pane.path, entry.name) })
      }
      onDelete={(entry) =>
        openDialog({ kind: 'delete', entry, entryPath: joinPath(pane.path, entry.name) })
      }
      onCopyTo={(entry) => openTransferDialog(entry, 'copy')}
      onMoveTo={(entry) => openTransferDialog(entry, 'move')}
      onDropMove={(dragged, targetRoot, targetPath) => void moveByDrag(dragged, targetRoot, targetPath)}
      onRefresh={refreshAll}
      onPalette={() => setShowPalette(true)}
      onInstall={() => window.dispatchEvent(new Event(PWA_INSTALL_EVENT))}
      treeVersion={treeVersion}
    >
      {globalFailure && (
        <p role="alert" className="ws-global-error">
          {globalFailure}
          <button type="button" className="ws-ghost-btn" onClick={() => setGlobalFailure(null)}>
            Fechar
          </button>
        </p>
      )}

      <UpdateAlert failure={update.failure} onOpen={() => setShowUpdate(true)} />

      {notice && (
        <div className="ws-toast ws-show" role="status">
          {notice}
        </div>
      )}

      {uploads.length > 0 && (
        <div className="ws-dock">
          <section aria-label="Envios">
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

      {showSearch && (
        <div
          className="cais-overlay"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              setShowSearch(false)
            }
          }}
        >
          <DialogPanel className="cais-drawer" role="dialog" aria-modal="true" aria-label="Buscar arquivos">
            <header className="cais-drawer-head">
              <span className="cais-kicker">Busca</span>
              <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-cais-muted">
                {pane.root}:{pane.path || '/'}
              </span>
              <button type="button" className="cais-small-button" onClick={() => setShowSearch(false)}>
                Fechar
              </button>
            </header>
            <div className="min-h-0 flex-1 overflow-y-auto p-2">
              <SearchPanel
                root={pane.root}
                path={pane.path}
                onClose={() => setShowSearch(false)}
                onOpen={openSearchResult}
              />
            </div>
          </DialogPanel>
        </div>
      )}

      {showTrash && (
        <div
          className="cais-overlay"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              setShowTrash(false)
            }
          }}
        >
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
              <TrashPanel onClose={() => setShowTrash(false)} onChanged={refreshAll} />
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

      {showAgent && (
        <AgentDialog
          onClose={() => setShowAgent(false)}
          onOpenChat={() => {
            setShowAgent(false)
            setShowChat(true)
          }}
        />
      )}

      {showSettings && (
        <SettingsDialog
          onClose={() => setShowSettings(false)}
          onChanged={refreshRoots}
        />
      )}

      {showChat && (
        <ChatPanel
          key={`${pane.root}:${pane.path}`}
          root={pane.root}
          path={pane.path}
          onClose={() => setShowChat(false)}
          onOpenAgent={() => {
            setShowChat(false)
            setShowAgent(true)
          }}
        />
      )}

      {preview && (
        <MediaViewer
          root={preview.root}
          path={preview.path}
          entry={preview.entry}
          file={file}
          opening={opening}
          failure={previewFailure}
          draft={draft}
          editorKey={editorKey}
          siblings={siblings}
          onSelect={(item) => {
            requestNavigation(() => {
              if (isMediaFile(item.entry.name)) {
                setPreview({ root: preview.root, path: item.path, entry: item.entry })
                setFile(null)
                setPreviewFailure(null)
                setDraft(null)
              } else {
                void openText(preview.root, item.path, item.entry)
              }
            })
          }}
          onClose={() => requestNavigation(closePreviewNow)}
          onSaved={onSaved}
          onReload={reloadPreview}
          onDirtyChange={onDirtyChange}
        />
      )}

      {dialog && (
        <ActionDialog
          title={dialogTitle(dialog)}
          description={
            dialog.kind === 'mkdir'
              ? `A pasta será criada em ${safeDisplayName(pane.path || pane.root || '/')}.`
              : dialog.kind === 'new-text'
                ? `O texto será criado em ${safeDisplayName(pane.path || pane.root || '/')}.`
                : dialog.kind === 'delete'
                  ? 'O item vai para a lixeira e pode ser restaurado até a data de expiração.'
                  : dialog.kind === 'path'
                    ? 'Caminho relativo à raiz.'
                    : dialog.kind === 'transfer'
                      ? `${dialog.mode === 'copy' ? 'Copiar' : 'Mover'} ${safeDisplayName(dialog.entry.name)} para ${safeDisplayName(dialogTargetRoot)}:${safeDisplayName(dialogTargetPath || '/')}.`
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
          {dialog.kind === 'path' ? (
            <label className="flex flex-col gap-1 text-sm font-semibold">
              Caminho
              <input
                value={dialogName}
                onChange={(event) => setDialogName(event.target.value)}
                className="h-9 border border-cais-line bg-cais-panel-2 px-2 font-mono text-sm font-normal"
              />
            </label>
          ) : dialog.kind === 'mkdir' || dialog.kind === 'rename' || dialog.kind === 'new-text' ? (
            <label className="flex flex-col gap-1 text-sm font-semibold">
              {dialog.kind === 'mkdir'
                ? 'Nome da pasta'
                : dialog.kind === 'new-text'
                  ? 'Nome do texto'
                  : 'Novo nome'}
              <input
                value={dialogName}
                onChange={(event) => setDialogName(event.target.value)}
                className="h-9 border border-cais-line bg-cais-panel-2 px-2 font-normal"
                placeholder={dialog.kind === 'new-text' ? 'nota.md' : undefined}
              />
            </label>
          ) : null}

          {dialog.kind === 'transfer' && (
            <div className="flex flex-col gap-2 border border-cais-line bg-cais-panel-2 p-3 text-sm">
              <label className="flex flex-col gap-1 font-semibold">
                Raiz de destino
                <select
                  value={dialogTargetRoot}
                  onChange={(event) => setDialogTargetRoot(event.target.value)}
                  className="cais-root-select h-9"
                >
                  {roots.map((root) => (
                    <option key={root.name} value={root.name}>
                      {root.name}
                      {root.read_only ? ' · somente leitura' : ''}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1 font-semibold">
                Pasta de destino
                <input
                  value={dialogTargetPath}
                  onChange={(event) => setDialogTargetPath(event.target.value)}
                  className="h-9 border border-cais-line bg-cais-panel px-2 font-mono text-sm font-normal"
                  placeholder="vazio = raiz"
                />
              </label>
            </div>
          )}

          {dialog.kind === 'delete' ? (
            <p className="border border-cais-warn/40 bg-cais-warn-soft px-3 py-2 text-sm text-cais-warn-ink">
              Nada é apagado de verdade agora; o item fica recuperável na lixeira.
            </p>
          ) : dialog.kind === 'path' ? null : dialog.kind === 'new-text' ? (
            <p className="text-sm text-cais-muted">
              O arquivo nasce vazio e abre no editor logo depois.
            </p>
          ) : (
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
    </WorkspaceScreen>
  )
}

export default App
