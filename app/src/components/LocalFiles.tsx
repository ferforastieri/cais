import { FileToolbar } from './FileToolbar'
import {
  useMemo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type RefObject,
} from 'react'
import { AppState, FlatList, Platform, Text, View } from 'react-native'
import { useAppTheme } from '../ThemeProvider'
import { friendlyError, type UploadSource } from '../api'
import {
  canAuthorizeLocalFiles,
  hasLocalAccess,
  mutateLocal,
  openLocalStorage,
  requestLocalAccess,
} from '../localFiles'
import type { LocalEntry, LocalFolder, LocalOperation } from '../localFiles.types'
import { FileEntryTile } from './FileEntryTile'
import { spacing } from '../theme'
import { Field, GhostButton, IconButton, ModalPanel, Notice, PrimaryButton, Spinner } from './ui'

export function LocalFiles({
  visible,
  initialFolder: requestedFolder,
  consumeLocalFolder,
  backRef,
  destination,
  onBusy,
  onUpload,
  view,
  wide,
  tools,
  tableHead,
  desktop,
  sort,
  asc,
}: {
  visible: boolean
  initialFolder?: LocalFolder
  backRef: RefObject<(() => boolean) | null>
  view: 'grid' | 'list'
  wide: boolean
  tableHead: React.ReactNode
  tools: React.ReactNode
  desktop: boolean
  sort: import('../storage').FileSortPreference
  asc: boolean
  consumeLocalFolder: () => void
  destination: string | null
  onBusy: (busy: boolean) => void
  onUpload: (sources: UploadSource[]) => void
}) {
  const { colors } = useAppTheme()
  const [menu, setMenu] = useState<LocalEntry>()
  const [path, setPath] = useState<LocalFolder[]>([])
  const [initialFolder] = useState(requestedFolder)
  useEffect(() => {
    if (requestedFolder) consumeLocalFolder()
  }, [requestedFolder, consumeLocalFolder])
  const [items, setEntries] = useState<LocalEntry[]>([])
  const entries = useMemo(
    () =>
      [...items].sort((left, right) => {
        const kind = Number('folder' in right) - Number('folder' in left)
        if (kind) return kind
        const delta =
          sort === 'modified'
            ? (left.modified_ms ?? 0) - (right.modified_ms ?? 0)
            : sort === 'size' && 'size' in left && 'size' in right
              ? left.size - right.size
              : 0
        return (
          (asc ? 1 : -1) *
          (delta || left.name.localeCompare(right.name, 'pt-BR') || left.id.localeCompare(right.id))
        )
      }),
    [items, sort, asc],
  )
  const [checked, setChecked] = useState<Set<string>>(new Set())
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [permission, setPermission] = useState(hasLocalAccess)
  const [selecting, setSelecting] = useState(false)
  const [clipboard, setClipboard] = useState<{
    operation: 'copy' | 'move'
    source: string
    name: string
  }>()
  const [dialog, setDialog] = useState<{
    operation: 'mkdir' | 'rename' | 'trash'
    item?: LocalEntry
  }>()
  const [name, setName] = useState('')
  const [working, setWorking] = useState(false)
  useEffect(() => {
    onBusy(working)
  }, [onBusy, working])
  const active = useRef(0)
  const navigate = useCallback(
    async (next: LocalFolder[] | (() => Promise<LocalFolder | null>)) => {
      const request = ++active.current
      setLoading(true)
      setError('')
      try {
        const root = typeof next === 'function' ? await next() : null
        const folders = typeof next === 'function' ? root && [root] : next
        if (!folders) return
        const items = (await folders.at(-1)?.load()) ?? []
        if (request !== active.current) return
        setEntries(items)
        setSelecting(false)
        setPath(folders)
        setChecked(new Set())
      } catch (failure) {
        if (request !== active.current) return
        setError(friendlyError(failure, 'Não foi possível acessar a pasta.'))
        setEntries([])
        setChecked(new Set())
      } finally {
        if (request === active.current) setLoading(false)
      }
    },
    [],
  )

  const openVolume = useCallback(
    async (folder: LocalFolder) => {
      const root = Platform.OS === 'web' ? await openLocalStorage() : null
      void navigate(root ? [root, folder] : [folder])
    },
    [navigate],
  )
  useEffect(() => {
    const open = setTimeout(() => {
      if (initialFolder) void openVolume(initialFolder)
      else if (!canAuthorizeLocalFiles || permission) void navigate(openLocalStorage)
    }, 0)
    return () => {
      clearTimeout(open)
      active.current += 1
    }
  }, [initialFolder, navigate, openVolume, permission])

  useEffect(() => {
    if (!canAuthorizeLocalFiles) return
    const subscription = AppState.addEventListener('change', (state) => {
      if (state !== 'active') return
      const allowed = hasLocalAccess()
      setPermission(allowed)
      if (!allowed) {
        active.current += 1
        setPath([])
        setEntries([])
        setChecked(new Set())
        setClipboard(undefined)
        setDialog(undefined)
        setLoading(false)
        setError('')
      }
    })
    return () => subscription.remove()
  }, [])

  useImperativeHandle(
    backRef,
    () => () => {
      if (working) return true
      if (selecting) {
        setSelecting(false)
        setChecked(new Set())
        return true
      }
      if (path.length > 1) {
        void navigate(path.slice(0, -1))
        return true
      }
      return false
    },
    [navigate, path, selecting, working],
  )

  const directory = path.at(-1)?.path
  const manage = permission && directory !== undefined
  const selected = checked.size === 1 ? entries.find((entry) => checked.has(entry.id)) : undefined
  const uploadSelection = entries.filter((entry) => checked.has(entry.id) && 'source' in entry)
  const busy = loading || working

  function actions(item: LocalEntry) {
    if (busy) return
    setMenu(item)
  }
  useEffect(() => {
    if (!visible || Platform.OS !== 'web') return
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || dialog || working || menu) return
      setSelecting(false)
      setChecked(new Set())
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [visible, dialog, working, menu])

  async function change(
    operation: LocalOperation,
    source: string | null,
    targetName: string | null,
  ) {
    if (directory === undefined || busy) return
    setWorking(true)
    setError('')
    try {
      await mutateLocal(operation, source, directory, targetName)
      setDialog(undefined)
      if (operation === 'copy' || operation === 'move') setClipboard(undefined)
      setSelecting(false)
      await navigate(path)
    } catch (failure) {
      setDialog(undefined)
      setError(friendlyError(failure, 'Não foi possível concluir a operação.'))
    } finally {
      setWorking(false)
    }
  }

  return (
    <View style={{ flex: 1, gap: 8 }} testID="local-files">
      <FileToolbar
        visible={visible}
        desktop={desktop}
        local
        compactSelection
        selection={selecting ? checked.size : null}
        cancel={() => {
          setSelecting(false)
          setChecked(new Set())
        }}
      >
        {selecting ? (
          <IconButton
            compact
            icon="checkbox-outline"
            label="Selecionar todos os arquivos"
            disabled={busy}
            onPress={() =>
              setChecked(new Set(entries.filter((e) => 'source' in e).map((e) => e.id)))
            }
          />
        ) : null}
        {destination && uploadSelection.length > 0 ? (
          <GhostButton
            compact
            icon="cloud-upload-outline"
            tone="accent"
            style={{ maxWidth: desktop ? 420 : 158 }}
            title={`Enviar ${uploadSelection.length} para ${destination}`}
            disabled={busy}
            onPress={() => {
              try {
                onUpload(
                  uploadSelection.flatMap((entry) => ('source' in entry ? [entry.source()] : [])),
                )
                setChecked(new Set())
                setSelecting(false)
              } catch (failure) {
                setError(
                  friendlyError(failure, 'Não foi possível acessar os arquivos selecionados.'),
                )
              }
            }}
          />
        ) : null}
        {!canAuthorizeLocalFiles && Platform.OS !== 'web' ? (
          <IconButton
            compact
            label="Escolher armazenamento"
            icon="folder-open-outline"
            disabled={busy}
            onPress={() => void navigate(openLocalStorage)}
          />
        ) : null}
        {canAuthorizeLocalFiles && !permission ? (
          <GhostButton
            title="Autorizar armazenamento"
            icon="lock-open-outline"
            onPress={() =>
              void requestLocalAccess()
                .then(() => setPermission(hasLocalAccess()))
                .catch(() => setError('Não foi possível abrir as configurações.'))
            }
          />
        ) : null}
        {manage ? (
          <>
            {!selecting ? (
              <IconButton
                label="Nova pasta"
                icon="folder-open-outline"
                disabled={busy}
                onPress={() => {
                  setName('')
                  setDialog({ operation: 'mkdir' })
                }}
              />
            ) : null}
            {selected ? (
              <>
                <IconButton
                  label="Renomear"
                  icon="pencil-outline"
                  disabled={busy}
                  onPress={() => {
                    setName(selected.name)
                    setDialog({ operation: 'rename', item: selected })
                  }}
                />
                <IconButton
                  label="Copiar"
                  icon="copy-outline"
                  disabled={busy}
                  onPress={() => {
                    setClipboard({ operation: 'copy', source: selected.id, name: selected.name })
                    setSelecting(false)
                    setChecked(new Set())
                  }}
                />
                <IconButton
                  label="Mover"
                  icon="arrow-forward-circle-outline"
                  disabled={busy}
                  onPress={() => {
                    setClipboard({ operation: 'move', source: selected.id, name: selected.name })
                    setSelecting(false)
                    setChecked(new Set())
                  }}
                />
                <IconButton
                  label="Mover para a lixeira"
                  icon="trash-outline"
                  tone="danger"
                  disabled={busy}
                  onPress={() => setDialog({ operation: 'trash', item: selected })}
                />
              </>
            ) : null}
          </>
        ) : null}
        {!selecting && (manage || destination) ? (
          <IconButton
            compact
            label="Selecionar itens"
            icon="checkmark-circle-outline"
            disabled={busy}
            onPress={() => setSelecting(true)}
          />
        ) : null}
        {!selecting ? tools : null}
      </FileToolbar>
      {clipboard && manage ? (
        <View
          style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, paddingHorizontal: spacing.md }}
        >
          <GhostButton
            title={clipboard.operation === 'copy' ? 'Copiar nesta pasta' : 'Mover para esta pasta'}
            disabled={busy}
            onPress={() => void change(clipboard.operation, clipboard.source, clipboard.name)}
          />
          <GhostButton
            title="Cancelar destino"
            disabled={busy}
            onPress={() => setClipboard(undefined)}
          />
        </View>
      ) : null}
      {error ? (
        <Notice
          text={error}
          tone="error"
          action={
            path.length === 0 && initialFolder ? (
              <GhostButton
                title="Tentar acessar a pasta"
                onPress={() => void openVolume(initialFolder)}
              />
            ) : undefined
          }
        />
      ) : null}
      {loading || working ? <Spinner label={working ? 'Processando item…' : undefined} /> : null}
      {path.length > 0 ? (
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', paddingHorizontal: 12 }}>
          {path.length > 1 ? (
            <IconButton
              compact
              label="Pasta anterior"
              icon="arrow-up-outline"
              disabled={busy}
              onPress={() => void navigate(path.slice(0, -1))}
            />
          ) : null}
          <IconButton
            compact
            label="Atualizar pasta"
            icon="refresh-outline"
            disabled={busy}
            onPress={() => void navigate(path)}
          />
          {path.map((folder, index) => (
            <Text
              key={index}
              accessibilityRole="button"
              disabled={busy}
              onPress={() => void navigate(path.slice(0, index + 1))}
              style={{
                color: index === path.length - 1 ? colors.ink : colors.accent,
                paddingVertical: 6,
              }}
            >
              {index ? ' / ' : ''}
              {folder.name}
            </Text>
          ))}
        </View>
      ) : null}
      <FlatList
        ListHeaderComponent={entries.length ? <>{tableHead}</> : undefined}
        data={entries}
        key={`local-${view}-${wide}`}
        numColumns={view === 'grid' ? (wide ? 3 : 2) : 1}
        columnWrapperStyle={view === 'grid' ? { gap: 10, paddingTop: 8 } : undefined}
        contentContainerStyle={{ paddingHorizontal: spacing.md, paddingBottom: spacing.md }}
        keyExtractor={(entry) => entry.id}
        renderItem={({ item }) => {
          const directory = 'folder' in item
          const selected = checked.has(item.id)
          return (
            <FileEntryTile
              item={{
                name: item.name,
                kind: directory ? 'directory' : 'file',
                size: directory ? 0 : item.size,
                hidden: false,
                modified_ms: item.modified_ms ?? null,
              }}
              view={view}
              wide={wide}
              selecting={selecting && (manage || !directory)}
              active={selected}
              isChecked={selected}
              testID={`local-item-${item.name}`}
              disabled={busy || (!directory && !manage && destination === null)}
              contextProps={
                Platform.OS === 'web'
                  ? {
                      onContextMenu: (event: { preventDefault: () => void }) => {
                        event.preventDefault()
                        actions(item)
                      },
                    }
                  : undefined
              }
              onLongPress={() => actions(item)}
              onPress={() => {
                if ((!selecting || !manage) && 'folder' in item) {
                  void navigate([
                    ...path,
                    { name: item.name, load: item.folder, path: manage ? item.id : undefined },
                  ])
                  return
                }
                setSelecting(true)
                setChecked((previous) => {
                  const selection = new Set(previous)
                  if (!selection.delete(item.id)) selection.add(item.id)
                  return selection
                })
              }}
            />
          )
        }}
      />
      {menu ? (
        <ModalPanel visible compact title={menu.name} onClose={() => setMenu(undefined)}>
          {'folder' in menu ? (
            <GhostButton
              title="Abrir pasta"
              icon="folder-open-outline"
              onPress={() => {
                void navigate([
                  ...path,
                  { name: menu.name, load: menu.folder, path: manage ? menu.id : undefined },
                ])
                setMenu(undefined)
              }}
            />
          ) : null}
          {manage || 'source' in menu ? (
            <GhostButton
              title="Selecionar"
              icon="checkmark-circle-outline"
              onPress={() => {
                setChecked(new Set([menu.id]))
                setSelecting(true)
                setMenu(undefined)
              }}
            />
          ) : null}
          {manage ? (
            <>
              <GhostButton
                title="Renomear"
                icon="create-outline"
                onPress={() => {
                  setName(menu.name)
                  setDialog({ operation: 'rename', item: menu })
                  setMenu(undefined)
                }}
              />
              {(['copy', 'move'] as const).map((operation) => (
                <GhostButton
                  key={operation}
                  title={operation === 'copy' ? 'Copiar' : 'Mover'}
                  icon={operation === 'copy' ? 'copy-outline' : 'arrow-forward-circle-outline'}
                  onPress={() => {
                    setClipboard({ operation, source: menu.id, name: menu.name })
                    setMenu(undefined)
                  }}
                />
              ))}
              <GhostButton
                tone="danger"
                title="Mover para a lixeira"
                icon="trash-outline"
                onPress={() => {
                  setDialog({ operation: 'trash', item: menu })
                  setMenu(undefined)
                }}
              />
            </>
          ) : null}
        </ModalPanel>
      ) : null}
      {dialog ? (
        <ModalPanel
          visible
          compact
          title={
            dialog.operation === 'trash'
              ? 'Mover para a lixeira?'
              : dialog.operation === 'mkdir'
                ? 'Nova pasta'
                : 'Renomear'
          }
          subtitle={dialog.operation === 'trash' ? dialog.item?.name : undefined}
          onClose={() => setDialog(undefined)}
          dismissible={!working}
          footer={
            <>
              <GhostButton
                title="Cancelar"
                disabled={working}
                onPress={() => setDialog(undefined)}
              />
              <PrimaryButton
                title={dialog.operation === 'trash' ? 'Confirmar' : 'Salvar'}
                loading={working}
                disabled={working || (dialog.operation !== 'trash' && !name.trim())}
                onPress={() =>
                  void change(
                    dialog.operation,
                    dialog.item?.id ?? null,
                    dialog.operation === 'trash' ? null : name.trim(),
                  )
                }
              />
            </>
          }
        >
          {dialog.operation === 'trash' ? (
            <Text style={{ color: colors.muted }}>
              O item será movido para a pasta .Cais-Lixeira.
            </Text>
          ) : (
            <Field
              label="Nome"
              accessibilityLabel="Nome"
              value={name}
              onChangeText={setName}
              autoFocus
              maxLength={255}
            />
          )}
        </ModalPanel>
      ) : null}
    </View>
  )
}
