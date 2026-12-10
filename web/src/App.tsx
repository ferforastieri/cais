import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'

import {
  ApiFailure,
  copyEntry,
  createDirectory,
  deleteEntry,
  entriesUrl,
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
  resetCsrf,
  sendJson,
  uploadFile,
  type DirectoryPage,
  type Entry,
  type OverwritePolicy,
  type RootInfo,
  type SavedFile,
  type SearchItem,
  type SessionInfo,
  type TextContent,
} from './api'
import { ActionDialog, PolicyField } from './ActionDialog'
import { safeDisplayName } from './display'
import { Editor } from './Editor'
import { TextViewer } from './TextViewer'
import { isLargeText } from './limits'
import { TrashPanel } from './TrashPanel'
import { UploadQueue, type UploadTask } from './UploadQueue'
import { SearchPanel } from './SearchPanel'

type AuthState = 'loading' | 'anonymous' | 'ready'

type MediaItem = {
  path: string
  name: string
  size: number
}

type Selection = {
  entry: Entry
  path: string
}

type DialogState =
  | { kind: 'mkdir' }
  | { kind: 'rename'; entry: Entry; entryPath: string }
  | { kind: 'transfer'; mode: 'copy' | 'move'; entry: Entry; entryPath: string }
  | { kind: 'delete'; entry: Entry; entryPath: string }

type PendingUpload = UploadTask & {
  file: File
  policy: OverwritePolicy
}

function joinPath(base: string, name: string): string {
  return base ? `${base}/${name}` : name
}

function dialogTitle(dialog: DialogState): string {
  switch (dialog.kind) {
    case 'mkdir':
      return 'Nova pasta'
    case 'rename':
      return 'Renomear item'
    case 'transfer':
      return dialog.mode === 'copy' ? 'Copiar item' : 'Mover item'
    case 'delete':
      return 'Apagar item'
  }
}

function dialogConfirm(dialog: DialogState): string {
  switch (dialog.kind) {
    case 'mkdir':
      return 'Criar pasta'
    case 'rename':
      return 'Renomear'
    case 'transfer':
      return dialog.mode === 'copy' ? 'Copiar' : 'Mover'
    case 'delete':
      return 'Apagar'
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiFailure) {
    return error.message
  }
  return error instanceof Error ? error.message : 'falha inesperada'
}

function App() {
  const [auth, setAuth] = useState<AuthState>('loading')
  const [needsSetup, setNeedsSetup] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)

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
    return () => {
      active = false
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
        <p className="text-sm text-cais-ink/70">Carregando o Cais…</p>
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

  return <Browser onLogout={() => void signOut()} />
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
    <main className="grid min-h-svh place-items-center px-6 py-12">
      <section className="w-full max-w-md rounded-lg border border-cais-line bg-cais-panel p-6">
        <p className="font-mono text-xs tracking-[0.28em] text-cais-accent uppercase">
          {needsSetup ? 'Primeiro acesso' : 'Acesso'}
        </p>
        <h1 className="mt-2 text-3xl font-semibold tracking-tight">Cais</h1>
        <p className="mt-2 text-sm leading-relaxed text-cais-ink/75">
          {needsSetup
            ? 'Crie o administrador único deste servidor. A senha precisa ter pelo menos 12 caracteres.'
            : 'Entre para navegar e editar os arquivos das raízes configuradas.'}
        </p>

        <form className="mt-6 space-y-4" onSubmit={(event) => void submit(event)}>
          <label className="flex flex-col gap-1 text-sm font-semibold">
            Usuário
            <input
              name="username"
              autoComplete="username"
              required
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              className="rounded border border-cais-line bg-cais-paper px-3 py-2 font-normal"
            />
          </label>
          <label className="flex flex-col gap-1 text-sm font-semibold">
            Senha
            <input
              name="password"
              type="password"
              autoComplete={needsSetup ? 'new-password' : 'current-password'}
              required
              minLength={needsSetup ? 12 : undefined}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              className="rounded border border-cais-line bg-cais-paper px-3 py-2 font-normal"
            />
          </label>

          {failure && (
            <p role="alert" className="rounded border border-[#b4453b] bg-[#f8e2df] px-3 py-2 text-sm text-[#6d211b]">
              {failure}
            </p>
          )}

          <button
            type="submit"
            disabled={busy}
            className="w-full rounded bg-cais-accent px-4 py-2.5 font-semibold text-white disabled:opacity-50"
          >
            {busy ? 'Aguarde…' : needsSetup ? 'Criar administrador' : 'Entrar'}
          </button>
        </form>
      </section>
    </main>
  )
}

function Browser({ onLogout }: { onLogout: () => void }) {
  const [roots, setRoots] = useState<RootInfo[]>([])
  const [root, setRoot] = useState('')
  const [path, setPath] = useState('')
  const [page, setPage] = useState<DirectoryPage | null>(null)
  const [file, setFile] = useState<TextContent | null>(null)
  const [media, setMedia] = useState<MediaItem | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [opening, setOpening] = useState(false)
  const [editorKey, setEditorKey] = useState(0)
  const [dirty, setDirty] = useState(false)
  const [draft, setDraft] = useState<string | null>(null)
  const [pendingAction, setPendingAction] = useState<null | (() => void)>(null)
  const [refreshKey, setRefreshKey] = useState(0)
  const [showTrash, setShowTrash] = useState(false)
  const [showSearch, setShowSearch] = useState(false)
  const [selection, setSelection] = useState<Selection | null>(null)
  const [dialog, setDialog] = useState<DialogState | null>(null)
  const [dialogBusy, setDialogBusy] = useState(false)
  const [dialogError, setDialogError] = useState<string | null>(null)
  const [dialogName, setDialogName] = useState('')
  const [targetRoot, setTargetRoot] = useState('')
  const [targetPath, setTargetPath] = useState('')
  const [dialogPolicy, setDialogPolicy] = useState<OverwritePolicy>('refuse')
  const [uploadPolicy, setUploadPolicy] = useState<OverwritePolicy>('refuse')
  const [uploads, setUploads] = useState<PendingUpload[]>([])
  const uploadQueue = useRef<PendingUpload[]>([])
  const pumping = useRef(false)
  const uploadInput = useRef<HTMLInputElement>(null)
  const drafts = useRef(new Map<string, string>())
  const dirtyRef = useRef(false)

  useEffect(() => {
    let active = true

    getJson<{ roots: RootInfo[] }>('/api/roots')
      .then((payload) => {
        if (!active) {
          return
        }
        setRoots(payload.roots)
        if (payload.roots.length > 0) {
          setRoot(payload.roots[0].name)
        } else {
          setLoading(false)
        }
      })
      .catch((error) => {
        if (active) {
          setFailure(errorMessage(error))
          setLoading(false)
        }
      })

    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    if (!root) {
      return
    }

    let active = true

    getJson<DirectoryPage>(entriesUrl(root, path))
      .then((payload) => {
        if (active) {
          setPage(payload)
        }
      })
      .catch((error) => {
        if (active) {
          setFailure(errorMessage(error))
          setPage(null)
        }
      })
      .finally(() => {
        if (active) {
          setLoading(false)
        }
      })

    return () => {
      active = false
    }
  }, [root, path, refreshKey])

  const currentRoot = roots.find((item) => item.name === root)
  const refresh = useCallback(() => setRefreshKey((value) => value + 1), [])

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        const target = event.target
        if (
          target instanceof HTMLElement &&
          target.closest('input, textarea, [contenteditable="true"]')
        ) {
          // Dentro de um campo de edição o atalho é do texto, não da busca
          // global. O editor trata Ctrl+K para buscar dentro do arquivo.
          return
        }
        event.preventDefault()
        setShowTrash(false)
        setShowSearch((value) => !value)
      }
      if (event.key === 'Escape') {
        setShowSearch(false)
      }
    }

    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  function closeFile(): void {
    setFile(null)
    setMedia(null)
    setFailure(null)
    setDraft(null)
  }

  function navigateTo(nextPath: string): void {
    dirtyRef.current = false
    setDirty(false)
    setSelection(null)
    if (nextPath !== path) {
      setLoading(true)
    }
    setFailure(null)
    setPath(nextPath)
    closeFile()
  }

  function requestNavigation(action: () => void): void {
    if (dirtyRef.current) {
      setPendingAction(() => action)
      return
    }
    action()
  }

  const onDirtyChange = useCallback(
    (nextDirty: boolean, value: string) => {
      dirtyRef.current = nextDirty
      setDirty(nextDirty)
      if (!file) {
        return
      }
      const key = `${root}:${file.path}`
      if (nextDirty) {
        drafts.current.set(key, value)
      } else {
        drafts.current.delete(key)
      }
    },
    [file, root],
  )

  async function openText(filePath: string): Promise<void> {
    setOpening(true)
    setFile(null)
    setMedia(null)
    setFailure(null)
    setDraft(null)

    try {
      const probe = await getJson<TextContent>(fileProbeUrl(root, filePath))
      if (probe.binary || isLargeText(probe)) {
        setFile(probe)
        return
      }

      const payload = await getJson<TextContent>(fileUrl(root, filePath))
      setDraft(drafts.current.get(`${root}:${filePath}`) ?? null)
      setFile(payload)
      setEditorKey((value) => value + 1)
    } catch (error) {
      setFailure(errorMessage(error))
      setFile(null)
    } finally {
      setOpening(false)
    }
  }

  function openEntryNow(entry: Entry): void {
    const target = path ? `${path}/${entry.name}` : entry.name

    if (entry.kind === 'directory') {
      navigateTo(target)
      return
    }

    if (isMediaFile(entry.name)) {
      setFile(null)
      setFailure(null)
      setDraft(null)
      setMedia({ path: target, name: entry.name, size: entry.size })
      return
    }

    void openText(target)
  }

  function openEntry(entry: Entry): void {
    requestNavigation(() => openEntryNow(entry))
  }

  function openSearchResult(item: SearchItem): void {
    const parent = item.path.includes('/')
      ? item.path.slice(0, item.path.lastIndexOf('/'))
      : ''

    if (item.kind === 'directory') {
      requestNavigation(() => {
        setShowSearch(false)
        navigateTo(item.path)
      })
      return
    }

    requestNavigation(() => {
      setShowSearch(false)
      if (parent !== path) {
        navigateTo(parent)
      }
      if (isMediaFile(item.name)) {
        setFile(null)
        setDraft(null)
        setMedia({ path: item.path, name: item.name, size: item.size })
      } else {
        void openText(item.path)
      }
    })
  }

  async function loadMore(): Promise<void> {
    if (!page?.next_cursor || loadingMore) {
      return
    }

    setLoadingMore(true)
    try {
      const next = await getJson<DirectoryPage>(entriesUrl(root, path, page.next_cursor))
      setPage((previous) =>
        previous
          ? { ...previous, entries: [...previous.entries, ...next.entries], next_cursor: next.next_cursor }
          : next,
      )
    } catch (error) {
      setFailure(errorMessage(error))
    } finally {
      setLoadingMore(false)
    }
  }

  function onSaved(saved: SavedFile): void {
    drafts.current.delete(`${root}:${saved.path}`)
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
    setPage((previous) => {
      if (!previous) {
        return previous
      }
      const currentPath = (name: string): string => (path ? `${path}/${name}` : name)
      return {
        ...previous,
        entries: previous.entries.map((entry) =>
          currentPath(entry.name) === saved.path
            ? { ...entry, size: saved.size, modified_ms: saved.modified_ms ?? entry.modified_ms }
            : entry,
        ),
      }
    })
  }

  function reloadCurrent(): void {
    if (!file) {
      return
    }
    drafts.current.delete(`${root}:${file.path}`)
    setDraft(null)
    dirtyRef.current = false
    setDirty(false)
    void openText(file.path)
  }

  function openDialog(next: DialogState): void {
    setDialog(next)
    setDialogError(null)
    setDialogBusy(false)
    setDialogPolicy('refuse')

    if (next.kind === 'mkdir') {
      setDialogName('')
    } else if (next.kind === 'rename') {
      setDialogName(next.entry.name)
    } else if (next.kind === 'transfer') {
      setTargetRoot(root)
      if (next.mode === 'copy') {
        const parent = next.entryPath.includes('/')
          ? next.entryPath.slice(0, next.entryPath.lastIndexOf('/'))
          : ''
        setTargetPath(joinPath(parent, `${next.entry.name} (copia)`))
      } else {
        setTargetPath(next.entryPath)
      }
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
        await createDirectory(root, joinPath(path, name), dialogPolicy)
      } else if (dialog.kind === 'rename') {
        const name = dialogName.trim()
        if (!name) {
          throw new Error('informe o novo nome')
        }
        await renameEntry(root, dialog.entryPath, name, dialogPolicy)
      } else if (dialog.kind === 'transfer') {
        const destination = targetPath.trim()
        if (!destination) {
          throw new Error('informe o caminho de destino')
        }
        const action = dialog.mode === 'copy' ? copyEntry : moveEntry
        await action(root, dialog.entryPath, targetRoot, destination, dialogPolicy)
      } else {
        await deleteEntry(root, dialog.entryPath)
      }

      setDialog(null)
      setSelection(null)
      refresh()
    } catch (error) {
      setDialogError(errorMessage(error))
      refresh()
    } finally {
      setDialogBusy(false)
    }
  }

  function enqueueUploads(files: FileList | File[]): void {
    const list = Array.from(files)
    if (list.length === 0) {
      return
    }

    const tasks: PendingUpload[] = list.map((upload, index) => ({
      id: `${Date.now()}-${index}-${Math.random().toString(36).slice(2)}`,
      root,
      path: joinPath(path, upload.name),
      name: upload.name,
      size: upload.size,
      uploaded: 0,
      status: 'queued',
      file: upload,
      policy: uploadPolicy,
    }))

    uploadQueue.current.push(...tasks)
    setUploads((previous) => [...previous, ...tasks])
    void pumpUploads()
  }

  async function pumpUploads(): Promise<void> {
    if (pumping.current) {
      return
    }

    pumping.current = true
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
              item.id === task.id
                ? { ...item, status: 'done', uploaded: task.size }
                : item,
            ),
          )
          refresh()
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
      pumping.current = false
    }
  }

  function clearFinishedUploads(): void {
    setUploads((previous) =>
      previous.filter((task) => task.status === 'queued' || task.status === 'uploading'),
    )
  }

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

  const activeDraft = draft
  const readOnly = currentRoot?.read_only ?? false

  return (
    <main className="mx-auto flex min-h-svh w-full max-w-[90rem] flex-col gap-4 px-4 py-5 sm:px-6">
      <header className="flex flex-wrap items-center gap-3 border-b border-cais-line pb-4">
        <div className="min-w-0 flex-1">
          <p className="font-mono text-xs tracking-[0.24em] text-cais-accent uppercase">Cais</p>
          <h1 className="text-2xl font-semibold tracking-tight">Arquivos</h1>
        </div>
        {roots.length > 0 && (
          <label className="flex items-center gap-2 text-sm font-semibold">
            Raiz
            <select
              value={root}
              onChange={(event) => {
                const nextRoot = event.target.value
                requestNavigation(() => {
                  setLoading(true)
                  setRoot(nextRoot)
                  navigateTo('')
                })
              }}
              className="rounded border border-cais-line bg-cais-panel px-3 py-2 font-normal"
            >
              {roots.map((item) => (
                <option key={item.name} value={item.name}>
                  {item.name}
                  {item.read_only ? ' (somente leitura)' : ''}
                </option>
              ))}
            </select>
          </label>
        )}
        <button
          type="button"
          onClick={() => {
            setShowTrash(false)
            setShowSearch((value) => !value)
            setSelection(null)
          }}
          disabled={!root}
          className="rounded border border-cais-line bg-cais-panel px-3 py-2 text-sm font-medium disabled:opacity-45"
        >
          {showSearch ? 'Arquivos' : 'Buscar'}
        </button>
        <button
          type="button"
          onClick={() => {
            setShowSearch(false)
            setShowTrash((value) => !value)
            setSelection(null)
          }}
          className="rounded border border-cais-line bg-cais-panel px-3 py-2 text-sm font-medium"
        >
          {showTrash ? 'Arquivos' : 'Lixeira'}
        </button>
        <button
          type="button"
          onClick={() => requestNavigation(onLogout)}
          className="rounded border border-cais-line bg-cais-panel px-3 py-2 text-sm font-medium"
        >
          Sair
        </button>
      </header>

      {failure && (
        <p role="alert" className="rounded border border-[#b4453b] bg-[#f8e2df] px-3 py-2 text-sm text-[#6d211b]">
          {failure}
        </p>
      )}

      <UploadQueue tasks={uploads} onClearFinished={clearFinishedUploads} />

      {showTrash ? (
        <TrashPanel
          onClose={() => setShowTrash(false)}
          onChanged={refresh}
        />
      ) : (
      <div className="grid min-h-0 min-w-0 flex-1 gap-4 lg:grid-cols-[minmax(18rem,26rem)_1fr]">
        {showSearch ? (
          <SearchPanel
            root={root}
            path={path}
            onClose={() => setShowSearch(false)}
            onOpen={openSearchResult}
          />
        ) : (
        <section aria-label="Arquivos do diretório" className="flex min-h-0 flex-col rounded-lg border border-cais-line bg-cais-panel">
          <div className="flex flex-wrap items-center gap-2 border-b border-cais-line px-3 py-2">
            <Breadcrumb
              path={path}
              root={root}
              onNavigate={(value) => requestNavigation(() => navigateTo(value))}
            />
            {currentRoot?.read_only && (
              <span className="rounded border border-cais-line px-2 py-0.5 text-xs text-cais-ink/70">
                somente leitura
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2 border-b border-cais-line px-3 py-2">
            <button
              type="button"
              onClick={() => openDialog({ kind: 'mkdir' })}
              disabled={readOnly || !root}
              className="rounded border border-cais-line px-2.5 py-1.5 text-xs font-semibold disabled:opacity-45"
            >
              Nova pasta
            </button>
            <button
              type="button"
              onClick={() => uploadInput.current?.click()}
              disabled={readOnly || !root}
              className="rounded bg-cais-accent px-2.5 py-1.5 text-xs font-semibold text-white disabled:opacity-45"
            >
              Enviar
            </button>
            <input
              ref={uploadInput}
              type="file"
              multiple
              hidden
              onChange={(event) => {
                if (event.target.files) {
                  enqueueUploads(event.target.files)
                }
                event.target.value = ''
              }}
            />
            <label className="ml-auto flex items-center gap-1 text-xs font-semibold text-cais-ink/75">
              Conflito
              <select
                value={uploadPolicy}
                onChange={(event) => setUploadPolicy(event.target.value as OverwritePolicy)}
                disabled={readOnly}
                className="rounded border border-cais-line bg-cais-panel px-2 py-1 font-normal"
              >
                <option value="refuse">recusar</option>
                <option value="rename">renomear</option>
                <option value="overwrite">sobrescrever</option>
              </select>
            </label>
          </div>

          {selection && (
            <div className="flex flex-wrap items-center gap-2 border-b border-cais-line bg-cais-accent-soft/40 px-3 py-2">
              <span className="min-w-0 flex-1 truncate font-mono text-xs" title={safeDisplayName(selection.path)}>
                {safeDisplayName(selection.path)}
              </span>
              {selection.entry.kind === 'file' && (
                <a
                  href={rawUrl(root, selection.path)}
                  download={selection.entry.name}
                  className="rounded border border-cais-line px-2 py-1 text-xs font-semibold"
                >
                  Baixar
                </a>
              )}
              <button
                type="button"
                onClick={() =>
                  openDialog({
                    kind: 'rename',
                    entry: selection.entry,
                    entryPath: selection.path,
                  })
                }
                disabled={readOnly}
                className="rounded border border-cais-line px-2 py-1 text-xs font-semibold disabled:opacity-45"
              >
                Renomear
              </button>
              <button
                type="button"
                onClick={() =>
                  openDialog({
                    kind: 'transfer',
                    mode: 'copy',
                    entry: selection.entry,
                    entryPath: selection.path,
                  })
                }
                disabled={readOnly}
                className="rounded border border-cais-line px-2 py-1 text-xs font-semibold disabled:opacity-45"
              >
                Copiar
              </button>
              <button
                type="button"
                onClick={() =>
                  openDialog({
                    kind: 'transfer',
                    mode: 'move',
                    entry: selection.entry,
                    entryPath: selection.path,
                  })
                }
                disabled={readOnly}
                className="rounded border border-cais-line px-2 py-1 text-xs font-semibold disabled:opacity-45"
              >
                Mover
              </button>
              <button
                type="button"
                onClick={() =>
                  openDialog({
                    kind: 'delete',
                    entry: selection.entry,
                    entryPath: selection.path,
                  })
                }
                disabled={readOnly}
                className="rounded border border-[#b4453b] px-2 py-1 text-xs font-semibold text-[#6d211b] disabled:opacity-45"
              >
                Apagar
              </button>
              <button
                type="button"
                onClick={() => setSelection(null)}
                className="rounded px-2 py-1 text-xs font-medium text-cais-ink/65"
              >
                Fechar
              </button>
            </div>
          )}

          <div className="min-h-0 flex-1 overflow-auto">
            {loading ? (
              <p className="p-4 text-sm text-cais-ink/65">Carregando diretório…</p>
            ) : !page || page.entries.length === 0 ? (
              <p className="p-4 text-sm text-cais-ink/65">Pasta vazia.</p>
            ) : (
              <ul className="divide-y divide-cais-line/70">
                {page.entries.map((entry) => {
                  const entryPath = joinPath(path, entry.name)
                  return (
                    <li key={entry.name} className="flex items-stretch">
                      <button
                        type="button"
                        onClick={() => openEntry(entry)}
                        className="flex min-w-0 flex-1 items-center gap-3 px-3 py-2 text-left hover:bg-cais-accent-soft/60"
                      >
                        <EntryIcon kind={entry.kind} />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-medium">
                            {entry.display_name ?? entry.name}
                            {entry.unsafe_name && (
                              <span
                                title="nome contém caracteres invisíveis ou bytes inválidos"
                                aria-label="nome suspeito"
                                className="ml-2 rounded border border-[#b4453b] px-1 text-[0.65rem] font-semibold text-[#8a2f28]"
                              >
                                nome suspeito
                              </span>
                            )}
                          </span>
                          <span className="block text-xs text-cais-ink/60">
                            {entry.kind === 'directory' ? 'pasta' : formatSize(entry.size)}
                            {entry.hidden ? ' · oculto' : ''}
                          </span>
                        </span>
                      </button>
                      <button
                        type="button"
                        aria-label={`Ações para ${entry.display_name ?? entry.name}`}
                        onClick={() => setSelection({ entry, path: entryPath })}
                        disabled={readOnly}
                        className="border-l border-cais-line/70 px-2 text-base text-cais-ink/60 disabled:opacity-30"
                      >
                        ⋯
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>

          {page?.next_cursor && (
            <div className="border-t border-cais-line p-2">
              <button
                type="button"
                onClick={() => void loadMore()}
                disabled={loadingMore}
                className="w-full rounded border border-cais-line px-3 py-2 text-sm font-medium disabled:opacity-50"
              >
                {loadingMore ? 'Carregando…' : 'Carregar mais'}
              </button>
            </div>
          )}
        </section>
        )}

        <section className="min-h-0 rounded-lg border border-cais-line bg-cais-panel p-4 sm:p-5">
          {media ? (
            <MediaPreview root={root} item={media} />
          ) : opening ? (
            <p className="p-4 text-sm text-cais-ink/65">Carregando arquivo…</p>
          ) : file ? (
            file.binary ? (
              <BinaryNotice root={root} file={file} />
            ) : isLargeText(file) ? (
              <TextViewer key={`${root}:${file.path}`} root={root} file={file} />
            ) : (
              <Editor
                key={`${root}:${file.path}:${editorKey}`}
                root={root}
                file={file}
                initialDraft={activeDraft}
                onSaved={onSaved}
                onReload={reloadCurrent}
                onDirtyChange={onDirtyChange}
              />
            )
          ) : (
            <div className="grid h-full min-h-64 place-items-center text-center">
              <div>
                <p className="font-mono text-xs tracking-[0.2em] text-cais-accent uppercase">
                  Preview
                </p>
                <p className="mt-2 max-w-sm text-sm leading-relaxed text-cais-ink/70">
                  Escolha um arquivo para ler, ver imagem, PDF, áudio ou vídeo, e editar texto quando a
                  raiz permitir.
                </p>
              </div>
            </div>
          )}
        </section>
      </div>
      )}

      {dialog && (
        <ActionDialog
          title={dialogTitle(dialog)}
          description={
            dialog.kind === 'mkdir'
              ? `A pasta será criada em ${path || root}.`
              : dialog.kind === 'delete'
                ? 'O item vai para a lixeira e pode ser restaurado até a data de expiração.'
                : undefined
          }
          confirmLabel={dialogConfirm(dialog)}
          busy={dialogBusy}
          error={dialogError}
          danger={dialog.kind === 'delete'}
          onConfirm={() => void confirmDialog()}
          onClose={closeDialog}
        >
          {(dialog.kind === 'mkdir' || dialog.kind === 'rename') && (
            <label className="flex flex-col gap-1 text-sm font-semibold">
              {dialog.kind === 'mkdir' ? 'Nome da pasta' : 'Novo nome'}
              <input
                autoFocus
                value={dialogName}
                onChange={(event) => setDialogName(event.target.value)}
                className="rounded border border-cais-line bg-cais-paper px-3 py-2 font-normal"
              />
            </label>
          )}

          {dialog.kind === 'transfer' && (
            <>
              <label className="flex flex-col gap-1 text-sm font-semibold">
                Raiz de destino
                <select
                  value={targetRoot}
                  onChange={(event) => setTargetRoot(event.target.value)}
                  className="rounded border border-cais-line bg-cais-panel px-3 py-2 font-normal"
                >
                  {roots.map((item) => (
                    <option key={item.name} value={item.name}>
                      {item.name}
                      {item.read_only ? ' (somente leitura)' : ''}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1 text-sm font-semibold">
                Caminho de destino
                <input
                  autoFocus
                  value={targetPath}
                  onChange={(event) => setTargetPath(event.target.value)}
                  className="rounded border border-cais-line bg-cais-paper px-3 py-2 font-mono text-sm font-normal"
                />
              </label>
            </>
          )}

          {dialog.kind === 'delete' ? (
            <p className="rounded border border-[#d7b56b] bg-[#fbf2db] px-3 py-2 text-sm text-[#5b4615]">
              Nada é apagado de verdade agora; o item fica recuperável na lixeira.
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
          className="fixed inset-0 z-50 grid place-items-center bg-cais-ink/35 p-4"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              setPendingAction(null)
            }
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="dirty-title"
            className="w-full max-w-md rounded-lg border border-cais-line bg-cais-panel p-5"
          >
            <h2 id="dirty-title" className="text-lg font-semibold">
              Alterações não salvas
            </h2>
            <p className="mt-2 text-sm leading-relaxed text-cais-ink/75">
              Você tem um rascunho aberto. Pode continuar editando, sair guardando o rascunho para
              retomar depois ou descartar a alteração.
            </p>
            <div className="mt-4 flex flex-col gap-2 sm:flex-row">
              <button
                type="button"
                autoFocus
                onClick={() => setPendingAction(null)}
                className="flex-1 rounded bg-cais-accent px-3 py-2 text-sm font-semibold text-white"
              >
                Continuar editando
              </button>
              <button
                type="button"
                onClick={() => {
                  const action = pendingAction
                  setPendingAction(null)
                  action()
                }}
                className="flex-1 rounded border border-cais-line px-3 py-2 text-sm font-medium"
              >
                Manter rascunho e sair
              </button>
              <button
                type="button"
                onClick={() => {
                  if (file) {
                    drafts.current.delete(`${root}:${file.path}`)
                  }
                  dirtyRef.current = false
                  setDirty(false)
                  const action = pendingAction
                  setPendingAction(null)
                  action()
                }}
                className="flex-1 rounded border border-[#b4453b] px-3 py-2 text-sm font-medium text-[#6d211b]"
              >
                Descartar e sair
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  )
}

function Breadcrumb({
  path,
  root,
  onNavigate,
}: {
  path: string
  root: string
  onNavigate: (value: string) => void
}) {
  const parts = path.split('/').filter(Boolean)
  const trail = parts.map((part, index) => ({
    name: part,
    path: parts.slice(0, index + 1).join('/'),
  }))

  return (
    <nav aria-label="Caminho" className="flex min-w-0 flex-wrap items-center gap-1 text-sm">
      <button type="button" onClick={() => onNavigate('')} className="rounded px-1 font-semibold text-cais-accent">
        {root || 'raiz'}
      </button>
      {trail.map((item) => (
        <span key={item.path} className="flex items-center gap-1">
          <span aria-hidden="true" className="text-cais-ink/45">
            /
          </span>
          <button type="button" onClick={() => onNavigate(item.path)} className="rounded px-1 hover:underline">
            {safeDisplayName(item.name)}
          </button>
        </span>
      ))}
    </nav>
  )
}

function EntryIcon({ kind }: { kind: Entry['kind'] }) {
  if (kind === 'directory') {
    return (
      <svg aria-hidden="true" viewBox="0 0 20 20" className="h-4 w-4 shrink-0 text-cais-accent" fill="currentColor">
        <path d="M2 5.5A1.5 1.5 0 0 1 3.5 4h4l1.5 2H16.5A1.5 1.5 0 0 1 18 7.5v7A1.5 1.5 0 0 1 16.5 16h-13A1.5 1.5 0 0 1 2 14.5z" />
      </svg>
    )
  }

  return (
    <svg aria-hidden="true" viewBox="0 0 20 20" className="h-4 w-4 shrink-0 text-cais-ink/55" fill="currentColor">
      <path d="M5 2.5h6l4 4v11a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-14a1 1 0 0 1 1-1m6 1.2V6h2.3z" />
    </svg>
  )
}

function BinaryNotice({ root, file }: { root: string; file: TextContent }) {
  return (
    <section aria-label={`Arquivo binário ${safeDisplayName(file.path)}`} className="space-y-3">
      <h2 className="font-mono text-sm font-semibold">{safeDisplayName(file.path)}</h2>
      <p className="rounded border border-[#d7b56b] bg-[#fbf2db] px-3 py-2 text-sm text-[#5b4615]">
        Arquivo binário ou codificação não reconhecida. O conteúdo não é exibido como texto para não
        mostrar lixo na tela.
      </p>
      <p className="text-sm text-cais-ink/70">
        {formatSize(file.size)} · {file.mime} · {file.encoding}
      </p>
      <a
        href={rawUrl(root, file.path)}
        className="inline-block rounded border border-cais-line bg-cais-panel px-3 py-2 text-sm font-semibold"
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
        <p className="mt-0.5 text-xs text-cais-ink/65">
          {kind === 'other' ? 'arquivo' : kind} · {formatSize(item.size)}
        </p>
      </div>

      {kind === 'image' && (
        <img src={source} alt={`Conteúdo de ${safeDisplayName(item.name)}`} className="max-h-[34rem] max-w-full rounded border border-cais-line" />
      )}
      {kind === 'pdf' && (
        <p className="rounded border border-cais-line px-3 py-2 text-sm text-cais-ink/70">
          PDF é servido como download para não executar JavaScript no visualizador dentro da origem
          do app.
        </p>
      )}
      {kind === 'audio' && <audio controls src={source} className="w-full" />}
      {kind === 'video' && <video controls src={source} className="max-h-[34rem] w-full rounded border border-cais-line" />}
      {kind === 'other' && (
        <p className="rounded border border-cais-line px-3 py-2 text-sm text-cais-ink/70">
          Este tipo não tem preview embutido.
        </p>
      )}

      <a
        href={source}
        className="inline-block rounded border border-cais-line bg-cais-panel px-3 py-2 text-sm font-semibold"
      >
        Abrir arquivo bruto
      </a>
    </section>
  )
}

export default App
