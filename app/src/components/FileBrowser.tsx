import { Ionicons } from '@expo/vector-icons'
import { Image } from 'expo-image'
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef } from 'react'
import type { HostInstance } from 'react-native'
import {
  ActivityIndicator,
  FlatList,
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
import {
  ApiFailure,
  cancelSearch,
  copyEntry,
  createDirectory,
  deleteEntry,
  entriesUrl,
  formatSize,
  friendlyError,
  getJson,
  isMediaFile,
  mediaKind,
  moveEntry,
  renameEntry,
  searchFiles,
  serverFetch,
  thumbnailUrl,
  uploadFile,
  type DirectoryPage,
  type Entry,
  type OverwritePolicy,
  type RootInfo,
  type SavedFile,
  type SearchItem,
  type SearchPage,
  type UploadSource,
} from '../api'
import { downloadServerFile } from '../download'
import {
  displayEntryName,
  formatDate,
  iconForEntry,
  isTextLike,
  joinPath,
  kindLabel,
  parentPath,
  safeDisplayName,
} from '../fileMeta'
import { emitOpenTarget, subscribeFilesCommands, subscribeOpenTarget, type OpenTarget } from '../commands'
import { useAppTheme } from '../ThemeProvider'
import type { BrowsePrefs, FileSortPreference } from '../storage'
import { control, radii, spacing, fonts, type AppColors } from '../theme'
import type { PaneController } from '../usePane'
import { attachTreeDragSource } from '../webDrag'
import { PreviewModal, type PreviewTarget } from './PreviewModal'
import {
  Card,
  CheckboxRow,
  EmptyState,
  Field,
  GhostButton,
  IconButton,
  ModalPanel,
  Notice,
  Pill,
  PrimaryButton,
  ProgressBar,
  SearchField,
  Select,
  Spinner,
} from './ui'
import { apiUrl, authHeaders, rawUrl } from '../api'
import { emptyUploadSource, pickUploadSources } from '../uploadSource'

type SortField = FileSortPreference
type ViewMode = BrowsePrefs['view']

type DialogState =
  | { kind: 'mkdir' }
  | { kind: 'new-text' }
  | { kind: 'rename'; entry: Entry; entryPath: string }
  | { kind: 'delete'; entry: Entry; entryPath: string }
  | { kind: 'transfer'; mode: 'copy' | 'move'; entry: Entry; entryPath: string }
  | { kind: 'path' }

type UploadTask = {
  id: string
  root: string
  path: string
  name: string
  size: number
  uploaded: number
  status: 'queued' | 'uploading' | 'done' | 'error'
  error?: string
  source: UploadSource
  policy: OverwritePolicy
}

const policyLabels: Record<OverwritePolicy, string> = {
  refuse: 'Recusar',
  rename: 'Renomear',
  overwrite: 'Sobrescrever',
}

function conflictText(dialog: DialogState): string {
  if (dialog.kind === 'mkdir' || dialog.kind === 'new-text' || dialog.kind === 'path') {
    return 'Se já existir um item com esse nome:'
  }
  return 'Se o destino já tiver um item com esse nome:'
}

function makeSearchId(): string {
  const random =
    (globalThis.crypto as { randomUUID?: () => string } | undefined)?.randomUUID?.() ??
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
  return `busca-${random}`.slice(0, 64)
}

export function FileBrowser({
  roots,
  rootsReady,
  pane,
  treeVersion,
  onTreeInvalidate,
  focusSearchRequest = 0,
  openTarget = null,
  onOpenTargetHandled,
  browsePrefs,
  onBrowsePrefsChange,
  desktopTree,
  onRefreshRoots,
  onOpenTrash,
  onOpenProfile,
  onToast,
}: {
  roots: RootInfo[]
  rootsReady: boolean
  pane: PaneController
  treeVersion: number
  onTreeInvalidate: () => void
  focusSearchRequest?: number
  openTarget?: OpenTarget | null
  onOpenTargetHandled?: () => void
  browsePrefs: BrowsePrefs
  onBrowsePrefsChange: (patch: Partial<BrowsePrefs>) => void
  desktopTree?: boolean
  onRefreshRoots: () => void | Promise<void>
  onOpenTrash: () => void
  onOpenProfile: () => void
  onToast: (message: string) => void
}) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const { width, height } = useWindowDimensions()
  const wide = width >= 1200
  const { sort, asc, view, treeFilter } = browsePrefs
  const [treeModal, setTreeModal] = useState(false)
  const [sortSheetOpen, setSortSheetOpen] = useState(false)
  const [dialog, setDialog] = useState<DialogState | null>(null)
  const [contextMenu, setContextMenu] = useState<{ entry: Entry; x: number; y: number } | null>(null)
  const [hoveredName, setHoveredName] = useState<string | null>(null)
  const [dialogName, setDialogName] = useState('')
  const [dialogPolicy, setDialogPolicy] = useState<OverwritePolicy>('refuse')
  const [dialogTargetRoot, setDialogTargetRoot] = useState('')
  const [dialogTargetPath, setDialogTargetPath] = useState('')
  const [dialogBusy, setDialogBusy] = useState(false)
  const [dialogError, setDialogError] = useState<string | null>(null)
  const [newMenuOpen, setNewMenuOpen] = useState(false)
  const [uploadPolicy, setUploadPolicy] = useState<OverwritePolicy>('refuse')
  const [uploads, setUploads] = useState<UploadTask[]>([])
  const [uploadsOpen, setUploadsOpen] = useState(true)
  const [preview, setPreview] = useState<PreviewTarget | null>(null)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchPage, setSearchPage] = useState<SearchPage | null>(null)
  const [searchLoading, setSearchLoading] = useState(false)
  const [searchError, setSearchError] = useState<string | null>(null)
  const [searchStopped, setSearchStopped] = useState(false)
  const [searchId] = useState(makeSearchId)
  const searchController = useRef<AbortController | null>(null)
  const searchGeneration = useRef(0)
  const searchInputRef = useRef<ComponentRef<typeof TextInput>>(null)
  const uploadQueue = useRef<UploadTask[]>([])
  const uploading = useRef(false)
  const lastClick = useRef<{ key: string; at: number } | null>(null)

  const rootInfo = roots.find((item) => item.name === pane.root)
  const readOnly = rootInfo?.read_only ?? false
  const selected = pane.selectedEntry
  const selectedPath = selected ? joinPath(pane.path, selected.name) : ''

  const refreshAll = useCallback(() => {
    pane.refresh()
    onTreeInvalidate()
  }, [onTreeInvalidate, pane])

  // A ordenação vem paginada do servidor; o cliente só exibe as páginas já carregadas.
  const filtered = pane.entries

  const runSearch = useCallback(
    async (reset: boolean, cursor?: string | null) => {
      const text = searchQuery.trim()
      if (!text || !pane.root) {
        searchController.current?.abort()
        setSearchPage(null)
        setSearchLoading(false)
        setSearchError(null)
        return
      }
      searchController.current?.abort()
      const active = new AbortController()
      searchController.current = active
      const currentGeneration = ++searchGeneration.current
      setSearchLoading(true)
      setSearchError(null)
      setSearchStopped(false)
      if (reset) setSearchPage(null)
      try {
        const result = await searchFiles(
          pane.root,
          {
            query: text,
            mode: 'name',
            path: pane.path,
            cursor,
            searchId,
            generation: currentGeneration,
            limit: 50,
          },
          active.signal,
        )
        if (currentGeneration !== searchGeneration.current) return
        setSearchPage((previous) =>
          reset || !cursor
            ? result
            : previous
              ? { ...result, items: [...previous.items, ...result.items] }
              : result,
        )
      } catch (caught) {
        if (active.signal.aborted || currentGeneration !== searchGeneration.current) return
        setSearchError(friendlyError(caught, 'falha inesperada na busca'))
      } finally {
        if (currentGeneration === searchGeneration.current) setSearchLoading(false)
      }
    },
    [pane.path, pane.root, searchId, searchQuery],
  )

  useEffect(() => {
    if (!searchQuery.trim()) {
      searchController.current?.abort()
      searchGeneration.current += 1
      setSearchPage(null)
      setSearchLoading(false)
      setSearchError(null)
      setSearchStopped(false)
      return
    }
    const timer = setTimeout(() => void runSearch(true), 300)
    return () => clearTimeout(timer)
  }, [runSearch, searchQuery])

  useEffect(() => {
    return () => {
      searchController.current?.abort()
      if (searchGeneration.current > 0) void cancelSearch(searchId).catch(() => undefined)
    }
  }, [searchId])

  function clearSearch() {
    setSearchQuery('')
    setSearchPage(null)
    setSearchError(null)
    setSearchStopped(false)
    searchController.current?.abort()
    searchGeneration.current += 1
  }

  function openSearchItem(item: SearchItem) {
    if (item.kind === 'directory') {
      pane.navigate(item.path)
    } else {
      const parent = parentPath(item.path)
      if (pane.path !== parent) pane.navigate(parent)
      setPreview({
        root: pane.root,
        path: item.path,
        readOnly,
        entry: {
          name: item.name,
          display_name: item.display_name,
          unsafe_name: item.unsafe_name,
          kind: item.kind,
          size: item.size,
          modified_ms: item.modified_ms,
          hidden: false,
        },
      })
    }
    clearSearch()
  }

  const openDialog = useCallback(
    (next: DialogState) => {
      setDialog(next)
      setDialogError(null)
      setDialogBusy(false)
      setDialogPolicy('refuse')
      if (next.kind === 'rename') setDialogName(next.entry.name)
      else if (next.kind === 'path') setDialogName(pane.path)
      else setDialogName('')
      if (next.kind === 'transfer') {
        setDialogTargetRoot(pane.root)
        setDialogTargetPath(pane.path)
      }
    },
    [pane.path, pane.root],
  )

  function openEntry(entry: Entry) {
    const entryPath = joinPath(pane.path, entry.name)
    if (entry.kind === 'directory') {
      pane.navigate(entryPath)
      return
    }
    setPreview({ root: pane.root, path: entryPath, entry, readOnly })
  }

  function activateEntry(entry: Entry) {
    if (!wide) {
      openEntry(entry)
      return
    }
    const key = `${pane.root}:${pane.path}:${entry.name}`
    const now = Date.now()
    if (lastClick.current?.key === key && now - lastClick.current.at < 450) {
      lastClick.current = null
      openEntry(entry)
      return
    }
    lastClick.current = { key, at: now }
    pane.selectEntry(entry)
  }

  // Atalhos de teclado no navegador.
  useEffect(() => {
    if (Platform.OS !== 'web' || typeof window === 'undefined') return
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && contextMenu) {
        event.preventDefault()
        setContextMenu(null)
        return
      }
      const target = event.target as HTMLElement | null
      if (target?.closest('input, textarea, select, [contenteditable="true"]')) return
      if (preview || dialog || treeModal) return
      const currentIndex = selected ? filtered.findIndex((entry) => entry.name === selected.name) : -1
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        if (filtered.length === 0) return
        event.preventDefault()
        const next =
          event.key === 'ArrowDown'
            ? Math.min(filtered.length - 1, currentIndex < 0 ? 0 : currentIndex + 1)
            : Math.max(0, currentIndex <= 0 ? 0 : currentIndex - 1)
        pane.selectEntry(filtered[next] ?? null)
      } else if (event.key === 'Enter' && selected) {
        event.preventDefault()
        openEntry(selected)
      } else if (event.key === 'F2' && selected && !readOnly) {
        event.preventDefault()
        openDialog({ kind: 'rename', entry: selected, entryPath: selectedPath })
      } else if (event.key === 'Delete' && selected && !readOnly) {
        event.preventDefault()
        openDialog({ kind: 'delete', entry: selected, entryPath: selectedPath })
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  })

  const applyOpenTarget = useCallback(
    ({ root, item }: OpenTarget) => {
      if (root !== pane.root) {
        pane.setRoot(root)
        setTimeout(() => pane.navigate(parentPath(item.path)), 30)
      } else {
        pane.navigate(item.kind === 'directory' ? item.path : parentPath(item.path))
      }
      if (item.kind !== 'directory') {
        setPreview({
          root,
          path: item.path,
          readOnly,
          entry: {
            name: item.name,
            display_name: item.display_name,
            unsafe_name: item.unsafe_name,
            kind: item.kind,
            size: item.size,
            modified_ms: item.modified_ms,
            hidden: false,
          },
        })
      }
    },
    [pane, readOnly],
  )

  useEffect(() => subscribeOpenTarget(applyOpenTarget), [applyOpenTarget])

  useEffect(() => {
    if (!openTarget) return
    applyOpenTarget(openTarget)
    onOpenTargetHandled?.()
  }, [applyOpenTarget, onOpenTargetHandled, openTarget])

  // Atalhos externos (teclado e ações da tela).
  useEffect(() => {
    return subscribeFilesCommands((command) => {
      if (command === 'new-folder') {
        if (!readOnly) openDialog({ kind: 'mkdir' })
      } else if (command === 'new-text') {
        if (!readOnly) openDialog({ kind: 'new-text' })
      } else if (command === 'upload') {
        if (!readOnly) void requestUpload()
      } else if (command === 'camera') {
        if (!readOnly) void requestUpload(true)
      } else if (command === 'search') {
        clearSearch()
        setSearchQuery('')
        setTimeout(() => searchInputRef.current?.focus(), 60)
      } else if (command === 'path') {
        openDialog({ kind: 'path' })
      } else if (command === 'refresh') {
        refreshAll()
      } else if (command === 'rename' && selected) {
        if (!readOnly) openDialog({ kind: 'rename', entry: selected, entryPath: selectedPath })
      } else if (command === 'delete' && selected) {
        if (!readOnly) openDialog({ kind: 'delete', entry: selected, entryPath: selectedPath })
      } else if (command === 'copy' && selected) {
        if (!readOnly) openDialog({ kind: 'transfer', mode: 'copy', entry: selected, entryPath: selectedPath })
      } else if (command === 'move' && selected) {
        if (!readOnly) openDialog({ kind: 'transfer', mode: 'move', entry: selected, entryPath: selectedPath })
      }
    })
  }, [openDialog, readOnly, refreshAll, selected, selectedPath])

  useEffect(() => {
    if (!focusSearchRequest) return
    clearSearch()
    setSearchQuery('')
    setTimeout(() => searchInputRef.current?.focus(), 60)
  }, [focusSearchRequest])

  async function requestUpload(camera = false) {
    if (!pane.root || readOnly) return
    try {
      const sources = await pickUploadSources({ camera })
      enqueueUploads(sources, camera ? 'camera' : 'files')
    } catch (error) {
      onToast(friendlyError(error, 'não foi possível abrir o seletor de arquivos'))
    }
  }

  function enqueueUploads(sources: UploadSource[], _source: 'files' | 'camera') {
    if (sources.length === 0 || !pane.root) return
    const tasks: UploadTask[] = sources.map((source, index) => ({
      id: `${Date.now()}-${index}-${Math.random().toString(36).slice(2)}`,
      root: pane.root,
      path: joinPath(pane.path, source.name),
      name: source.name,
      size: source.size,
      uploaded: 0,
      status: 'queued',
      source,
      policy: uploadPolicy,
    }))
    uploadQueue.current.push(...tasks)
    setUploads((previous) => [...previous, ...tasks])
    setUploadsOpen(true)
    void pumpUploads()
  }

  async function pumpUploads() {
    if (uploading.current) return
    uploading.current = true
    try {
      while (true) {
        const task = uploadQueue.current.shift()
        if (!task) break
        setUploads((previous) =>
          previous.map((item) => (item.id === task.id ? { ...item, status: 'uploading' } : item)),
        )
        try {
          await uploadFile(task.root, task.path, task.source, task.policy, (uploaded) => {
            setUploads((previous) =>
              previous.map((item) =>
                item.id === task.id ? { ...item, uploaded, status: 'uploading' } : item,
              ),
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
                ? { ...item, status: 'error', error: friendlyError(error, 'falha no envio') }
                : item,
            ),
          )
        }
      }
    } finally {
      uploading.current = false
    }
  }

  function clearFinishedUploads() {
    setUploads((previous) =>
      previous.filter((task) => task.status === 'queued' || task.status === 'uploading'),
    )
  }

  async function confirmDialog() {
    if (!dialog || dialogBusy || !pane.root) return
    setDialogBusy(true)
    setDialogError(null)
    try {
      if (dialog.kind === 'path') {
        const target = dialogName.trim().replace(/^\/+|\/+$/g, '')
        setDialog(null)
        pane.navigate(target)
        return
      }
      if (dialog.kind === 'mkdir') {
        const name = dialogName.trim()
        if (!name) throw new Error('informe o nome da pasta')
        await createDirectory(pane.root, joinPath(pane.path, name), dialogPolicy)
        onToast('Pasta criada.')
      } else if (dialog.kind === 'new-text') {
        const name = dialogName.trim()
        if (!name) throw new Error('informe o nome do arquivo')
        const target = joinPath(pane.path, name)
        await uploadFile(pane.root, target, emptyUploadSource(name), dialogPolicy, () => undefined)
        setDialog(null)
        refreshAll()
        setPreview({
          root: pane.root,
          path: target,
          entry: { name, kind: 'file', size: 0, modified_ms: Date.now(), hidden: false },
        })
        onToast('Texto criado.')
        return
      } else if (dialog.kind === 'rename') {
        const name = dialogName.trim()
        if (!name) throw new Error('informe o novo nome')
        const renamed = await renameEntry(pane.root, dialog.entryPath, name, dialogPolicy)
        pane.rekeySelection(dialog.entry.name, renamed.name)
        onToast('Item renomeado.')
      } else if (dialog.kind === 'delete') {
        await deleteEntry(pane.root, dialog.entryPath)
        if (preview && preview.path === dialog.entryPath) setPreview(null)
        onToast('Item movido para a lixeira.')
      } else if (dialog.kind === 'transfer') {
        const folder = dialogTargetPath.trim().replace(/^\/+|\/+$/g, '')
        if (!dialogTargetRoot) throw new Error('escolha a raiz de destino')
        const target = joinPath(folder, dialog.entry.name)
        if (dialog.mode === 'copy') {
          await copyEntry(pane.root, dialog.entryPath, dialogTargetRoot, target, dialogPolicy)
          onToast('Item copiado.')
        } else {
          await moveEntry(pane.root, dialog.entryPath, dialogTargetRoot, target, dialogPolicy)
          if (preview && preview.path === dialog.entryPath) setPreview(null)
          onToast('Item movido.')
        }
      }
      setDialog(null)
      refreshAll()
    } catch (error) {
      setDialogError(friendlyError(error, 'falha na operação'))
      if (error instanceof ApiFailure && error.status === 409) refreshAll()
    } finally {
      setDialogBusy(false)
    }
  }

  function onSaved(entryPath: string, saved: SavedFile) {
    pane.patchEntry(entryPath, { size: saved.size, modified_ms: saved.modified_ms ?? undefined })
    onToast('Arquivo salvo')
  }

  function selectSort(field: SortField) {
    if (field === sort) onBrowsePrefsChange({ asc: !asc })
    else {
      onBrowsePrefsChange({ sort: field, asc: true })
    }
  }

  const folderName = pane.path ? pane.path.split('/').filter(Boolean).pop() ?? pane.root : pane.root

  function openActions(entry: Entry, x: number, y: number) {
    pane.selectEntry(entry)
    setContextMenu({ entry, x, y })
  }

  function webContextProps(entry: Entry) {
    if (Platform.OS !== 'web') return {}
    return {
      onContextMenu: (event: {
        preventDefault?: () => void
        stopPropagation?: () => void
        clientX?: number
        clientY?: number
        nativeEvent?: { clientX?: number; clientY?: number }
      }) => {
        event.preventDefault?.()
        event.stopPropagation?.()
        openActions(
          entry,
          event.clientX ?? event.nativeEvent?.clientX ?? 0,
          event.clientY ?? event.nativeEvent?.clientY ?? 0,
        )
      },
    }
  }

  function renderContextMenu() {
    if (!contextMenu) return null
    const entry = contextMenu.entry
    const entryPath = joinPath(pane.path, entry.name)
    const menuWidth = 216
    const menuHeight = entry.kind === 'directory' ? 190 : 270
    const left = Math.max(8, Math.min(contextMenu.x, width - menuWidth - 8))
    const top = Math.max(8, Math.min(contextMenu.y, height - menuHeight - 8))
    const close = () => setContextMenu(null)
    return (
      <Modal visible transparent animationType="fade" onRequestClose={close}>
        <View style={{ flex: 1 }}>
          <Pressable accessibilityLabel="Fechar menu" style={StyleSheet.absoluteFill} onPress={close} />
          <View
            style={[
              styles.contextMenu,
              {
                left,
                top,
                width: menuWidth,
                backgroundColor: colors.panel,
                borderColor: colors.line,
              },
            ]}
          >
            <Text style={[styles.contextMenuTitle, { color: colors.muted }]} numberOfLines={1}>
              {displayEntryName(entry)}
            </Text>
            {entry.kind === 'directory' ? (
              <ActionRow icon="folder-open-outline" label="Abrir" onPress={() => { close(); openEntry(entry) }} />
            ) : (
              <>
                <ActionRow icon="eye-outline" label="Visualizar" onPress={() => { close(); openEntry(entry) }} />
                {isTextLike(entry.name) ? (
                  <ActionRow icon="create-outline" label="Editar texto" onPress={() => { close(); openEntry(entry) }} />
                ) : null}
                <ActionRow
                  icon="download-outline"
                  label="Baixar"
                  onPress={() => {
                    close()
                    void downloadServerFile(
                      apiUrl(rawUrl(pane.root, entryPath)),
                      authHeaders(),
                      entry.name,
                    ).catch((error) => onToast(friendlyError(error, 'falha ao baixar')))
                  }}
                />
              </>
            )}
            {!readOnly ? (
              <>
                <ActionRow
                  icon="create-outline"
                  label="Renomear"
                  onPress={() => { close(); openDialog({ kind: 'rename', entry, entryPath }) }}
                />
                <ActionRow
                  icon="arrow-forward-circle-outline"
                  label="Mover para…"
                  onPress={() => { close(); openDialog({ kind: 'transfer', mode: 'move', entry, entryPath }) }}
                />
                <ActionRow
                  icon="copy-outline"
                  label="Copiar para…"
                  onPress={() => { close(); openDialog({ kind: 'transfer', mode: 'copy', entry, entryPath }) }}
                />
                <ActionRow
                  icon="trash-outline"
                  label="Apagar"
                  danger
                  onPress={() => { close(); openDialog({ kind: 'delete', entry, entryPath }) }}
                />
              </>
            ) : null}
          </View>
        </View>
      </Modal>
    )
  }

  function renderDialog() {
    if (!dialog) return null
    const title =
      dialog.kind === 'mkdir'
        ? 'Nova pasta'
        : dialog.kind === 'new-text'
          ? 'Novo texto'
          : dialog.kind === 'rename'
            ? 'Renomear item'
            : dialog.kind === 'delete'
              ? 'Mover para a lixeira'
              : dialog.kind === 'transfer'
                ? dialog.mode === 'copy'
                  ? 'Copiar item'
                  : 'Mover item'
                : 'Abrir caminho'
    const confirmLabel =
      dialog.kind === 'mkdir'
        ? 'Criar pasta'
        : dialog.kind === 'new-text'
          ? 'Criar texto'
          : dialog.kind === 'rename'
            ? 'Renomear'
            : dialog.kind === 'delete'
              ? 'Mover para lixeira'
              : dialog.kind === 'transfer'
                ? dialog.mode === 'copy'
                  ? 'Copiar'
                  : 'Mover'
                : 'Abrir'
    const danger =
      dialog.kind === 'delete' || (dialog.kind === 'transfer' && dialogPolicy === 'overwrite')
    return (
      <ModalPanel
        visible
        title={title}
        subtitle={pane.root ? `${pane.root}:${pane.path || '/'}` : undefined}
        onClose={() => {
          if (!dialogBusy) setDialog(null)
        }}
        footer={
          <View style={styles.dialogFooter}>
            <GhostButton title="Cancelar" onPress={() => !dialogBusy && setDialog(null)} />
            <PrimaryButton
              title={confirmLabel}
              tone={danger ? 'danger' : 'accent'}
              loading={dialogBusy}
              onPress={() => void confirmDialog()}
              compact
            />
          </View>
        }
      >
        {dialog.kind === 'path' || dialog.kind === 'mkdir' || dialog.kind === 'new-text' || dialog.kind === 'rename' ? (
          <Field
            label={
              dialog.kind === 'mkdir'
                ? 'Nome da pasta'
                : dialog.kind === 'new-text'
                  ? 'Nome do texto'
                  : dialog.kind === 'rename'
                    ? 'Novo nome'
                    : 'Caminho relativo à raiz'
            }
            value={dialogName}
            onChangeText={setDialogName}
            autoCapitalize="none"
            autoCorrect={false}
            autoFocus
            placeholder={dialog.kind === 'new-text' ? 'nota.md' : undefined}
          />
        ) : null}
        {dialog.kind === 'delete' ? (
          <Notice
            tone="warning"
            icon="warning-outline"
            text="O item vai para a lixeira e pode ser restaurado até a data de expiração. Nada é apagado de verdade agora."
          />
        ) : null}
        {dialog.kind === 'new-text' ? (
          <Notice text="O arquivo nasce vazio e abre no editor logo depois." />
        ) : null}
        {dialog.kind === 'transfer' ? (
          <View style={{ gap: 12 }}>
            <Notice
              text={`${dialog.mode === 'copy' ? 'Copiar' : 'Mover'} ${safeDisplayName(dialog.entry.name)} para ${dialogTargetRoot}:${dialogTargetPath || '/'}.`}
            />
            <Select
              label="Raiz de destino"
              value={dialogTargetRoot}
              options={roots.map((root) => ({
                value: root.name,
                label: root.read_only ? `${root.name} (leitura)` : root.name,
              }))}
              onChange={setDialogTargetRoot}
            />
            <Field
              label="Pasta de destino"
              value={dialogTargetPath}
              onChangeText={setDialogTargetPath}
              autoCapitalize="none"
              autoCorrect={false}
              placeholder="vazio = raiz"
            />
          </View>
        ) : null}
        {dialog.kind !== 'delete' && dialog.kind !== 'path' && dialog.kind !== 'new-text' ? (
          <Select
            label={conflictText(dialog)}
            value={dialogPolicy}
            options={
              dialog.kind === 'mkdir'
                ? [
                    { value: 'refuse', label: 'Recusar' },
                    { value: 'rename', label: 'Renomear' },
                  ]
                : [
                    { value: 'refuse', label: policyLabels.refuse },
                    { value: 'rename', label: policyLabels.rename },
                    { value: 'overwrite', label: policyLabels.overwrite },
                  ]
            }
            onChange={setDialogPolicy}
          />
        ) : null}
        {dialogError ? <Notice text={dialogError} tone="error" /> : null}
      </ModalPanel>
    )
  }

  function renderTree() {
    return (
      <FileTree
        roots={roots}
        currentRoot={pane.root}
        currentPath={pane.path}
        filter={treeFilter}
        onFilter={(value) => onBrowsePrefsChange({ treeFilter: value })}
        version={treeVersion}
        onNavigate={(root, path) => {
          setTreeModal(false)
          if (root !== pane.root) {
            pane.setRoot(root)
            setTimeout(() => pane.navigate(path), 0)
          } else {
            pane.navigate(path)
          }
        }}
        onFilePress={(root, path, entry) => {
          setTreeModal(false)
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
      />
    )
  }

  if (rootsReady && roots.length === 0) {
    return (
      <View style={styles.root}>
        <EmptyState
          icon="folder-outline"
          title="Nenhuma pasta permitida."
          description="Abra os ajustes e adicione as pastas que o Cais pode acessar."
          action={
            <PrimaryButton
              title="Configurar pastas"
              icon="settings-outline"
              onPress={onOpenProfile}
            />
          }
        />
      </View>
    )
  }

  const sortOptions = [
    ['name', 'Nome', 'text-outline'],
    ['modified', 'Modificado', 'time-outline'],
    ['size', 'Tamanho', 'resize-outline'],
  ] as [SortField, string, keyof typeof Ionicons.glyphMap][]
  const activeSortLabel = sortOptions.find(([field]) => field === sort)?.[1] ?? 'Nome'
  const sortButtons = searchQuery.trim() ? null : (
    <View style={styles.sortRow}>
      {sortOptions.map(([field, label, icon]) => (
        <GhostButton
          key={field}
          title={sort === field ? `${label} ${asc ? '↑' : '↓'}` : label}
          icon={icon}
          compact
          tone={sort === field ? 'accent' : 'neutral'}
          onPress={() => selectSort(field)}
        />
      ))}
    </View>
  )

  return (
    <View style={styles.root}>
      <View style={styles.layout}>
        <View style={styles.main}>
          <View style={styles.controlsRow}>
            {!desktopTree ? (
              <GhostButton
                title={safeDisplayName(folderName || pane.root || 'Arquivos')}
                icon="folder-open-outline"
                accessibilityLabel="Escolher pasta"
                compact
                onPress={() => setTreeModal(true)}
              />
            ) : null}
            <SearchField
              value={searchQuery}
              onChangeText={setSearchQuery}
              placeholder={desktopTree ? 'Buscar arquivos por nome…' : 'Buscar arquivos'}
              onClear={clearSearch}
              inputRef={searchInputRef}
              returnKeyType="search"
              onSubmitEditing={() => void runSearch(true)}
              style={styles.searchBar}
            />
            {desktopTree ? (
              <>
                {!readOnly ? (
                  <PrimaryButton
                    title="Novo"
                    icon="add-circle-outline"
                    compact
                    onPress={() => setNewMenuOpen(true)}
                  />
                ) : (
                  <Pill label="Somente leitura" tone="warning" icon="lock-closed-outline" />
                )}
                <View style={styles.heroTools}>
                  <GhostButton
                    title="Lixeira"
                    icon="trash-outline"
                    compact
                    onPress={onOpenTrash}
                  />
                  <IconButton
                    icon="list-outline"
                    label="Ver em lista"
                    active={view === 'list'}
                    onPress={() => onBrowsePrefsChange({ view: 'list' })}
                  />
                  <IconButton
                    icon="grid-outline"
                    label="Ver em grade"
                    active={view === 'grid'}
                    onPress={() => onBrowsePrefsChange({ view: 'grid' })}
                  />
                </View>
                {sortButtons}
              </>
            ) : null}
          </View>

          {!desktopTree ? (
            <View testID="files-toolbar" style={styles.mobileToolsRow}>
              {!readOnly ? (
                <PrimaryButton
                  title="Novo"
                  icon="add-circle-outline"
                  compact
                  onPress={() => setNewMenuOpen(true)}
                />
              ) : (
                <Pill label="Somente leitura" tone="warning" icon="lock-closed-outline" />
              )}
              <IconButton compact icon="trash-outline" label="Abrir lixeira" onPress={onOpenTrash} />
              <IconButton
                compact
                icon={view === 'grid' ? 'list-outline' : 'grid-outline'}
                label={view === 'grid' ? 'Ver em lista' : 'Ver em grade'}
                onPress={() => onBrowsePrefsChange({ view: view === 'grid' ? 'list' : 'grid' })}
              />
              {searchQuery.trim() ? null : (
                <GhostButton
                  title={`${activeSortLabel} ${asc ? '↑' : '↓'}`}
                  icon="swap-vertical-outline"
                  accessibilityLabel={`Ordenar por ${activeSortLabel} (${asc ? 'crescente' : 'decrescente'})`}
                  compact
                  tone="accent"
                  onPress={() => setSortSheetOpen(true)}
                />
              )}
            </View>
          ) : null}

          {searchQuery.trim() ? (
            <View style={{ flex: 1 }}>
              {searchError ? (
                <View style={styles.searchNotice}>
                  <Notice text={searchError} tone="error" />
                </View>
              ) : null}
              {searchStopped && searchLoading ? (
                <View style={styles.searchNotice}>
                  <Notice text="Parando a busca e devolvendo o que já foi encontrado…" />
                </View>
              ) : null}
              {searchLoading && !searchPage ? (
                <Spinner label="Buscando arquivos…" />
              ) : (
                <FlatList
                  data={searchPage?.items ?? []}
                  keyExtractor={(item) => `${item.kind}:${item.path}`}
                  contentContainerStyle={styles.listContent}
                  keyboardShouldPersistTaps="handled"
                  ListHeaderComponent={
                    searchPage ? (
                      <Text style={[styles.rowMeta, { color: colors.muted, paddingTop: 10 }]}>
                        {searchPage.items.length} resultado(s) para “{searchQuery.trim()}”
                        {searchPage.truncated ? ' · resultado parcial' : ''}
                      </Text>
                    ) : undefined
                  }
                  ListEmptyComponent={
                    !searchLoading ? (
                      <Notice text="Nenhum arquivo encontrado com esse termo." />
                    ) : undefined
                  }
                  renderItem={({ item }) => (
                    <Pressable
                      onPress={() => openSearchItem(item)}
                      onHoverIn={() => setHoveredName(item.name)}
                      onHoverOut={() =>
                        setHoveredName((current) => (current === item.name ? null : current))
                      }
                      style={({ pressed }) => [
                        styles.row,
                        Platform.OS === 'web' ? styles.webPointer : null,
                        { borderColor: colors.line },
                        hoveredName === item.name && { backgroundColor: colors.surface },
                        pressed && { opacity: 0.75 },
                      ]}
                    >
                      <View style={styles.colName}>
                        <FileThumb
                          entry={{
                            name: item.name,
                            display_name: item.display_name,
                            unsafe_name: item.unsafe_name,
                            kind: item.kind,
                            size: item.size,
                            modified_ms: item.modified_ms,
                            hidden: false,
                          }}
                          root={pane.root}
                          path={item.path}
                        />
                        <View style={{ flex: 1, minWidth: 0 }}>
                          <Text style={[styles.rowName, { color: colors.ink }]} numberOfLines={1}>
                            {safeDisplayName(item.display_name || item.name)}
                          </Text>
                          <Text style={[styles.rowMeta, { color: colors.muted }]} numberOfLines={1}>
                            {pane.root}:{safeDisplayName(item.path)} ·{' '}
                            {item.kind === 'directory' ? 'Pasta' : formatSize(item.size)}
                          </Text>
                        </View>
                      </View>
                    </Pressable>
                  )}
                  ListFooterComponent={
                    searchPage?.next_cursor ? (
                      <View style={styles.loadMore}>
                        <PrimaryButton
                          title={searchLoading ? 'Carregando…' : 'Carregar mais'}
                          loading={searchLoading}
                          onPress={() => void runSearch(false, searchPage.next_cursor)}
                        />
                      </View>
                    ) : (
                      <View style={{ height: 24 }} />
                    )
                  }
                />
              )}
            </View>
          ) : (
          <FlatList
            data={filtered}
            key={`files-${view}-${wide}`}
            numColumns={view === 'grid' ? (wide ? 3 : 2) : 1}
            columnWrapperStyle={view === 'grid' ? styles.gridRow : undefined}
            keyExtractor={(item) => item.name}
            contentContainerStyle={styles.listContent}
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode="on-drag"
            initialNumToRender={8}
            maxToRenderPerBatch={8}
            windowSize={7}
            updateCellsBatchingPeriod={50}
            removeClippedSubviews={Platform.OS !== 'web'}
            onEndReached={() => {
              if (pane.page?.next_cursor && !pane.loadingMore && !pane.loading) {
                void pane.loadMore()
              }
            }}
            onEndReachedThreshold={0.45}
            ListHeaderComponent={
              <View style={styles.headerBlock}>
                {pane.failure && pane.page ? (
                  <Notice text={pane.failure.message} tone="error" />
                ) : null}
                {pane.selectionNotice ? <Notice text={pane.selectionNotice} tone="warning" /> : null}

                {uploads.length > 0 ? (
                  <Card style={styles.uploadsCard}>
                    <View style={styles.uploadsHead}>
                      <Text style={[styles.uploadsTitle, { color: colors.ink }]}>
                        Envios ({uploads.filter((task) => task.status === 'uploading' || task.status === 'queued').length} ativos)
                      </Text>
                      <View style={styles.uploadsActions}>
                        <GhostButton
                          title={uploadsOpen ? 'Ocultar' : 'Mostrar'}
                          compact
                          onPress={() => setUploadsOpen((value) => !value)}
                        />
                        <GhostButton title="Limpar" compact onPress={clearFinishedUploads} />
                      </View>
                    </View>
                    {uploadsOpen ? (
                      <>
                        <Select
                          label="Conflito no envio"
                          value={uploadPolicy}
                          options={[
                            { value: 'refuse', label: 'Recusar' },
                            { value: 'rename', label: 'Renomear' },
                            { value: 'overwrite', label: 'Sobrescrever' },
                          ]}
                          onChange={setUploadPolicy}
                          style={{ maxWidth: 280 }}
                        />
                        <View style={{ gap: 10 }}>
                          {uploads.map((task) => (
                            <View key={task.id} style={{ gap: 5 }}>
                              <View style={styles.uploadRow}>
                                <Text style={[styles.uploadName, { color: colors.ink }]} numberOfLines={1}>
                                  {task.name}
                                </Text>
                                <Text style={[styles.uploadMeta, { color: colors.muted }]}>
                                  {task.status === 'done'
                                    ? 'Enviado'
                                    : task.status === 'error'
                                      ? 'Falhou'
                                      : `${formatSize(task.uploaded)} / ${formatSize(task.size)}`}
                                </Text>
                              </View>
                              <ProgressBar value={task.size > 0 ? task.uploaded / task.size : task.status === 'done' ? 1 : 0} />
                              {task.error ? (
                                <Text style={{ color: colors.danger, fontSize: 12 }}>{task.error}</Text>
                              ) : null}
                            </View>
                          ))}
                        </View>
                      </>
                    ) : null}
                  </Card>
                ) : null}

                {view === 'list' && !pane.loading && !(pane.failure && !pane.page) && filtered.length > 0 ? (
                  wide ? (
                    <View style={[styles.tableHead, { borderColor: colors.line }]}>
                      <View style={styles.colName} />
                      <View style={[styles.colModified, styles.tableHeadCenter]}>
                        <Ionicons name="time-outline" size={13} color={colors.muted} />
                        <Text style={[styles.tableHeadCell, { color: colors.muted }]}>Modificado</Text>
                      </View>
                      <View style={[styles.colSize, styles.tableHeadCenter]}>
                        <Ionicons name="resize-outline" size={13} color={colors.muted} />
                        <Text style={[styles.tableHeadCell, { color: colors.muted }]}>Tamanho</Text>
                      </View>
                    </View>
                  ) : null
                ) : null}
              </View>
            }
            ListEmptyComponent={
              pane.loading ? (
                <Spinner label="Carregando arquivos…" />
              ) : pane.failure && !pane.page ? (
                <View style={styles.errorBox}>
                  <Ionicons name="alert-circle-outline" size={30} color={colors.danger} />
                  <Text style={[styles.errorTitle, { color: colors.ink }]}>Não foi possível ler a pasta.</Text>
                  <Text style={[styles.errorText, { color: colors.muted }]}>{pane.failure.message}</Text>
                  <View style={styles.errorActions}>
                    <GhostButton title="Tentar de novo" icon="arrow-undo-outline" tone="accent" onPress={pane.refresh} />
                    <GhostButton title="Voltar à raiz" onPress={() => pane.navigate('')} />
                  </View>
                </View>
              ) : (
                <EmptyState
                  icon="folder-open-outline"
                  title="Pasta vazia."
                  description="Use o botão Novo para enviar uma foto, vídeo ou arquivo, criar uma pasta ou um texto."
                />
              )
            }
            renderItem={({ item }) => {
              const active = selected?.name === item.name
              if (view === 'grid') {
                const photo = item.kind !== 'directory' && mediaKind('', item.name) === 'image'
                return (
                  <Pressable
                    {...webContextProps(item)}
                    onPress={() => activateEntry(item)}
                    onLongPress={() => openActions(item, width / 2 - 108, height / 2 - 140)}
                    onHoverIn={() => setHoveredName(item.name)}
                    onHoverOut={() =>
                      setHoveredName((current) => (current === item.name ? null : current))
                    }
                    style={[
                      styles.gridCard,
                      Platform.OS === 'web' ? styles.webPointer : null,
                      {
                        backgroundColor:
                          hoveredName === item.name && !active ? colors.surface : colors.panel,
                        borderColor: active ? colors.accent : colors.line,
                      },
                    ]}
                  >
                    <FileThumb
                      entry={item}
                      root={pane.root}
                      path={joinPath(pane.path, item.name)}
                      grid
                    />
                    <View style={[styles.caption, photo && styles.photoCaption]}>
                      <Text style={[styles.rowName, { color: photo ? 'white' : colors.ink }]} numberOfLines={2}>
                        {displayEntryName(item)}
                      </Text>
                      <Text style={[styles.rowMeta, { color: photo ? 'white' : colors.muted }]} numberOfLines={1}>
                        {item.kind === 'directory' ? 'Pasta' : formatSize(item.size)}
                      </Text>
                    </View>
                  </Pressable>
                )
              }
              return (
                <Pressable
                  {...webContextProps(item)}
                  onPress={() => activateEntry(item)}
                  onLongPress={() => openActions(item, width / 2 - 108, height / 2 - 140)}
                  onHoverIn={() => setHoveredName(item.name)}
                  onHoverOut={() =>
                    setHoveredName((current) => (current === item.name ? null : current))
                  }
                  style={({ pressed }) => [
                    styles.row,
                    Platform.OS === 'web' ? styles.webPointer : null,
                    { borderColor: colors.line },
                    hoveredName === item.name && !active && { backgroundColor: colors.surface },
                    active && { backgroundColor: colors.selected },
                    pressed && { opacity: 0.75 },
                  ]}
                >
                  {wide ? null : <FileThumb entry={item} root={pane.root} path={joinPath(pane.path, item.name)} />}
                  <View style={styles.colName}>
                    {wide ? <FileThumb entry={item} root={pane.root} path={joinPath(pane.path, item.name)} /> : null}
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text style={[styles.rowName, { color: colors.ink }]} numberOfLines={1}>
                        {displayEntryName(item)}
                      </Text>
                      <Text style={[styles.rowMeta, { color: colors.muted }]} numberOfLines={1}>
                        {item.kind === 'directory' ? 'Pasta' : `${kindLabel(item.name)} · ${formatSize(item.size)}`}
                        {!wide && item.modified_ms ? ` · ${formatDate(item.modified_ms)}` : ''}
                        {item.unsafe_name ? ' · nome suspeito' : ''}
                        {item.hidden ? ' · oculto' : ''}
                      </Text>
                    </View>
                  </View>
                  {wide ? (
                    <Text style={[styles.colModified, styles.rowMeta, { color: colors.muted }]} numberOfLines={1}>
                      {formatDate(item.modified_ms)}
                    </Text>
                  ) : null}
                  {wide ? (
                    <Text style={[styles.colSize, styles.rowMeta, { color: colors.muted }]} numberOfLines={1}>
                      {item.kind === 'directory' ? '—' : formatSize(item.size)}
                    </Text>
                  ) : null}
                </Pressable>
              )
            }}
            ListFooterComponent={
              pane.page?.next_cursor ? (
                <View style={styles.loadMore}>
                  <PrimaryButton
                    title={pane.loadingMore ? 'Carregando…' : 'Carregar mais'}
                    loading={pane.loadingMore}
                    onPress={() => void pane.loadMore()}
                  />
                </View>
              ) : (
                <View style={{ height: 24 }} />
              )
            }
          />

          )}
        </View>
      </View>

      {!desktopTree ? (
        <ModalPanel
          visible={treeModal}
          title="Meus arquivos"
          subtitle={`${roots.length} raízes`}
          onClose={() => setTreeModal(false)}
          scroll={false}
        >
          <View
            testID="files-tree-modal-body"
            style={{ height: Math.max(260, Math.min(height * 0.58, 520)) }}
          >
            {renderTree()}
          </View>
        </ModalPanel>
      ) : null}
      <ModalPanel
        visible={sortSheetOpen}
        title="Ordenar arquivos"
        subtitle={`Ordem ${asc ? 'crescente' : 'decrescente'}`}
        onClose={() => setSortSheetOpen(false)}
        compact
        footer={
          <>
            <GhostButton
              title={asc ? 'Inverter para ↓' : 'Inverter para ↑'}
              icon="swap-vertical-outline"
              tone="accent"
              onPress={() => onBrowsePrefsChange({ asc: !asc })}
            />
            <PrimaryButton title="Concluir" onPress={() => setSortSheetOpen(false)} compact />
          </>
        }
      >
        <View style={{ gap: 6 }}>
          {sortOptions.map(([field, label, icon]) => {
            const active = sort === field
            return (
              <Pressable
                key={field}
                accessibilityRole="radio"
                accessibilityLabel={label}
                accessibilityState={{ selected: active }}
                onPress={() => {
                  if (field !== sort) {
                    onBrowsePrefsChange({ sort: field, asc: true })
                  }
                  setSortSheetOpen(false)
                }}
                style={({ pressed }) => [
                  styles.sortOption,
                  {
                    borderColor: active ? colors.accent : colors.line,
                    backgroundColor: active ? colors.accentSoft : colors.panel2,
                    opacity: pressed ? 0.72 : 1,
                  },
                ]}
              >
                <Ionicons name={icon} size={18} color={active ? colors.accent : colors.muted} />
                <Text style={[styles.sortOptionText, { color: colors.ink }]}>{label}</Text>
                {active ? (
                  <Text style={[styles.sortOptionDir, { color: colors.accent }]}>
                    {asc ? '↑ crescente' : '↓ decrescente'}
                  </Text>
                ) : null}
              </Pressable>
            )
          })}
        </View>
      </ModalPanel>
      {renderContextMenu()}

      <NewMenuModal
        visible={newMenuOpen}
        readOnly={readOnly}
        onClose={() => setNewMenuOpen(false)}
        onNewFolder={() => {
          setNewMenuOpen(false)
          openDialog({ kind: 'mkdir' })
        }}
        onNewText={() => {
          setNewMenuOpen(false)
          openDialog({ kind: 'new-text' })
        }}
        onUpload={() => {
          setNewMenuOpen(false)
          void requestUpload()
        }}
        onCamera={() => {
          setNewMenuOpen(false)
          void requestUpload(true)
        }}
      />

      {renderDialog()}
      <PreviewModal
        target={preview}
        onClose={() => setPreview(null)}
        onSaved={onSaved}
      />
    </View>
  )
}

export function FileThumb({
  entry,
  root,
  path,
  grid = false,
  boxSize = 34,
}: {
  entry: Entry
  root: string
  path: string
  grid?: boolean
  boxSize?: number
}) {
  const { colors } = useAppTheme()
  const [failed, setFailed] = useState(false)
  useEffect(() => setFailed(false), [root, path, entry.modified_ms])
  const [uri, setUri] = useState('')
  const isImage = entry.kind !== 'directory' && mediaKind('', entry.name) === 'image' && !failed
  const thumbnailPath = isImage
    ? thumbnailUrl(root, path, grid ? 320 : Math.max(96, boxSize * 2), entry.modified_ms)
    : ''

  useEffect(() => {
    setUri('')
    if (!isImage || Platform.OS !== 'web') return
    const controller = new AbortController()
    let active = true
    let objectUrl = ''
    serverFetch(apiUrl(thumbnailPath), { headers: authHeaders(), signal: controller.signal })
      .then((response) => (response.ok ? response.blob() : Promise.reject(new Error('falha'))))
      .then((blob) => {
        if (!active) return
        objectUrl = URL.createObjectURL(blob)
        setUri(objectUrl)
      })
      .catch(() => {
        // Imagem sem miniatura (ex.: formato exótico): cai no ícone.
      })
    return () => {
      active = false
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [isImage, thumbnailPath])

  const source =
    Platform.OS === 'web'
      ? uri
      : isImage
        ? { uri: apiUrl(thumbnailPath), headers: authHeaders() }
        : null

  return (
    <View
      style={[
        thumbStyles.box,
        grid
          ? StyleSheet.absoluteFill
          : { width: boxSize, height: boxSize, borderRadius: radii.md },
      ]}
    >
      <Ionicons
        name={iconForEntry(entry)}
        size={grid ? 42 : Math.max(18, Math.round(boxSize * 0.46))}
        style={grid && { marginBottom: 46 }}
        color={colors.accent}
      />
      {isImage && source ? (
        <Image
          source={source}
          style={StyleSheet.absoluteFill}
          contentFit="cover"
          cachePolicy="memory-disk"
          recyclingKey={`${root}:${path}:${entry.modified_ms ?? 0}`}
          transition={120}
          onError={() => setFailed(true)}
        />
      ) : null}
    </View>
  )
}

function ActionRow({
  icon,
  label,
  onPress,
  danger,
}: {
  icon: keyof typeof Ionicons.glyphMap
  label: string
  onPress: () => void
  danger?: boolean
}) {
  const { colors } = useAppTheme()
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => [
        { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 12, paddingHorizontal: 4, borderRadius: radii.sm, opacity: pressed ? 0.65 : 1 },
      ]}
    >
      <Ionicons name={icon} size={20} color={danger ? colors.danger : colors.accent} />
      <Text style={{ color: danger ? colors.dangerInk : colors.ink, fontSize: 14.5, fontFamily: fonts.semiBold }}>
        {label}
      </Text>
    </Pressable>
  )
}

function NewMenuModal({
  visible,
  readOnly,
  onClose,
  onNewFolder,
  onNewText,
  onUpload,
  onCamera,
}: {
  visible: boolean
  readOnly: boolean
  onClose: () => void
  onNewFolder: () => void
  onNewText: () => void
  onUpload: () => void
  onCamera: () => void
}) {
  return (
    <ModalPanel visible={visible} title="Novo" onClose={onClose}>
      {!readOnly ? (
        <View style={{ gap: 4 }}>
          <ActionRow icon="folder-outline" label="Nova pasta" onPress={onNewFolder} />
          <ActionRow icon="document-text-outline" label="Novo texto" onPress={onNewText} />
          <ActionRow icon="cloud-upload-outline" label="Enviar foto, vídeo ou arquivo" onPress={onUpload} />
          <ActionRow icon="camera-outline" label="Tirar foto ou vídeo" onPress={onCamera} />
        </View>
      ) : (
        <Notice text="Esta raiz é somente leitura." tone="warning" />
      )}
    </ModalPanel>
  )
}

export function FileTree({
  roots,
  currentRoot,
  currentPath,
  filter,
  onFilter,
  onNavigate,
  onFilePress,
  allowFileDrag = false,
  version,
}: {
  roots: RootInfo[]
  currentRoot: string
  currentPath: string
  filter: string
  onFilter: (value: string) => void
  onNavigate: (root: string, path: string) => void
  onFilePress: (root: string, path: string, entry: Entry) => void
  allowFileDrag?: boolean
  version: number
}) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [children, setChildren] = useState<Map<string, Entry[]>>(new Map())
  const [loading, setLoading] = useState<Set<string>>(new Set())
  const [seenVersion, setSeenVersion] = useState(version)
  const expandedRoots = useRef('')

  if (seenVersion !== version) {
    setSeenVersion(version)
    setChildren(new Map())
  }

  const load = useCallback(
    async (root: string, path: string) => {
      const key = `${root}:${path}`
      if (loading.has(key) || children.has(key)) return
      setLoading((previous) => new Set(previous).add(key))
      try {
        const page = await getJson<DirectoryPage>(entriesUrl(root, path))
        const entries = page.entries
          .filter((entry) => entry.kind === 'directory' || entry.kind === 'file')
          .sort((left, right) => {
            if (left.kind !== right.kind) return left.kind === 'directory' ? -1 : 1
            return displayEntryName(left).localeCompare(displayEntryName(right), 'pt-BR')
          })
        setChildren((previous) => new Map(previous).set(key, entries))
      } catch {
        setChildren((previous) => new Map(previous).set(key, []))
      } finally {
        setLoading((previous) => {
          const next = new Set(previous)
          next.delete(key)
          return next
        })
      }
    },
    [children, loading],
  )

  useEffect(() => {
    const signature = roots.map((root) => root.name).join('\0')
    if (!signature || expandedRoots.current === signature) return
    expandedRoots.current = signature
    setExpanded((previous) => {
      const next = new Set(previous)
      for (const root of roots) next.add(`${root.name}:`)
      return next
    })
    for (const root of roots) void load(root.name, '')
  }, [load, roots])

  useEffect(() => {
    if (!currentRoot) return
    const parts = currentPath.split('/').filter(Boolean)
    for (let index = 0; index <= parts.length; index += 1) {
      void load(currentRoot, parts.slice(0, index).join('/'))
    }
  }, [currentPath, currentRoot, load])

  function toggle(root: string, path: string) {
    const key = `${root}:${path}`
    setExpanded((previous) => {
      const next = new Set(previous)
      if (next.has(key)) next.delete(key)
      else {
        next.add(key)
        void load(root, path)
      }
      return next
    })
  }

  function matchesTree(root: string, path: string, name: string): boolean {
    const needle = filter.trim().toLowerCase()
    if (!needle || name.toLowerCase().includes(needle)) return true
    const list = children.get(`${root}:${path}`) ?? []
    return list.some((child) =>
      matchesTree(root, joinPath(path, child.name), child.name),
    )
  }

  function renderNode(root: string, path: string, name: string, depth: number): React.ReactNode {
    const key = `${root}:${path}`
    const open = expanded.has(key)
    const current = currentRoot === root && currentPath === path
    const list = children.get(key)
    return (
      <View key={key}>
        <Pressable
          onPress={() => onNavigate(root, path)}
          style={[
            styles.treeRow,
            { paddingLeft: 8 + depth * 16 },
            current && { backgroundColor: colors.selected },
          ]}
        >
          <Pressable
            accessibilityLabel={open ? `Recolher ${name}` : `Expandir ${name}`}
            onPress={(event) => {
              event.stopPropagation()
              toggle(root, path)
            }}
            style={styles.treeChevron}
          >
            <Ionicons
              name={open ? 'chevron-down' : 'chevron-forward'}
              size={14}
              color={colors.muted}
            />
          </Pressable>
          <Ionicons
            name={open ? 'folder-open-outline' : 'folder-outline'}
            size={17}
            color={colors.accent}
          />
          <Text
            style={[styles.treeName, { color: current ? colors.ink : colors.muted }]}
            numberOfLines={1}
          >
            {safeDisplayName(name)}
          </Text>
        </Pressable>
        {open
          ? (list ?? [])
              .filter((child) => matchesTree(root, joinPath(path, child.name), child.name))
              .map((child) => {
                const childPath = joinPath(path, child.name)
                if (child.kind === 'file') {
                  return (
                    <TreeFileRow
                      key={key + '/' + child.name}
                      root={root}
                      path={childPath}
                      entry={child}
                      depth={depth + 1}
                      colors={colors}
                      styles={styles}
                      draggable={allowFileDrag}
                      onPress={() => onFilePress(root, childPath, child)}
                    />
                  )
                }
                return renderNode(root, childPath, child.name, depth + 1)
              })
          : null}
      </View>
    )
  }

  return (
    <View style={styles.treePanel}>
      <SearchField
        value={filter}
        onChangeText={onFilter}
        placeholder="Filtrar arquivos"
        style={styles.treeSearch}
      />
      <ScrollView contentContainerStyle={{ paddingBottom: 16 }}>
        {roots
          .filter((root) => matchesTree(root.name, '', root.name))
          .map((root) => renderNode(root.name, '', root.name, 0))}
      </ScrollView>
    </View>
  )
}

function TreeFileRow({
  root,
  path,
  entry,
  depth,
  colors,
  styles,
  draggable,
  onPress,
}: {
  root: string
  path: string
  entry: Entry
  depth: number
  colors: AppColors
  styles: ReturnType<typeof makeStyles>
  draggable: boolean
  onPress: () => void
}) {
  const rowRef = useRef<HostInstance>(null)
  useEffect(() => {
    if (!draggable || Platform.OS !== 'web') return
    return attachTreeDragSource(rowRef.current, {
      root,
      path,
      name: entry.name,
      size: entry.size,
    })
  }, [draggable, root, path, entry.name, entry.size])
  const name = safeDisplayName(entry.name)
  return (
    <Pressable
      ref={rowRef}
      testID={`tree-file-${root}-${path}`}
      accessibilityRole="button"
      accessibilityLabel={`Arquivo ${name} na barra lateral`}
      onPress={onPress}
      style={[styles.treeRow, { paddingLeft: 8 + depth * 16 }]}
    >
      <View style={styles.treeChevron} />
      <Ionicons name="document-text-outline" size={16} color={colors.muted} />
      <Text style={[styles.treeName, { color: colors.muted }]} numberOfLines={1}>
        {name}
      </Text>
    </Pressable>
  )
}

const thumbStyles = StyleSheet.create({
  box: { alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
})

function makeStyles(colors: AppColors) {
  return StyleSheet.create({
    root: { flex: 1 },
    layout: { flex: 1, flexDirection: 'row' },
    main: { flex: 1, minWidth: 0 },
    listContent: { paddingHorizontal: spacing.md, paddingBottom: 24 },
    headerBlock: { gap: 12, paddingTop: spacing.md },
    heroTools: { flexDirection: 'row', alignItems: 'center', gap: 2 },
    controlsRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: 8,
      paddingHorizontal: spacing.md,
      paddingTop: spacing.md,
      paddingBottom: 6,
    },
    searchBar: { flex: 1, minWidth: 190 },
    searchNotice: { paddingHorizontal: spacing.md, paddingTop: 10 },
    mobileToolsRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: 6,
      paddingHorizontal: spacing.md,
      paddingTop: 2,
      paddingBottom: 4,
    },
    sortOption: {
      height: control.height,
      borderWidth: 1,
      borderRadius: control.radius,
      paddingHorizontal: control.paddingHorizontal,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    sortOptionText: { flex: 1, fontSize: 14, fontFamily: fonts.semiBold },
    sortOptionDir: { fontSize: 11.5, fontFamily: fonts.bold },
    toolbarWrap: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 },
    sortRow: { flexDirection: 'row', alignItems: 'center', gap: 2 },
    tableHeadCenter: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 4 },
    uploadsCard: { gap: 10, padding: 13 },
    uploadsHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
    uploadsTitle: { fontSize: 13.5, fontFamily: fonts.extraBold, flex: 1 },
    uploadsActions: { flexDirection: 'row', gap: 2 },
    uploadRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
    uploadName: { fontSize: 13, fontFamily: fonts.bold, flex: 1 },
    uploadMeta: { fontSize: 11.5 },
    tableHead: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 6, paddingHorizontal: 8, borderBottomWidth: 1, borderTopWidth: 1, marginTop: 4 },
    tableHeadCell: { fontSize: 10.5, fontFamily: fonts.extraBold, textTransform: 'uppercase', letterSpacing: 0.5 },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingVertical: 9,
      paddingHorizontal: 8,
      borderBottomWidth: 1,
      borderRadius: 8,
    },
    colName: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10, minWidth: 0 },
    colModified: { width: 150, fontSize: 11.5, textAlign: 'center' },
    colSize: { width: 86, fontSize: 11.5, textAlign: 'center' },
    webPointer: { cursor: 'pointer' } as object,
    contextMenu: {
      position: 'absolute',
      borderWidth: 1,
      borderRadius: radii.md,
      padding: 6,
      gap: 1,
      shadowColor: '#000000',
      shadowOpacity: 0.35,
      shadowRadius: 16,
      shadowOffset: { width: 0, height: 8 },
      elevation: 12,
    },
    contextMenuTitle: {
      fontSize: 11,
      fontFamily: fonts.extraBold,
      textTransform: 'uppercase',
      letterSpacing: 0.4,
      paddingHorizontal: 6,
      paddingTop: 4,
      paddingBottom: 4,
    },
    rowName: { fontSize: 14, fontFamily: fonts.bold },
    rowMeta: { fontSize: 11.5, marginTop: 2 },
    loadMore: { paddingVertical: 16, alignItems: 'center' },
    gridContent: { paddingHorizontal: spacing.md, paddingBottom: 24 },
    gridRow: { gap: 10, paddingTop: 8 },
    gridCard: {
      flex: 1,
      minWidth: 0,
      minHeight: 154,
      maxHeight: 230,
      aspectRatio: 1.45,
      justifyContent: 'flex-end',
      borderRadius: radii.lg,
      overflow: 'hidden',
      borderWidth: 2,
    },
    caption: { paddingVertical: 10, paddingHorizontal: 12 },
    photoCaption: { backgroundColor: 'rgba(13, 11, 30, 0.66)' },
    errorBox: { alignItems: 'center', paddingVertical: spacing.xl, gap: 8 },
    errorTitle: { fontSize: 16, fontFamily: fonts.extraBold },
    errorText: { fontSize: 13, textAlign: 'center' },
    errorActions: { flexDirection: 'row', gap: 8, marginTop: 6 },
    actionList: { gap: 2 },
    dialogFooter: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, justifyContent: 'flex-end', width: '100%' },
    treePanel: { flex: 1, padding: 10, gap: 8 },
    treeSearch: { minWidth: 0 },
    treeRow: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingVertical: 7, paddingRight: 8, borderRadius: 7 },
    treeChevron: { width: 20, alignItems: 'center', justifyContent: 'center' },
    treeName: { fontSize: 13.5, fontFamily: fonts.semiBold, flex: 1 },
  })
}
