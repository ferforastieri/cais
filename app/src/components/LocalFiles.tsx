import { FileToolbar, SelectionActions, FileActions, SelectAll } from './FileToolbar'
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
  source,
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
  source: (local: boolean) => void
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
    batch?: LocalEntry[]
    source: string
    name: string
  }>()
  const [dialog, setDialog] = useState<{
    operation: 'mkdir' | 'rename' | 'trash'
    batch?: LocalEntry[]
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
        setEntries(items.filter((e) => e.id !== '.Cais-Lixeira'))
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

  useEffect(() => {
    if (!visible || working || !path.length) return
    const sub = AppState.addEventListener('change', (state) => {
      if (state !== 'active' || (canAuthorizeLocalFiles && !hasLocalAccess())) return
      const request = active.current
      void path
        .at(-1)
        ?.load()
        .then((items) => {
          if (request !== active.current) return
          setEntries(items.filter((e) => e.id !== '.Cais-Lixeira'))
          setChecked((old) => new Set(items.filter((i) => old.has(i.id)).map((i) => i.id)))
        })
        .catch(() => {
          if (request === active.current) setError('Pasta indisponível.')
        })
    })
    return () => sub.remove()
  }, [visible, path, working])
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
  const inTrash = directory?.split('/')[0]?.toLowerCase() === '.cais-lixeira'
  async function showTrash() {
    const root = path[0]
    if (!root || root.path !== '') return
    await navigate([
      root,
      {
        name: 'Lixeira',
        path: '.Cais-Lixeira',
        load: async () => {
          const bin = (await root.load()).find((e) => e.id === '.Cais-Lixeira')
          if (!bin) return []
          if (!('folder' in bin)) throw Error('Lixeira indisponível.')
          return bin.folder()
        },
      },
    ])
  }
  const manage = permission && directory !== undefined
  const selected = checked.size === 1 ? entries.find((entry) => checked.has(entry.id)) : undefined
  const batch = entries.filter((e) => checked.has(e.id))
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
      const batch =
        operation === 'trash'
          ? dialog?.batch
          : operation === 'copy' || operation === 'move'
            ? clipboard?.batch
            : undefined
      if (batch) {
        const failures: LocalEntry[] = []
        for (const item of batch) {
          try {
            await mutateLocal(
              operation,
              item.id,
              directory,
              operation === 'trash' ? null : item.name,
            )
          } catch {
            failures.push(item)
          }
        }
        if (failures.length) {
          setDialog(undefined)
          if (operation !== 'trash')
            setClipboard({
              operation: operation === 'copy' ? 'copy' : 'move',
              source: failures[0]!.id,
              name: failures[0]!.name,
              batch: failures,
            })
          await navigate(path)
          if (operation === 'trash') {
            setChecked(new Set(failures.map((f) => f.id)))
            setSelecting(true)
          }
          setError(
            'Falha em ' +
              failures.length +
              (failures.length === 1 ? ' item: ' : ' itens: ') +
              failures
                .slice(0, 3)
                .map((f) => f.name)
                .join(', '),
          )
          return
        }
      } else await mutateLocal(operation, source, directory, targetName)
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

  function stageBatch(operation: 'copy' | 'move') {
    if (!batch.length) return
    setClipboard({ operation, batch, source: batch[0]!.id, name: batch[0]!.name })
    setSelecting(false)
    setChecked(new Set())
  }
  const upload =
    selecting && destination && (manage || uploadSelection.length > 0) ? (
      <IconButton
        compact
        icon="cloud-upload-outline"
        tone="accent"
        label={`Enviar ${uploadSelection.length} para ${destination}`}
        disabled={busy || !uploadSelection.length}
        onPress={() => {
          try {
            onUpload(
              uploadSelection.flatMap((entry) => ('source' in entry ? [entry.source()] : [])),
            )
            setChecked(new Set())
            setSelecting(false)
          } catch (failure) {
            setError(friendlyError(failure, 'Não foi possível acessar os arquivos selecionados.'))
          }
        }}
      />
    ) : null
  return (
    <View style={{ flex: 1, gap: 8 }} testID="local-files">
      <FileToolbar
        source={source}
        back={() => {
          if (!backRef.current?.()) source(false)
        }}
        busy={busy}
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
        {selecting && entries.length ? (
          <SelectAll
            visible={visible}
            desktop={desktop}
            count={entries.filter((e) => manage || 'source' in e).length}
            allChecked={checked.size === entries.filter((e) => manage || 'source' in e).length}
            toggle={() =>
              setChecked((old) => {
                const all = entries.filter((e) => manage || 'source' in e)
                return new Set(old.size === all.length ? [] : all.map((e) => e.id))
              })
            }
          />
        ) : null}
        {manage && selecting ? (
          <SelectionActions
            busy={busy || !batch.length}
            move={() => stageBatch('move')}
            copy={() => stageBatch('copy')}
            trash={inTrash ? undefined : () => setDialog({ operation: 'trash', batch })}
            rename={
              selected
                ? () => {
                    setName(selected.name)
                    setDialog({ operation: 'rename', item: selected })
                  }
                : undefined
            }
          >
            {upload}
          </SelectionActions>
        ) : (
          upload
        )}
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
        {!selecting && manage ? (
          <FileActions
            desktop={desktop}
            busy={busy}
            folder={path.at(-1)?.name ?? 'Armazenamento'}
            choose={() => void navigate(path.slice(0, 1))}
            create={
              inTrash
                ? undefined
                : () => {
                    setName('')
                    setDialog({ operation: 'mkdir' })
                  }
            }
            select={() => setSelecting(true)}
            trash={inTrash ? undefined : () => void showTrash()}
            count={clipboard?.batch?.length ?? 1}
            paste={
              clipboard && !inTrash
                ? () => void change(clipboard.operation, clipboard.source, clipboard.name)
                : undefined
            }
          >
            {tools}
          </FileActions>
        ) : !selecting ? (
          <>
            {destination ? (
              <IconButton
                compact
                label="Selecionar itens"
                icon="checkmark-circle-outline"
                disabled={busy}
                onPress={() => setSelecting(true)}
              />
            ) : null}
            {tools}
          </>
        ) : null}
      </FileToolbar>
      {clipboard && manage ? (
        <View
          style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, paddingHorizontal: spacing.md }}
        >
          <Text style={{ color: colors.ink }}>
            {clipboard.operation === 'copy' ? 'Copiar' : 'Mover'} · {clipboard.batch?.length ?? 1}
          </Text>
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
        ListEmptyComponent={
          inTrash && !busy ? <Text style={{ color: colors.muted }}>Lixeira vazia</Text> : undefined
        }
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
              {!inTrash ? (
                <GhostButton
                  tone="danger"
                  title="Mover para a lixeira"
                  icon="trash-outline"
                  onPress={() => {
                    setDialog({ operation: 'trash', item: menu })
                    setMenu(undefined)
                  }}
                />
              ) : null}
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
              {dialog.batch && dialog.batch.length > 1
                ? dialog.batch.length + ' itens serão movidos'
                : 'O item será movido'}{' '}
              para a pasta .Cais-Lixeira.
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
