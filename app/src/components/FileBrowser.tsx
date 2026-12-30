import { Ionicons } from '@expo/vector-icons'
import { Image } from 'expo-image'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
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
  View,
  useWindowDimensions,
} from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import {
  ApiFailure,
  copyEntry,
  createDirectory,
  deleteEntry,
  entriesUrl,
  extractZip,
  formatSize,
  friendlyError,
  getJson,
  isMediaFile,
  mediaKind,
  moveEntry,
  renameEntry,
  serverFetch,
  thumbnailUrl,
  uploadFile,
  type DirectoryPage,
  type Entry,
  type OverwritePolicy,
  type RootInfo,
  type SavedFile,
  captureUploadSession,
  type UploadSource,
} from '../api'
import { shareServerFile } from '../download'
import type { DownloadFeedback, DownloadFileAction } from '../types'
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
import {
  getFileClipboardItems,
  setFileClipboardItems,
  subscribeFileClipboard,
  type FileClipboardItem,
} from '../fileClipboard'
import { useAppTheme } from '../ThemeProvider'
import type { BrowsePrefs, FavoriteItem, FileSortPreference } from '../storage'
import { control, radii, spacing, fonts, type AppColors } from '../theme'
import type { PaneController } from '../usePane'
import { attachTreeDragSource } from '../webDrag'
import { FolderPicker } from './FolderPicker'
import { PreviewModal, type PreviewTarget } from './PreviewModal'
import {
  Card,
  CheckboxMark,
  EmptyState,
  Field,
  GhostButton,
  IconButton,
  ModalPanel,
  Notice,
  PrimaryButton,
  ProgressBar,
  DownloadStatus,
  Select,
  Spinner,
} from './ui'
import { apiUrl, authHeaders, rawUrl } from '../api'
import { emptyUploadSource, pickUploadSources } from '../uploadSource'

type SortField = FileSortPreference
type ViewMode = BrowsePrefs['view']

type DialogEntry = { entry: Entry; entryPath: string }

type DialogState =
  | { kind: 'mkdir' }
  | { kind: 'new-text' }
  | { kind: 'rename'; entry: Entry; entryPath: string }
  | { kind: 'delete'; entry: Entry; entryPath: string }
  | { kind: 'delete-many'; entries: DialogEntry[] }
  | { kind: 'move'; entry: Entry; entryPath: string }
  | { kind: 'move-many'; entries: DialogEntry[] }
  | { kind: 'path' }

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function longPressPoint(
  event: { nativeEvent?: Record<string, unknown> } | undefined,
  fallbackX: number,
  fallbackY: number,
): { x: number; y: number } {
  const native = event?.nativeEvent ?? {}
  return {
    x: finiteNumber(native.pageX) ?? finiteNumber(native.clientX) ?? fallbackX,
    y: finiteNumber(native.pageY) ?? finiteNumber(native.clientY) ?? fallbackY,
  }
}

type UploadTask = {
  requireSession: () => void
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

export function FileBrowser({
  roots,
  rootsReady,
  pane,
  treeVersion,
  onTreeInvalidate,
  openTarget = null,
  onOpenTargetHandled,
  browsePrefs,
  onBrowsePrefsChange,
  desktopTree,
  favorites,
  onToggleFavorite,
  onSetFavorite,
  onRefreshRoots,
  onOpenTrash,
  onOpenProfile,
  onToast,
  onDownloadFile,
  getDownloadFeedback,
}: {
  roots: RootInfo[]
  rootsReady: boolean
  pane: PaneController
  treeVersion: number
  onTreeInvalidate: () => void
  openTarget?: OpenTarget | null
  onOpenTargetHandled?: () => void
  browsePrefs: BrowsePrefs
  onBrowsePrefsChange: (patch: Partial<BrowsePrefs>) => void
  desktopTree?: boolean
  favorites: FavoriteItem[]
  onToggleFavorite: (item: FavoriteItem) => void
  onSetFavorite: (items: FavoriteItem[], favorite: boolean) => void
  onRefreshRoots: () => void | Promise<void>
  onOpenTrash: () => void
  onOpenProfile: () => void
  onToast: (message: string, tone?: 'success' | 'error') => void
  onDownloadFile: DownloadFileAction
  getDownloadFeedback: (root: string, path: string) => DownloadFeedback | undefined
}) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const insets = useSafeAreaInsets()
  const { width, height } = useWindowDimensions()
  const wide = width >= 1200
  const { sort, asc, view } = browsePrefs
  const [treeModal, setTreeModal] = useState(false)
  const [sortSheetOpen, setSortSheetOpen] = useState(false)
  const [dialog, setDialog] = useState<DialogState | null>(null)
  const [contextMenu, setContextMenu] = useState<{ entry: Entry; x: number; y: number } | null>(null)
  const [contextMenuSize, setContextMenuSize] = useState<{ width: number; height: number } | null>(null)
  const [selecting, setSelecting] = useState(false)
  const [checkedNames, setCheckedNames] = useState<Set<string>>(new Set())
  const [hoveredName, setHoveredName] = useState<string | null>(null)
  const [dialogName, setDialogName] = useState('')
  const [dialogPolicy, setDialogPolicy] = useState<OverwritePolicy>('refuse')
  const [dialogTargetRoot, setDialogTargetRoot] = useState('')
  const [dialogTargetPath, setDialogTargetPath] = useState('')
  const [dialogBusy, setDialogBusy] = useState(false)
  const [dialogError, setDialogError] = useState<string | null>(null)
  const [clipboard, setClipboard] = useState<FileClipboardItem[]>(getFileClipboardItems())
  const [newMenuOpen, setNewMenuOpen] = useState(false)
  const [uploadPolicy, setUploadPolicy] = useState<OverwritePolicy>('refuse')
  const [uploads, setUploads] = useState<UploadTask[]>([])
  const [uploadsOpen, setUploadsOpen] = useState(true)
  const [preview, setPreview] = useState<PreviewTarget | null>(null)
  const uploadQueue = useRef<UploadTask[]>([])
  const uploading = useRef(new Set<string>())

  useEffect(() => subscribeFileClipboard(() => setClipboard(getFileClipboardItems())), [])
  useEffect(() => {
    setSelecting(false)
    setCheckedNames(new Set())
    setContextMenu(null)
    setContextMenuSize(null)
  }, [pane.root, pane.path])
  useEffect(() => {
    setCheckedNames((previous) => {
      if (previous.size === 0) return previous
      const names = new Set(pane.entries.map((entry) => entry.name))
      const next = new Set<string>()
      for (const name of previous) if (names.has(name)) next.add(name)
      return next.size === previous.size ? previous : next
    })
  }, [pane.entries])

  const selected = pane.selectedEntry
  const selectedPath = selected ? joinPath(pane.path, selected.name) : ''

  const refreshAll = useCallback(() => {
    pane.refresh()
    onTreeInvalidate()
  }, [onTreeInvalidate, pane])

  // A ordenação vem paginada do servidor; o cliente só exibe as páginas já carregadas.
  const filtered = pane.entries
  const checkedEntries = useMemo(
    () => filtered.filter((entry) => checkedNames.has(entry.name)),
    [checkedNames, filtered],
  )
  const allChecked = filtered.length > 0 && checkedEntries.length === filtered.length
  const checkedAreFavorites =
    checkedEntries.length > 0 &&
    pane.root !== '' &&
    checkedEntries.every((entry) =>
      favorites.some(
        (favorite) =>
          favorite.root === pane.root && favorite.path === joinPath(pane.path, entry.name),
      ),
    )

  const openDialog = useCallback(
    (next: DialogState) => {
      setDialog(next)
      setDialogError(null)
      setDialogBusy(false)
      setDialogPolicy('refuse')
      if (next.kind === 'rename') setDialogName(next.entry.name)
      else if (next.kind === 'path') setDialogName(pane.path)
      else setDialogName('')
      if (next.kind === 'move' || next.kind === 'move-many') {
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
    setPreview({ root: pane.root, path: entryPath, entry })
  }

  function toggleChecked(entry: Entry) {
    setCheckedNames((previous) => {
      const next = new Set(previous)
      if (next.has(entry.name)) next.delete(entry.name)
      else next.add(entry.name)
      return next
    })
  }

  function enterSelection(entry?: Entry) {
    setContextMenu(null)
    setContextMenuSize(null)
    setSelecting(true)
    setCheckedNames(entry ? new Set([entry.name]) : new Set())
  }

  function exitSelection() {
    setSelecting(false)
    setCheckedNames(new Set())
    setContextMenu(null)
    setContextMenuSize(null)
  }

  function checkedTargets(): DialogEntry[] {
    return filtered
      .filter((entry) => checkedNames.has(entry.name))
      .map((entry) => ({ entry, entryPath: joinPath(pane.path, entry.name) }))
  }

  function activateEntry(entry: Entry) {
    if (selecting) {
      toggleChecked(entry)
      return
    }
    openEntry(entry)
  }

  // Atalhos de teclado no navegador.
  useEffect(() => {
    if (Platform.OS !== 'web' || typeof window === 'undefined') return
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && contextMenu) {
        event.preventDefault()
        setContextMenu(null)
        setContextMenuSize(null)
        return
      }
      if (event.key === 'Escape' && selecting) {
        event.preventDefault()
        exitSelection()
        return
      }
      const target = event.target as HTMLElement | null
      if (target?.closest('input, textarea, select, [contenteditable="true"]')) return
      if (preview || dialog || treeModal) return
      const modifier = event.metaKey || event.ctrlKey
      if (selecting && modifier && event.key.toLowerCase() === 'a') {
        event.preventDefault()
        setCheckedNames(new Set(filtered.map((entry) => entry.name)))
        return
      }
      if (selecting && modifier && event.key.toLowerCase() === 'c' && checkedEntries.length > 0) {
        event.preventDefault()
        copyChecked()
        return
      }
      if (modifier && event.key.toLowerCase() === 'v' && clipboard.length > 0) {
        event.preventDefault()
        void pasteClipboard()
        return
      }
      const currentIndex = selected ? filtered.findIndex((entry) => entry.name === selected.name) : -1
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        if (filtered.length === 0) return
        event.preventDefault()
        const next =
          event.key === 'ArrowDown'
            ? Math.min(filtered.length - 1, currentIndex < 0 ? 0 : currentIndex + 1)
            : Math.max(0, currentIndex <= 0 ? 0 : currentIndex - 1)
        pane.selectEntry(filtered[next] ?? null)
      } else if (event.key === 'Enter' && selected && !selecting) {
        event.preventDefault()
        openEntry(selected)
      } else if (modifier && event.key.toLowerCase() === 'c' && selected && !selecting) {
        event.preventDefault()
        copyToClipboard(selected, selectedPath)
      } else if (event.key === 'F2' && selected && !selecting) {
        event.preventDefault()
        openDialog({ kind: 'rename', entry: selected, entryPath: selectedPath })
      } else if (event.key === 'Delete' && selecting && checkedEntries.length > 0) {
        event.preventDefault()
        openDialog({ kind: 'delete-many', entries: checkedTargets() })
      } else if (event.key === 'Delete' && selected && !selecting) {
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
    [pane],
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
        openDialog({ kind: 'mkdir' })
      } else if (command === 'new-text') {
        openDialog({ kind: 'new-text' })
      } else if (command === 'upload') {
        void requestUpload()
      } else if (command === 'camera') {
        void requestUpload(true)
      } else if (command === 'path') {
        openDialog({ kind: 'path' })
      } else if (command === 'refresh') {
        refreshAll()
      } else if (command === 'rename' && selected) {
        openDialog({ kind: 'rename', entry: selected, entryPath: selectedPath })
      } else if (command === 'delete' && selected) {
        openDialog({ kind: 'delete', entry: selected, entryPath: selectedPath })
      } else if (command === 'copy' && selected) {
        copyToClipboard(selected, selectedPath)
      } else if (command === 'move' && selected) {
        openDialog({ kind: 'move', entry: selected, entryPath: selectedPath })
      }
    })
  }, [openDialog, refreshAll, selected, selectedPath])

  function copyItems(items: DialogEntry[]) {
    if (!pane.root || items.length === 0) return
    setFileClipboardItems(
      items.map(({ entry, entryPath }) => ({
        root: pane.root,
        path: entryPath,
        name: entry.name,
        kind: entry.kind,
      })),
    )
    onToast(
      items.length === 1
        ? 'Item copiado. Abra a pasta de destino e use Colar.'
        : `${items.length} itens copiados. Abra a pasta de destino e use Colar.`,
    )
  }

  function copyToClipboard(entry: Entry, entryPath: string) {
    copyItems([{ entry, entryPath }])
  }

  function copyChecked() {
    const targets = checkedTargets()
    if (targets.length === 0) return
    copyItems(targets)
    exitSelection()
  }

  function removeClipboardPaths(paths: string[]) {
    if (paths.length === 0) return
    const remove = new Set(paths)
    setFileClipboardItems(
      getFileClipboardItems().filter(
        (item) => !(item.root === pane.root && remove.has(item.path)),
      ),
    )
  }

  function updateClipboardPaths(
    updates: Map<string, { root: string; path: string; name?: string }>,
  ) {
    if (updates.size === 0) return
    setFileClipboardItems(
      getFileClipboardItems().map((item) => {
        if (item.root !== pane.root) return item
        const next = updates.get(item.path)
        return next ? { ...item, ...next, name: next.name ?? item.name } : item
      }),
    )
  }

  async function pasteClipboard(targetRoot = pane.root, targetPath = pane.path) {
    const items = getFileClipboardItems()
    if (items.length === 0 || !targetRoot) return
    if (
      items.length === 1 &&
      items[0] &&
      items[0].root === targetRoot &&
      items[0].path === joinPath(targetPath, items[0].name)
    ) {
      onToast('Escolha outra pasta para colar; o item já está nesta pasta.')
      return
    }
    let copied = 0
    const failures: string[] = []
    for (const item of items) {
      const destination = joinPath(targetPath, item.name)
      if (item.root === targetRoot && item.path === destination) {
        failures.push(`${safeDisplayName(item.name)} já está nesta pasta`)
        continue
      }
      try {
        await copyEntry(item.root, item.path, targetRoot, destination, 'rename')
        copied += 1
      } catch (error) {
        failures.push(`${safeDisplayName(item.name)}: ${friendlyError(error, 'falha ao colar')}`)
      }
    }
    if (copied > 0) refreshAll()
    if (failures.length === 0) {
      onToast(items.length === 1 ? 'Item colado.' : `${copied} itens colados.`)
    } else if (copied === 0) {
      onToast(
        failures.length === 1
          ? failures[0] ?? 'não foi possível colar o item'
          : `${failures.length} itens não puderam ser colados: ${failures[0]}`,
        'error',
      )
    } else {
      onToast(`${copied} itens colados; ${failures.length} falharam: ${failures[0]}`, 'error')
    }
  }

  function applyFavoriteToChecked() {
    const entries = checkedTargets()
    if (entries.length === 0) return
    const items: FavoriteItem[] = entries.map(({ entry, entryPath }) => ({
      root: pane.root,
      path: entryPath,
      name: entry.name,
      kind: entry.kind,
      size: entry.size,
      modified_ms: entry.modified_ms,
    }))
    const remove = checkedAreFavorites
    onSetFavorite(items, !remove)
    onToast(
      remove
        ? items.length === 1
          ? 'Removido dos favoritos.'
          : `${items.length} itens removidos dos favoritos.`
        : items.length === 1
          ? 'Adicionado aos favoritos.'
          : `${items.length} itens adicionados aos favoritos.`,
    )
    exitSelection()
  }

  async function handleExtractZip(entry: Entry, entryPath: string) {
    try {
      const result = await extractZip(pane.root, entryPath, 'rename')
      onToast(`ZIP extraído em ${result.path} (${result.entries} arquivo(s)).`)
      refreshAll()
    } catch (error) {
      onToast(friendlyError(error, 'não foi possível extrair o ZIP'))
    }
  }

  async function requestUpload(camera = false) {
    if (!pane.root) return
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
      requireSession: captureUploadSession(),
      source,
      policy: uploadPolicy,
    }))
    uploadQueue.current.push(...tasks)
    setUploads((previous) => [...previous, ...tasks])
    setUploadsOpen(true)
    void pumpUploads()
  }

  function pumpUploads() {
    const limit = Platform.OS === 'web' || Platform.OS === 'android' ? 2 : 1
    while (uploading.current.size < limit) {
      const index = uploadQueue.current.findIndex((task) =>
        !uploading.current.has(JSON.stringify([task.root, task.path])),
      )
      const task = uploadQueue.current[index]
      if (!task) return
      uploadQueue.current.splice(index, 1)
      const key = JSON.stringify([task.root, task.path])
      uploading.current.add(key)
      void runUpload(task).finally(() => {
        uploading.current.delete(key)
        pumpUploads()
      })
    }
  }

  async function runUpload(task: UploadTask) {
    setUploads((previous) =>
      previous.map((item) => (item.id === task.id ? { ...item, status: 'uploading' } : item)),
    )
    try {
      task.requireSession()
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
        updateClipboardPaths(
          new Map([
            [
              dialog.entryPath,
              { root: pane.root, path: joinPath(pane.path, renamed.name), name: renamed.name },
            ],
          ]),
        )
        onToast('Item renomeado.')
      } else if (dialog.kind === 'delete') {
        await deleteEntry(pane.root, dialog.entryPath)
        if (preview && preview.path === dialog.entryPath) setPreview(null)
        removeClipboardPaths([dialog.entryPath])
        onToast('Item movido para a lixeira.')
      } else if (dialog.kind === 'delete-many') {
        const targets = dialog.entries
        let moved = 0
        const failedEntries: DialogEntry[] = []
        const failures: string[] = []
        for (const target of targets) {
          try {
            await deleteEntry(pane.root, target.entryPath)
            moved += 1
            removeClipboardPaths([target.entryPath])
            if (preview && preview.path === target.entryPath) setPreview(null)
          } catch (error) {
            failedEntries.push(target)
            failures.push(
              `${displayEntryName(target.entry)}: ${friendlyError(error, 'falha ao apagar')}`,
            )
          }
        }
        if (moved > 0) {
          refreshAll()
          pane.clearSelection()
        }
        if (failedEntries.length > 0) {
          setDialog({ kind: 'delete-many', entries: failedEntries })
          setCheckedNames(new Set(failedEntries.map((target) => target.entry.name)))
          throw new Error(
            `${failedEntries.length} ${
              failedEntries.length === 1 ? 'item não foi movido' : 'itens não foram movidos'
            } para a lixeira: ${failures[0]}`,
          )
        }
        setDialog(null)
        exitSelection()
        onToast(
          targets.length === 1
            ? 'Item movido para a lixeira.'
            : `${targets.length} itens movidos para a lixeira.`,
        )
        return
      } else if (dialog.kind === 'move') {
        const folder = dialogTargetPath.replace(/^\/+|\/+$/g, '')
        if (!dialogTargetRoot) throw new Error('escolha a raiz de destino')
        const target = joinPath(folder, dialog.entry.name)
        await moveEntry(pane.root, dialog.entryPath, dialogTargetRoot, target, dialogPolicy)
        if (preview && preview.path === dialog.entryPath) setPreview(null)
        updateClipboardPaths(
          new Map([[dialog.entryPath, { root: dialogTargetRoot, path: target }]]),
        )
        onToast('Item movido.')
      } else if (dialog.kind === 'move-many') {
        const folder = dialogTargetPath.replace(/^\/+|\/+$/g, '')
        if (!dialogTargetRoot) throw new Error('escolha a raiz de destino')
        const targets = dialog.entries
        let moved = 0
        const failedEntries: DialogEntry[] = []
        const failures: string[] = []
        const clipboardUpdates = new Map<string, { root: string; path: string }>()
        for (const target of targets) {
          const destination = joinPath(folder, target.entry.name)
          try {
            await moveEntry(
              pane.root,
              target.entryPath,
              dialogTargetRoot,
              destination,
              dialogPolicy,
            )
            moved += 1
            clipboardUpdates.set(target.entryPath, {
              root: dialogTargetRoot,
              path: destination,
            })
            if (preview && preview.path === target.entryPath) setPreview(null)
          } catch (error) {
            failedEntries.push(target)
            failures.push(
              `${displayEntryName(target.entry)}: ${friendlyError(error, 'falha ao mover')}`,
            )
          }
        }
        if (moved > 0) {
          updateClipboardPaths(clipboardUpdates)
          refreshAll()
          pane.clearSelection()
        }
        if (failedEntries.length > 0) {
          setDialog({ kind: 'move-many', entries: failedEntries })
          setCheckedNames(new Set(failedEntries.map((target) => target.entry.name)))
          throw new Error(
            `${failedEntries.length} ${
              failedEntries.length === 1 ? 'item não foi movido' : 'itens não foram movidos'
            }: ${failures[0]}`,
          )
        }
        setDialog(null)
        exitSelection()
        onToast(targets.length === 1 ? 'Item movido.' : `${targets.length} itens movidos.`)
        return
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
    setContextMenuSize(null)
    setContextMenu({ entry, x, y })
  }

  function entryLongPress(
    entry: Entry,
    event?: { nativeEvent?: Record<string, unknown> },
  ) {
    if (selecting) return
    const point = longPressPoint(event, width / 2, height / 2)
    openActions(entry, point.x, point.y)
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
        if (selecting) {
          toggleChecked(entry)
          return
        }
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
    const isZip = entry.kind === 'file' && entry.name.toLowerCase().endsWith('.zip')
    const isFavorite = favorites.some(
      (favorite) => favorite.root === pane.root && favorite.path === entryPath,
    )
    const menuWidth = 232
    const rowCount =
      (entry.kind === 'directory' ? 1 : 2 + (isTextLike(entry.name) ? 1 : 0)) +
      (isZip ? 1 : 0) +
      6 +
      (clipboard.length > 0 ? 1 : 0)
    const sideMargin = 8
    const topMargin = 8 + insets.top
    const bottomMargin = 8 + insets.bottom
    const availableHeight = Math.max(120, height - topMargin - bottomMargin)
    const estimatedHeight = Math.min(availableHeight, 35 + rowCount * 37)
    const menuHeight = Math.min(contextMenuSize?.height ?? estimatedHeight, availableHeight)
    const left = Math.max(sideMargin, Math.min(contextMenu.x, width - menuWidth - sideMargin))
    const top = Math.max(
      topMargin,
      Math.min(contextMenu.y, height - bottomMargin - menuHeight),
    )
    const close = () => {
      setContextMenu(null)
      setContextMenuSize(null)
    }
    return (
      <Modal visible transparent animationType="fade" onRequestClose={close}>
        <View style={{ flex: 1 }}>
          <Pressable accessibilityLabel="Fechar menu" style={StyleSheet.absoluteFill} onPress={close} />
          <View
            testID="files-context-menu"
            onLayout={(event) => {
              const nextHeight = Math.round(event.nativeEvent.layout.height)
              setContextMenuSize((previous) =>
                previous && Math.abs(previous.height - nextHeight) <= 1
                  ? previous
                  : { width: menuWidth, height: nextHeight },
              )
            }}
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
                {Platform.OS !== 'ios' ? (
                  <ActionRow
                    icon="download-outline"
                    label={getDownloadFeedback(pane.root, entryPath)?.tone === 'error' ? 'Tentar baixar novamente' : 'Baixar'}
                    onPress={() => {
                      close()
                      void onDownloadFile(pane.root, entryPath, entry.name)
                    }}
                  />
                ) : null}
                <ActionRow
                  icon="share-social-outline"
                  label="Compartilhar"
                  onPress={() => {
                    close()
                    void shareServerFile(
                      apiUrl(rawUrl(pane.root, entryPath)),
                      authHeaders(),
                      entry.name,
                    )
                      .then((result) => {
                        if (!result.canceled) onToast('Arquivo compartilhado.')
                      })
                      .catch((error) =>
                        onToast(friendlyError(error, 'falha ao compartilhar'), 'error'),
                      )
                  }}
                />
                {isZip ? (
                  <ActionRow
                    icon="archive-outline"
                    label="Extrair ZIP"
                    onPress={() => { close(); void handleExtractZip(entry, entryPath) }}
                  />
                ) : null}
              </>
            )}
            <ActionRow
              icon={isFavorite ? 'star' : 'star-outline'}
              label={isFavorite ? 'Remover dos favoritos' : 'Favoritar'}
              onPress={() => {
                close()
                onToggleFavorite({
                  root: pane.root,
                  path: entryPath,
                  name: entry.name,
                  kind: entry.kind,
                  size: entry.size,
                  modified_ms: entry.modified_ms,
                })
              }}
            />
            <ActionRow
              icon="checkmark-circle-outline"
              label="Selecionar"
              onPress={() => { close(); enterSelection(entry) }}
            />
            <ActionRow
              icon="create-outline"
              label="Renomear"
              onPress={() => { close(); openDialog({ kind: 'rename', entry, entryPath }) }}
            />
            <ActionRow
              icon="arrow-forward-circle-outline"
              label="Mover para…"
              onPress={() => { close(); openDialog({ kind: 'move', entry, entryPath }) }}
            />
            <ActionRow
              icon="copy-outline"
              label="Copiar"
              onPress={() => { close(); copyToClipboard(entry, entryPath) }}
            />
            {clipboard.length > 0 ? (
              <ActionRow
                icon="clipboard-outline"
                label={clipboard.length === 1 ? 'Colar' : `Colar ${clipboard.length} itens`}
                onPress={() => { close(); void pasteClipboard() }}
              />
            ) : null}
            <ActionRow
              icon="trash-outline"
              label="Apagar"
              danger
              onPress={() => { close(); openDialog({ kind: 'delete', entry, entryPath }) }}
            />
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
            : dialog.kind === 'delete' || dialog.kind === 'delete-many'
              ? 'Mover para a lixeira'
              : dialog.kind === 'move' || dialog.kind === 'move-many'
                ? 'Mover para…'
                : 'Abrir caminho'
    const confirmLabel =
      dialog.kind === 'mkdir'
        ? 'Criar pasta'
        : dialog.kind === 'new-text'
          ? 'Criar texto'
          : dialog.kind === 'rename'
            ? 'Renomear'
            : dialog.kind === 'delete' || dialog.kind === 'delete-many'
              ? 'Mover para lixeira'
              : dialog.kind === 'move' || dialog.kind === 'move-many'
                ? 'Mover para esta pasta'
                : 'Abrir'
    const danger =
      dialog.kind === 'delete' ||
      dialog.kind === 'delete-many' ||
      ((dialog.kind === 'move' || dialog.kind === 'move-many') && dialogPolicy === 'overwrite')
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
        {dialog.kind === 'delete-many' ? (
          <Notice
            tone="warning"
            icon="warning-outline"
            text={`${dialog.entries.length} ${
              dialog.entries.length === 1 ? 'item vai' : 'itens vão'
            } para a lixeira e podem ser restaurados até a data de expiração. Nada é apagado de verdade agora.`}
          />
        ) : null}
        {dialog.kind === 'new-text' ? (
          <Notice text="O arquivo nasce vazio e abre no editor logo depois." />
        ) : null}
        {dialog.kind === 'move' || dialog.kind === 'move-many' ? (
          <View style={{ gap: 12 }}>
            <Notice
              text={
                dialog.kind === 'move'
                  ? `Mover ${safeDisplayName(dialog.entry.name)} para ${dialogTargetRoot}:${dialogTargetPath || '/'}.`
                  : `Mover ${dialog.entries.length} ${
                      dialog.entries.length === 1 ? 'item' : 'itens'
                    } para ${dialogTargetRoot}:${dialogTargetPath || '/'}.`
              }
            />
            <FolderPicker
              roots={roots}
              root={dialogTargetRoot}
              path={dialogTargetPath}
              onChange={(root, path) => {
                setDialogTargetRoot(root)
                setDialogTargetPath(path)
              }}
              disabled={dialogBusy}
            />
          </View>
        ) : null}
        {dialog.kind !== 'delete' &&
        dialog.kind !== 'delete-many' &&
        dialog.kind !== 'path' &&
        dialog.kind !== 'new-text' ? (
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
      <View testID="files-browser" style={styles.root}>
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
  const tableHeadVisible =
    view === 'list' &&
    wide &&
    !pane.loading &&
    !(pane.failure && !pane.page) &&
    filtered.length > 0
  const selectAllControl =
    selecting && filtered.length > 0 ? (
      <Pressable
        testID="files-select-all"
        hitSlop={desktopTree ? undefined : 7}
        accessibilityRole="checkbox"
        accessibilityLabel={`Selecionar todos (${filtered.length})`}
        accessibilityState={{ checked: allChecked }}
        aria-checked={allChecked}
        onPress={() =>
          setCheckedNames(
            allChecked ? new Set() : new Set(filtered.map((entry) => entry.name)),
          )
        }
        style={({ pressed }) => [
          styles.selectAllButton,
          !desktopTree && styles.selectAllButtonCompact,
          { opacity: pressed ? 0.6 : 1 },
        ]}
      >
        <CheckboxMark checked={allChecked} />
        {desktopTree ? (
          <Text style={[styles.selectAllLabel, { color: colors.ink }]} numberOfLines={1}>
            Selecionar todos
          </Text>
        ) : null}
      </Pressable>
    ) : null
  const sortButtons = (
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
    <View testID="files-browser" style={styles.root}>
      <View style={styles.layout}>
        <View style={styles.main}>
          <View
            testID="files-toolbar"
            style={[
              styles.controlsRow,
              !desktopTree && styles.controlsRowMobile,
            ]}
          >
            {selecting ? (
              <>
                <IconButton compact icon="close" label="Cancelar seleção" onPress={exitSelection} />
                <Text
                  testID="files-selection-count"
                  style={[styles.selectionCount, { color: colors.ink }]}
                  numberOfLines={1}
                >
                  {checkedEntries.length} selecionado{checkedEntries.length === 1 ? '' : 's'}
                </Text>
                {selectAllControl}
                <IconButton
                  compact
                  icon={checkedAreFavorites ? 'star' : 'star-outline'}
                  label={
                    checkedAreFavorites
                      ? 'Remover selecionados dos favoritos'
                      : 'Favoritar selecionados'
                  }
                  active={checkedAreFavorites}
                  disabled={checkedEntries.length === 0 || dialogBusy}
                  onPress={applyFavoriteToChecked}
                />
                <IconButton
                  compact
                  icon="arrow-forward-circle-outline"
                  label="Mover selecionados"
                  disabled={checkedEntries.length === 0 || dialogBusy}
                  onPress={() => {
                    const entries = checkedTargets()
                    if (entries.length > 0) openDialog({ kind: 'move-many', entries })
                  }}
                />
                <IconButton
                  compact
                  icon="copy-outline"
                  label="Copiar selecionados"
                  disabled={checkedEntries.length === 0 || dialogBusy}
                  onPress={copyChecked}
                />
                <IconButton
                  compact
                  icon="trash-outline"
                  tone="danger"
                  label="Apagar selecionados"
                  disabled={checkedEntries.length === 0 || dialogBusy}
                  onPress={() => {
                    const entries = checkedTargets()
                    if (entries.length > 0) openDialog({ kind: 'delete-many', entries })
                  }}
                />
              </>
            ) : (
              <>
                {!desktopTree ? (
                  <GhostButton
                    title={safeDisplayName(folderName || pane.root || 'Arquivos')}
                    icon="folder-open-outline"
                    accessibilityLabel="Escolher pasta"
                    compact
                    onPress={() => setTreeModal(true)}
                    style={styles.folderButton}
                  />
                ) : null}
                <PrimaryButton
                  title="Novo"
                  icon="add-circle-outline"
                  compact
                  onPress={() => setNewMenuOpen(true)}
                />
                {desktopTree ? (
                  <>
                    <View style={styles.heroTools}>
                      {clipboard.length > 0 ? (
                        <GhostButton
                          title={clipboard.length > 1 ? `Colar (${clipboard.length})` : 'Colar'}
                          icon="clipboard-outline"
                          compact
                          onPress={() => void pasteClipboard()}
                        />
                      ) : null}
                      <IconButton
                        icon="checkmark-circle-outline"
                        label="Selecionar itens"
                        onPress={() => enterSelection()}
                      />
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
                ) : (
                  <>
                    <IconButton
                      compact
                      icon="checkmark-circle-outline"
                      label="Selecionar itens"
                      onPress={() => enterSelection()}
                    />
                    <IconButton compact icon="trash-outline" label="Abrir lixeira" onPress={onOpenTrash} />
                    <IconButton
                      compact
                      icon={view === 'grid' ? 'list-outline' : 'grid-outline'}
                      label={view === 'grid' ? 'Ver em lista' : 'Ver em grade'}
                      onPress={() => onBrowsePrefsChange({ view: view === 'grid' ? 'list' : 'grid' })}
                    />
                    <IconButton
                      compact
                      icon="swap-vertical-outline"
                      label={`Ordenar por ${activeSortLabel} (${asc ? 'crescente' : 'decrescente'})`}
                      onPress={() => setSortSheetOpen(true)}
                    />
                  </>
                )}
              </>
            )}
          </View>

          <FlatList
            testID="files-list"
            style={styles.list}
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

                {tableHeadVisible ? (
                  <View
                    testID="files-table-head"
                    style={[styles.tableHead, { borderColor: colors.line }]}
                  >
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
              const isChecked = selecting && checkedNames.has(item.name)
              const feedback = getDownloadFeedback(pane.root, joinPath(pane.path, item.name))
              const active = selecting ? isChecked : selected?.name === item.name
              if (view === 'grid') {
                const photo = item.kind !== 'directory' && mediaKind('', item.name) === 'image'
                return (
                  <Pressable
                    {...webContextProps(item)}
                    testID={`files-item-${item.name}`}
                    accessibilityRole={selecting ? 'checkbox' : 'button'}
                    accessibilityState={selecting ? { checked: isChecked } : { selected: active }}
                    aria-checked={selecting ? isChecked : undefined}
                    onPress={() => activateEntry(item)}
                    onLongPress={selecting ? undefined : (event) => entryLongPress(item, event)}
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
                    {selecting ? (
                      <View style={styles.gridCheck}>
                        <CheckboxMark checked={isChecked} backgroundColor={colors.panel} />
                      </View>
                    ) : null}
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
                      <DownloadStatus feedback={feedback} />
                    </View>
                  </Pressable>
                )
              }
              return (
                <Pressable
                  {...webContextProps(item)}
                  testID={`files-item-${item.name}`}
                  accessibilityRole={selecting ? 'checkbox' : 'button'}
                  accessibilityState={selecting ? { checked: isChecked } : { selected: active }}
                  aria-checked={selecting ? isChecked : undefined}
                  onPress={() => activateEntry(item)}
                  onLongPress={selecting ? undefined : (event) => entryLongPress(item, event)}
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
                  {selecting ? <CheckboxMark checked={isChecked} /> : null}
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
                      <DownloadStatus feedback={feedback} />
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
              ) : undefined
            }
          />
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
        clipboardName={
          clipboard.length === 0
            ? null
            : clipboard.length === 1
              ? clipboard[0]?.name ?? null
              : `${clipboard.length} itens`
        }
        onClose={() => setNewMenuOpen(false)}
        onPaste={() => {
          setNewMenuOpen(false)
          void pasteClipboard()
        }}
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
        onDownloadFile={onDownloadFile}
        downloadFeedback={preview ? getDownloadFeedback(preview.root, preview.path) : undefined}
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
        {
          height: control.height,
          flexDirection: 'row',
          alignItems: 'center',
          gap: 10,
          paddingHorizontal: 8,
          borderRadius: control.radius,
          opacity: pressed ? 0.65 : 1,
        },
      ]}
    >
      <Ionicons name={icon} size={19} color={danger ? colors.danger : colors.accent} />
      <Text style={{ color: danger ? colors.dangerInk : colors.ink, fontSize: 14, fontFamily: fonts.semiBold }}>
        {label}
      </Text>
    </Pressable>
  )
}

function NewMenuModal({
  visible,
  clipboardName,
  onClose,
  onPaste,
  onNewFolder,
  onNewText,
  onUpload,
  onCamera,
}: {
  visible: boolean
  clipboardName: string | null
  onClose: () => void
  onPaste: () => void
  onNewFolder: () => void
  onNewText: () => void
  onUpload: () => void
  onCamera: () => void
}) {
  return (
    <ModalPanel visible={visible} title="Novo" onClose={onClose}>
      <View style={{ gap: 4 }}>
        {clipboardName ? (
          <ActionRow
            icon="clipboard-outline"
            label={`Colar ${safeDisplayName(clipboardName)}`}
            onPress={onPaste}
          />
        ) : null}
        <ActionRow icon="folder-outline" label="Nova pasta" onPress={onNewFolder} />
        <ActionRow icon="document-text-outline" label="Novo texto" onPress={onNewText} />
        <ActionRow icon="cloud-upload-outline" label="Enviar foto, vídeo ou arquivo" onPress={onUpload} />
        <ActionRow icon="camera-outline" label="Tirar foto ou vídeo" onPress={onCamera} />
      </View>
    </ModalPanel>
  )
}

export function FileTree({
  roots,
  currentRoot,
  currentPath,
  onNavigate,
  onFilePress,
  allowFileDrag = false,
  version,
}: {
  roots: RootInfo[]
  currentRoot: string
  currentPath: string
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
          ? (list ?? []).map((child) => {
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
      <ScrollView contentContainerStyle={{ paddingBottom: 16 }}>
        {roots.map((root) => renderNode(root.name, '', root.name, 0))}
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
    list: { flex: 1, borderRadius: radii.lg, overflow: 'hidden' },
    listContent: { paddingHorizontal: spacing.md, paddingBottom: spacing.md },
    headerBlock: { gap: 12, paddingTop: 0 },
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
    controlsRowMobile: {
      flexWrap: 'nowrap',
      gap: 2,
      paddingHorizontal: 12,
    },
    folderButton: { flex: 1, minWidth: 0, justifyContent: 'flex-start' },
    selectionCount: {
      flex: 1,
      minWidth: 0,
      fontSize: 12.5,
      fontFamily: fonts.semiBold,
    },
    selectAllButton: {
      height: control.height,
      borderRadius: control.radius,
      paddingHorizontal: 7,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 6,
    },
    selectAllButtonCompact: { width: 22, paddingHorizontal: 0 },
    selectAllLabel: { fontSize: 12.5, fontFamily: fonts.semiBold },
    gridCheck: {
      position: 'absolute',
      top: 8,
      left: 8,
      zIndex: 2,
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
    treeRow: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingVertical: 7, paddingRight: 8, borderRadius: 7 },
    treeChevron: { width: 20, alignItems: 'center', justifyContent: 'center' },
    treeName: { fontSize: 13.5, fontFamily: fonts.semiBold, flex: 1 },
  })
}
