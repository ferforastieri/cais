import { Ionicons } from '@expo/vector-icons'
import { Image } from 'expo-image'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
  FlatList,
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
  uploadFile,
  type DirectoryPage,
  type Entry,
  type OverwritePolicy,
  type RootInfo,
  type SavedFile,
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
import { subscribeFilesCommands, subscribeOpenTarget } from '../commands'
import { useAppTheme } from '../ThemeProvider'
import { radii, spacing, type AppColors } from '../theme'
import { usePane } from '../usePane'
import { PreviewModal, type PreviewTarget } from './PreviewModal'
import {
  Card,
  CheckboxRow,
  EmptyState,
  GhostButton,
  IconButton,
  ModalPanel,
  Notice,
  Pill,
  PrimaryButton,
  ProgressBar,
  SegmentedControl,
  Spinner,
} from './ui'
import { authHeaders, apiUrl, rawUrl } from '../api'
import { emptyUploadSource, pickUploadSources } from '../uploadSource'

type SortField = 'name' | 'modified' | 'size'
type Filter = 'all' | 'image' | 'doc' | 'video'
type ViewMode = 'list' | 'grid'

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

export function FileBrowser({
  roots,
  rootsReady,
  onRefreshRoots,
  onLocationChange,
  onOpenSection,
  onToast,
}: {
  roots: RootInfo[]
  rootsReady: boolean
  onRefreshRoots: () => void | Promise<void>
  onLocationChange: (root: string, path: string) => void
  onOpenSection: (section: 'search' | 'trash' | 'settings' | 'agent' | 'send') => void
  onToast: (message: string) => void
}) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const { width } = useWindowDimensions()
  const wide = width >= 1200
  const pane = usePane(roots, 0)
  const [filter, setFilter] = useState<Filter>('all')
  const [sort, setSort] = useState<SortField>('name')
  const [asc, setAsc] = useState(true)
  const [view, setView] = useState<ViewMode>('list')
  const [treeFilter, setTreeFilter] = useState('')
  const [treeModal, setTreeModal] = useState(false)
  const [treeVersion, setTreeVersion] = useState(0)
  const [actionEntry, setActionEntry] = useState<Entry | null>(null)
  const [dialog, setDialog] = useState<DialogState | null>(null)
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
  const uploadQueue = useRef<UploadTask[]>([])
  const uploading = useRef(false)

  const rootInfo = roots.find((item) => item.name === pane.root)
  const readOnly = rootInfo?.read_only ?? false
  const selected = pane.selectedEntry
  const selectedPath = selected ? joinPath(pane.path, selected.name) : ''

  useEffect(() => {
    onLocationChange(pane.root, pane.path)
  }, [onLocationChange, pane.path, pane.root])

  const refreshAll = useCallback(() => {
    pane.refresh()
    setTreeVersion((value) => value + 1)
  }, [pane])

  const filtered = useMemo(() => {
    const list = pane.entries.filter((entry) => {
      if (filter === 'all') return true
      const kind = mediaKind('', entry.name)
      if (filter === 'image') return kind === 'image'
      if (filter === 'video') return kind === 'video' || kind === 'audio'
      return kind !== 'image' && kind !== 'video' && kind !== 'audio'
    })
    const direction = asc ? 1 : -1
    return [...list].sort((left, right) => {
      if (left.kind === 'directory' && right.kind !== 'directory') return -1
      if (right.kind === 'directory' && left.kind !== 'directory') return 1
      if (sort === 'modified') return ((left.modified_ms || 0) - (right.modified_ms || 0)) * direction
      if (sort === 'size') return (left.size - right.size) * direction
      return displayEntryName(left).localeCompare(displayEntryName(right), 'pt-BR') * direction
    })
  }, [asc, filter, pane.entries, sort])

  const counts = useMemo(() => {
    const result = { all: pane.entries.length, image: 0, doc: 0, video: 0 }
    for (const entry of pane.entries) {
      const kind = mediaKind('', entry.name)
      if (kind === 'image') result.image += 1
      else if (kind === 'video' || kind === 'audio') result.video += 1
      else result.doc += 1
    }
    return result
  }, [pane.entries])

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
      setActionEntry(null)
      return
    }
    setActionEntry(null)
    setPreview({ root: pane.root, path: entryPath, entry })
  }

  function openAction(entry: Entry) {
    pane.selectEntry(entry)
    setActionEntry(entry)
  }

  // Atalhos de teclado no navegador.
  useEffect(() => {
    if (Platform.OS !== 'web' || typeof window === 'undefined') return
    function onKeyDown(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null
      if (target?.closest('input, textarea, select, [contenteditable="true"]')) return
      if (preview || dialog || actionEntry || treeModal) return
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

  useEffect(() => {
    return subscribeOpenTarget(({ root, item }) => {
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
    })
  }, [pane])

  // Comandos da paleta / atalhos externos.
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
    if (field === sort) setAsc((value) => !value)
    else {
      setSort(field)
      setAsc(field === 'name')
    }
  }

  const folderName = pane.path ? pane.path.split('/').filter(Boolean).pop() ?? pane.root : pane.root
  const totalSize = pane.entries.reduce(
    (sum, entry) => (entry.kind === 'directory' ? sum : sum + entry.size),
    0,
  )

  function renderActionModal() {
    if (!actionEntry) return null
    const entryPath = joinPath(pane.path, actionEntry.name)
    return (
      <ModalPanel
        visible
        title={displayEntryName(actionEntry)}
        subtitle={actionEntry.kind === 'directory' ? 'Pasta' : `${formatSize(actionEntry.size)} · ${kindLabel(actionEntry.name)}`}
        onClose={() => setActionEntry(null)}
      >
        <View style={styles.actionList}>
          {actionEntry.kind === 'directory' ? (
            <ActionRow icon="folder-open-outline" label="Abrir" onPress={() => openEntry(actionEntry)} />
          ) : (
            <>
              <ActionRow icon="eye-outline" label="Visualizar" onPress={() => openEntry(actionEntry)} />
              {isTextLike(actionEntry.name) ? (
                <ActionRow icon="create-outline" label="Editar texto" onPress={() => openEntry(actionEntry)} />
              ) : null}
              <ActionRow
                icon="download-outline"
                label="Baixar"
                onPress={() => {
                  setActionEntry(null)
                  void downloadServerFile(
                    apiUrl(rawUrl(pane.root, entryPath)),
                    authHeaders(),
                    actionEntry.name,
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
                onPress={() => {
                  setActionEntry(null)
                  openDialog({ kind: 'rename', entry: actionEntry, entryPath })
                }}
              />
              <ActionRow
                icon="arrow-forward-circle-outline"
                label="Mover para…"
                onPress={() => {
                  setActionEntry(null)
                  openDialog({ kind: 'transfer', mode: 'move', entry: actionEntry, entryPath })
                }}
              />
              <ActionRow
                icon="copy-outline"
                label="Copiar para…"
                onPress={() => {
                  setActionEntry(null)
                  openDialog({ kind: 'transfer', mode: 'copy', entry: actionEntry, entryPath })
                }}
              />
              <ActionRow
                icon="trash-outline"
                label="Apagar"
                danger
                onPress={() => {
                  setActionEntry(null)
                  openDialog({ kind: 'delete', entry: actionEntry, entryPath })
                }}
              />
            </>
          ) : null}
        </View>
      </ModalPanel>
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
          <View style={{ gap: 6 }}>
            <Text style={styles.fieldLabel}>
              {dialog.kind === 'mkdir'
                ? 'Nome da pasta'
                : dialog.kind === 'new-text'
                  ? 'Nome do texto'
                  : dialog.kind === 'rename'
                    ? 'Novo nome'
                    : 'Caminho relativo à raiz'}
            </Text>
            <TextInput
              value={dialogName}
              onChangeText={setDialogName}
              autoCapitalize="none"
              autoCorrect={false}
              autoFocus
              style={[
                styles.dialogInput,
                { backgroundColor: colors.panel2, borderColor: colors.line, color: colors.ink },
              ]}
              placeholder={dialog.kind === 'new-text' ? 'nota.md' : undefined}
              placeholderTextColor={colors.faint}
            />
          </View>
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
            <Text style={styles.fieldLabel}>Raiz de destino</Text>
            <SegmentedControl
              value={dialogTargetRoot}
              options={roots.map((root) => ({
                value: root.name,
                label: root.read_only ? `${root.name} (leitura)` : root.name,
              }))}
              onChange={setDialogTargetRoot}
            />
            <Text style={styles.fieldLabel}>Pasta de destino</Text>
            <TextInput
              value={dialogTargetPath}
              onChangeText={setDialogTargetPath}
              autoCapitalize="none"
              autoCorrect={false}
              placeholder="vazio = raiz"
              placeholderTextColor={colors.faint}
              style={[
                styles.dialogInput,
                { backgroundColor: colors.panel2, borderColor: colors.line, color: colors.ink },
              ]}
            />
          </View>
        ) : null}
        {dialog.kind !== 'delete' && dialog.kind !== 'path' && dialog.kind !== 'new-text' ? (
          <View style={{ gap: 6 }}>
            <Text style={styles.fieldLabel}>{conflictText(dialog)}</Text>
            <SegmentedControl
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
          </View>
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
        onFilter={setTreeFilter}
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
              onPress={() => onOpenSection('settings')}
            />
          }
        />
      </View>
    )
  }

  return (
    <View style={styles.root}>
      <View style={styles.layout}>
        {wide ? <View style={styles.treeDesktop}>{renderTree()}</View> : null}
        <View style={styles.main}>
          <View style={[styles.topbar, { borderBottomColor: colors.line }]}>
            {!wide ? (
              <IconButton icon="folder-outline" label="Pastas" onPress={() => setTreeModal(true)} />
            ) : null}
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              style={{ flex: 1 }}
              contentContainerStyle={styles.crumbs}
            >
              <Pressable onPress={() => pane.navigate('')}>
                <Text style={[styles.crumbText, { color: colors.muted }]}>Arquivos</Text>
              </Pressable>
              {pane.root ? (
                <>
                  <Ionicons name="chevron-forward" size={13} color={colors.faint} />
                  <Pressable onPress={() => pane.navigate('')}>
                    <Text style={[styles.crumbText, { color: colors.muted }]}>{pane.root}</Text>
                  </Pressable>
                </>
              ) : null}
              {pane.path
                .split('/')
                .filter(Boolean)
                .slice(0, -1)
                .map((part, index, parts) => {
                  const target = parts.slice(0, index + 1).join('/')
                  return (
                    <View key={target} style={styles.crumbPart}>
                      <Ionicons name="chevron-forward" size={13} color={colors.faint} />
                      <Pressable onPress={() => pane.navigate(target)}>
                        <Text style={[styles.crumbText, { color: colors.muted }]}>{safeDisplayName(part)}</Text>
                      </Pressable>
                    </View>
                  )
                })}
              {pane.path ? (
                <>
                  <Ionicons name="chevron-forward" size={13} color={colors.faint} />
                  <Text style={[styles.crumbStrong, { color: colors.ink }]} numberOfLines={1}>
                    {safeDisplayName(folderName || 'Raiz')}
                  </Text>
                </>
              ) : null}
            </ScrollView>
            <IconButton icon="search-outline" label="Buscar" onPress={() => onOpenSection('search')} />
            <IconButton icon="refresh-outline" label="Atualizar" onPress={refreshAll} />
          </View>

          <FlatList
            data={filtered}
            key={`files-${view}-${wide}`}
            numColumns={view === 'grid' ? (wide ? 4 : 2) : 1}
            columnWrapperStyle={view === 'grid' ? styles.gridRow : undefined}
            keyExtractor={(item) => item.name}
            contentContainerStyle={styles.listContent}
            keyboardShouldPersistTaps="handled"
            ListHeaderComponent={
              <View style={styles.headerBlock}>
                <View style={styles.hero}>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={[styles.heroTitle, { color: colors.ink }]} numberOfLines={1}>
                      {safeDisplayName(folderName || 'Arquivos')}
                    </Text>
                    <Text style={[styles.heroMeta, { color: colors.muted }]}>
                      {pane.entries.length} {pane.entries.length === 1 ? 'item' : 'itens'} ·{' '}
                      {formatSize(totalSize)}
                      {readOnly ? ' · somente leitura' : ''}
                    </Text>
                  </View>
                  <View style={styles.heroTools}>
                    <IconButton
                      icon="list-outline"
                      label="Ver em lista"
                      active={view === 'list'}
                      onPress={() => setView('list')}
                    />
                    <IconButton
                      icon="grid-outline"
                      label="Ver em grade"
                      active={view === 'grid'}
                      onPress={() => setView('grid')}
                    />
                  </View>
                </View>

                <View style={styles.toolbarWrap}>
                  {!readOnly ? (
                    <>
                      <PrimaryButton
                        title="Novo"
                        icon="add-outline"
                        compact
                        onPress={() => setNewMenuOpen(true)}
                      />
                      <GhostButton
                        title="Enviar"
                        icon="cloud-upload-outline"
                        tone="accent"
                        compact
                        onPress={() => void requestUpload()}
                      />
                      <GhostButton
                        title="Foto"
                        icon="camera-outline"
                        compact
                        onPress={() => void requestUpload(true)}
                      />
                    </>
                  ) : (
                    <Pill label="Somente leitura" tone="warning" icon="lock-closed-outline" />
                  )}
                  <GhostButton
                    title="Lixeira"
                    icon="trash-outline"
                    compact
                    onPress={() => onOpenSection('trash')}
                  />
                  <GhostButton
                    title="Buscar"
                    icon="search-outline"
                    compact
                    onPress={() => onOpenSection('search')}
                  />
                  <GhostButton
                    title="Pastas"
                    icon="folder-open-outline"
                    compact
                    onPress={() => setTreeModal(true)}
                  />
                </View>

                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.filterRow}>
                  <SegmentedControl
                    value={filter}
                    options={[
                      { value: 'all', label: 'Todos', badge: counts.all },
                      { value: 'image', label: 'Imagens', badge: counts.image },
                      { value: 'doc', label: 'Documentos', badge: counts.doc },
                      { value: 'video', label: 'Vídeos', badge: counts.video },
                    ]}
                    onChange={setFilter}
                  />
                  <View style={styles.sortRow}>
                    {(
                      [
                        ['name', 'Nome'],
                        ['modified', 'Modificado'],
                        ['size', 'Tamanho'],
                      ] as [SortField, string][]
                    ).map(([field, label]) => (
                      <GhostButton
                        key={field}
                        title={sort === field ? `${label} ${asc ? '↑' : '↓'}` : label}
                        compact
                        tone={sort === field ? 'accent' : 'neutral'}
                        onPress={() => selectSort(field)}
                      />
                    ))}
                  </View>
                </ScrollView>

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
                        <Text style={[styles.fieldLabel, { color: colors.muted }]}>Conflito no envio</Text>
                        <SegmentedControl
                          value={uploadPolicy}
                          options={[
                            { value: 'refuse', label: 'Recusar' },
                            { value: 'rename', label: 'Renomear' },
                            { value: 'overwrite', label: 'Sobrescrever' },
                          ]}
                          onChange={setUploadPolicy}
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
                  <View style={[styles.tableHead, { borderColor: colors.line }]}>
                    <Text style={[styles.tableHeadCell, styles.colName, { color: colors.muted }]}>Nome</Text>
                    {wide ? <Text style={[styles.tableHeadCell, styles.colModified, { color: colors.muted }]}>Modificado</Text> : null}
                    {wide ? <Text style={[styles.tableHeadCell, styles.colSize, { color: colors.muted }]}>Tamanho</Text> : null}
                    <View style={{ width: 42 }} />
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
                    <GhostButton title="Tentar de novo" icon="refresh-outline" tone="accent" onPress={pane.refresh} />
                    <GhostButton title="Voltar à raiz" onPress={() => pane.navigate('')} />
                  </View>
                </View>
              ) : (
                <EmptyState
                  icon="folder-open-outline"
                  title={pane.entries.length === 0 ? 'Pasta vazia.' : 'Nada neste filtro.'}
                  description={
                    pane.entries.length === 0
                      ? 'Envie um arquivo ou crie uma pasta para começar.'
                      : 'Troque o filtro para ver os outros arquivos.'
                  }
                />
              )
            }
            renderItem={({ item }) => {
              const active = selected?.name === item.name
              if (view === 'grid') {
                return (
                  <Pressable
                    onPress={() => {
                      if (wide) pane.selectEntry(item)
                      else openEntry(item)
                    }}
                    onLongPress={() => openAction(item)}
                    style={[
                      styles.gridCard,
                      {
                        backgroundColor: colors.panel,
                        borderColor: active ? colors.accent : colors.line,
                      },
                    ]}
                  >
                    <View style={styles.gridTop}>
                      <FileThumb entry={item} root={pane.root} path={joinPath(pane.path, item.name)} size={52} />
                      <IconButton
                        icon="ellipsis-horizontal"
                        label={`Opções de ${displayEntryName(item)}`}
                        onPress={() => openAction(item)}
                      />
                    </View>
                    <Text style={[styles.rowName, { color: colors.ink }]} numberOfLines={2}>
                      {displayEntryName(item)}
                    </Text>
                    <Text style={[styles.rowMeta, { color: colors.muted }]} numberOfLines={1}>
                      {item.kind === 'directory' ? 'Pasta' : formatSize(item.size)}
                    </Text>
                  </Pressable>
                )
              }
              return (
                <Pressable
                  onPress={() => {
                    if (wide) pane.selectEntry(item)
                    else openEntry(item)
                  }}
                  onLongPress={() => openAction(item)}
                  style={({ pressed }) => [
                    styles.row,
                    { borderColor: colors.line },
                    active && { backgroundColor: colors.selected },
                    pressed && { opacity: 0.75 },
                  ]}
                >
                  {wide ? null : <FileThumb entry={item} root={pane.root} path={joinPath(pane.path, item.name)} size={34} />}
                  <View style={styles.colName}>
                    {wide ? <FileThumb entry={item} root={pane.root} path={joinPath(pane.path, item.name)} size={34} /> : null}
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
                  <IconButton
                    icon="ellipsis-horizontal"
                    label={`Opções de ${displayEntryName(item)}`}
                    onPress={() => openAction(item)}
                  />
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

          <View style={[styles.statusbar, { borderTopColor: colors.line }]}>
            <Text style={[styles.statusText, { color: colors.muted }]} numberOfLines={1}>
              {pane.root ? `${pane.root}${pane.path ? `/${pane.path}` : ''}` : '—'}
            </Text>
            <Text style={[styles.statusText, { color: colors.muted }]}>
              {filtered.length} {filtered.length === 1 ? 'item' : 'itens'}
              {selected ? ' · 1 selecionado' : ''}
            </Text>
          </View>
        </View>
      </View>

      {!wide ? (
        <ModalPanel visible={treeModal} title="Meus arquivos" subtitle={`${roots.length} raízes`} onClose={() => setTreeModal(false)}>
          {renderTree()}
        </ModalPanel>
      ) : null}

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

      {renderActionModal()}
      {renderDialog()}
      <PreviewModal
        target={preview}
        onClose={() => setPreview(null)}
        onSaved={onSaved}
      />
    </View>
  )
}

function FileThumb({ entry, root, path, size }: { entry: Entry; root: string; path: string; size: number }) {
  const { colors } = useAppTheme()
  const [failed, setFailed] = useState(false)
  const [uri, setUri] = useState('')
  const isImage = entry.kind !== 'directory' && mediaKind('', entry.name) === 'image' && !failed

  useEffect(() => {
    setFailed(false)
    setUri('')
    if (!isImage || Platform.OS !== 'web') return
    let active = true
    let objectUrl = ''
    fetch(apiUrl(rawUrl(root, path)), { headers: authHeaders() })
      .then((response) => (response.ok ? response.blob() : Promise.reject(new Error('falha'))))
      .then((blob) => {
        if (!active) return
        objectUrl = URL.createObjectURL(blob)
        setUri(objectUrl)
      })
      .catch(() => {
        // Sem miniatura: cai no ícone.
      })
    return () => {
      active = false
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [isImage, path, root])

  const source =
    Platform.OS === 'web' ? uri : isImage ? { uri: apiUrl(rawUrl(root, path)), headers: authHeaders() } : null

  return (
    <View
      style={[
        thumbStyles.box,
        { width: size, height: size, borderRadius: size * 0.3, backgroundColor: colors.accentSoft },
      ]}
    >
      {isImage && source ? (
        <Image
          source={source}
          style={{ width: size, height: size, borderRadius: size * 0.3 }}
          contentFit="cover"
          onError={() => setFailed(true)}
        />
      ) : (
        <Ionicons
          name={iconForEntry(entry)}
          size={Math.round(size * 0.55)}
          color={colors.accent}
        />
      )}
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
      <Text style={{ color: danger ? colors.dangerInk : colors.ink, fontSize: 14.5, fontWeight: '600' }}>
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
    <ModalPanel visible={visible} title="Criar ou enviar" onClose={onClose}>
      {!readOnly ? (
        <View style={{ gap: 4 }}>
          <ActionRow icon="folder-outline" label="Nova pasta" onPress={onNewFolder} />
          <ActionRow icon="document-text-outline" label="Novo texto" onPress={onNewText} />
          <ActionRow icon="cloud-upload-outline" label="Enviar arquivos" onPress={onUpload} />
          <ActionRow icon="camera-outline" label="Tirar foto e enviar" onPress={onCamera} />
        </View>
      ) : (
        <Notice text="Esta raiz é somente leitura." tone="warning" />
      )}
    </ModalPanel>
  )
}

function FileTree({
  roots,
  currentRoot,
  currentPath,
  filter,
  onFilter,
  onNavigate,
  version,
}: {
  roots: RootInfo[]
  currentRoot: string
  currentPath: string
  filter: string
  onFilter: (value: string) => void
  onNavigate: (root: string, path: string) => void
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
        setChildren((previous) =>
          new Map(previous).set(
            key,
            page.entries.filter((entry) => entry.kind === 'directory'),
          ),
        )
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

  function matches(name: string) {
    const needle = filter.trim().toLowerCase()
    return !needle || name.toLowerCase().includes(needle)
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
          ? (list ?? []).map((child) =>
              renderNode(root, joinPath(path, child.name), child.name, depth + 1),
            )
          : null}
      </View>
    )
  }

  return (
    <View style={styles.treePanel}>
      <View
        style={[
          styles.treeSearch,
          { backgroundColor: colors.panel2, borderColor: colors.line },
        ]}
      >
        <Ionicons name="search-outline" size={15} color={colors.faint} />
        <TextInput
          value={filter}
          onChangeText={onFilter}
          placeholder="Filtrar pastas"
          placeholderTextColor={colors.faint}
          style={[styles.treeSearchInput, { color: colors.ink }]}
          autoCapitalize="none"
          autoCorrect={false}
        />
      </View>
      <ScrollView contentContainerStyle={{ paddingBottom: 16 }}>
        {roots
          .filter((root) => matches(root.name) || filter.trim() === '')
          .map((root) => renderNode(root.name, '', root.name, 0))}
      </ScrollView>
      <View style={[styles.treeHint, { borderTopColor: colors.line }]}>
        <Ionicons name="arrow-forward-circle-outline" size={15} color={colors.faint} />
        <Text style={[styles.treeHintText, { color: colors.faint }]}>
          Use o menu do arquivo para Mover para… ou Copiar para….
        </Text>
      </View>
    </View>
  )
}

const thumbStyles = StyleSheet.create({
  box: { alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
})

function makeStyles(colors: AppColors) {
  return StyleSheet.create({
    root: { flex: 1 },
    layout: { flex: 1, flexDirection: 'row' },
    treeDesktop: {
      width: 270,
      borderRightWidth: 1,
      borderRightColor: colors.line,
      backgroundColor: colors.panel,
    },
    main: { flex: 1, minWidth: 0 },
    topbar: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      paddingHorizontal: spacing.sm,
      paddingVertical: 8,
      borderBottomWidth: 1,
    },
    crumbs: { flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 4 },
    crumbPart: { flexDirection: 'row', alignItems: 'center', gap: 5 },
    crumbText: { fontSize: 12.5, fontWeight: '600' },
    crumbStrong: { fontSize: 12.5, fontWeight: '800' },
    listContent: { paddingHorizontal: spacing.md, paddingBottom: 24 },
    headerBlock: { gap: 12, paddingTop: spacing.md },
    hero: { flexDirection: 'row', alignItems: 'center', gap: 10 },
    heroTitle: { fontSize: 24, fontWeight: '900', letterSpacing: -0.4 },
    heroMeta: { fontSize: 12.5, marginTop: 2 },
    heroTools: { flexDirection: 'row', alignItems: 'center', gap: 2 },
    toolbarWrap: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 },
    filterRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingBottom: 4 },
    sortRow: { flexDirection: 'row', alignItems: 'center', gap: 2 },
    uploadsCard: { gap: 10, padding: 13 },
    uploadsHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
    uploadsTitle: { fontSize: 13.5, fontWeight: '800', flex: 1 },
    uploadsActions: { flexDirection: 'row', gap: 2 },
    uploadRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
    uploadName: { fontSize: 13, fontWeight: '700', flex: 1 },
    uploadMeta: { fontSize: 11.5 },
    tableHead: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 6, paddingHorizontal: 8, borderBottomWidth: 1, borderTopWidth: 1, marginTop: 4 },
    tableHeadCell: { fontSize: 10.5, fontWeight: '800', textTransform: 'uppercase', letterSpacing: 0.5 },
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
    colModified: { width: 150, fontSize: 11.5 },
    colSize: { width: 86, fontSize: 11.5, textAlign: 'right' },
    rowName: { fontSize: 14, fontWeight: '700' },
    rowMeta: { fontSize: 11.5, marginTop: 2 },
    loadMore: { paddingVertical: 16, alignItems: 'center' },
    gridContent: { paddingHorizontal: spacing.md, paddingBottom: 24 },
    gridRow: { gap: 10, paddingTop: 8 },
    gridCard: {
      flex: 1,
      borderRadius: radii.lg,
      borderWidth: 1,
      padding: 12,
      gap: 5,
    },
    gridTop: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between' },
    statusbar: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      gap: 10,
      paddingHorizontal: spacing.md,
      paddingVertical: 7,
      borderTopWidth: 1,
    },
    statusText: { fontSize: 11, flexShrink: 1 },
    errorBox: { alignItems: 'center', paddingVertical: spacing.xl, gap: 8 },
    errorTitle: { fontSize: 16, fontWeight: '800' },
    errorText: { fontSize: 13, textAlign: 'center' },
    errorActions: { flexDirection: 'row', gap: 8, marginTop: 6 },
    actionList: { gap: 2 },
    dialogFooter: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, justifyContent: 'flex-end', width: '100%' },
    fieldLabel: { fontSize: 12, fontWeight: '700' },
    dialogInput: {
      borderWidth: 1,
      borderRadius: radii.md,
      paddingHorizontal: 12,
      paddingVertical: 10,
      fontSize: 14,
    },
    treePanel: { flex: 1, padding: 10, gap: 8 },
    treeSearch: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      borderWidth: 1,
      borderRadius: radii.sm,
      paddingHorizontal: 9,
      paddingVertical: 6,
    },
    treeSearchInput: { flex: 1, fontSize: 13, paddingVertical: 0, outlineStyle: 'none' } as object,
    treeRow: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingVertical: 7, paddingRight: 8, borderRadius: 7 },
    treeChevron: { width: 20, alignItems: 'center', justifyContent: 'center' },
    treeName: { fontSize: 13.5, fontWeight: '600', flex: 1 },
    treeHint: { borderTopWidth: 1, paddingTop: 10, flexDirection: 'row', gap: 7, alignItems: 'flex-start' },
    treeHintText: { fontSize: 11, flex: 1, lineHeight: 16 },
  })
}
