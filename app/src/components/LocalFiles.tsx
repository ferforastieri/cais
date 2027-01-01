import { useCallback, useEffect, useImperativeHandle, useRef, useState, type RefObject } from 'react'
import { AppState, FlatList, Text, View } from 'react-native'
import { useAppTheme } from '../ThemeProvider'
import { friendlyError, type UploadSource } from '../api'
import { canAuthorizeLocalFiles, hasLocalAccess, mutateLocal, openLocalStorage, requestLocalAccess } from '../localFiles'
import type { LocalEntry, LocalFolder, LocalOperation } from '../localFiles.types'
import { FileEntryTile } from './FileEntryTile'
import { spacing } from '../theme'
import { Field, GhostButton, IconButton, ModalPanel, Notice, PrimaryButton, Spinner } from './ui'

export function LocalFiles({ initialFolder, backRef, destination, onClose, onUpload, view, wide, onViewChange }: {
  initialFolder?: LocalFolder
  backRef: RefObject<(() => boolean) | null>
  view: 'grid' | 'list'
  wide: boolean
  onViewChange: (view: 'grid' | 'list') => void
  destination: string | null
  onClose: () => void
  onUpload: (sources: UploadSource[]) => void
}) {
  const { colors } = useAppTheme()
  const [path, setPath] = useState<LocalFolder[]>([])
  const [entries, setEntries] = useState<LocalEntry[]>([])
  const [checked, setChecked] = useState<Set<string>>(new Set())
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [permission, setPermission] = useState(hasLocalAccess)
  const [selecting, setSelecting] = useState(false)
  const [clipboard, setClipboard] = useState<{ operation: 'copy' | 'move'; source: string; name: string }>()
  const [dialog, setDialog] = useState<{ operation: 'mkdir' | 'rename' | 'trash'; item?: LocalEntry }>()
  const [name, setName] = useState('')
  const [working, setWorking] = useState(false)
  const active = useRef(0)
  const navigate = useCallback(async (next: LocalFolder[] | (() => Promise<LocalFolder | null>)) => {
    const request = ++active.current
    setLoading(true)
    setError('')
    try {
      const root = typeof next === 'function' ? await next() : null
      const folders = typeof next === 'function' ? root && [root] : next
      if (!folders) return
      const items = await folders.at(-1)?.load() ?? []
      if (request !== active.current) return
      setEntries(items.sort((left, right) =>
        Number('folder' in right) - Number('folder' in left) || left.name.localeCompare(right.name)))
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
  }, [])

  useEffect(() => {
    const open = setTimeout(() => {
      if (initialFolder) void navigate([initialFolder])
      else if (!canAuthorizeLocalFiles || permission) void navigate(openLocalStorage)
    }, 0)
    return () => {
      clearTimeout(open)
      active.current += 1
    }
  }, [initialFolder, navigate, permission])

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

  useImperativeHandle(backRef, () => () => {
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
  }, [navigate, path, selecting, working])

  const directory = path.at(-1)?.path
  const manage = permission && directory !== undefined
  const selected = checked.size === 1 ? entries.find((entry) => checked.has(entry.id)) : undefined
  const uploadSelection = entries.filter((entry) => checked.has(entry.id) && 'source' in entry)
  const busy = loading || working

  async function change(operation: LocalOperation, source: string | null, targetName: string | null) {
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
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 4, paddingHorizontal: spacing.md }}>
        <IconButton label="Servidor" icon="arrow-back-outline" disabled={working} onPress={onClose} />
        {!canAuthorizeLocalFiles && !initialFolder ? (
          <IconButton label="Escolher armazenamento" icon="folder-open-outline" disabled={busy}
            onPress={() => void navigate(openLocalStorage)} />
        ) : null}
        {canAuthorizeLocalFiles && !permission ? (
          <GhostButton title="Autorizar armazenamento" icon="lock-open-outline"
            onPress={() => void requestLocalAccess().then(() => setPermission(hasLocalAccess()))
              .catch(() => setError('Não foi possível abrir as configurações.'))} />
        ) : null}
        <IconButton label={view === 'grid' ? 'Ver em lista' : 'Ver em grade'}
          icon={view === 'grid' ? 'list-outline' : 'grid-outline'}
          onPress={() => onViewChange(view === 'grid' ? 'list' : 'grid')} />
        {manage ? <>
          <IconButton label={selecting ? 'Cancelar seleção' : 'Selecionar itens'} icon={selecting ? 'close' : 'checkbox-outline'}
            disabled={busy} onPress={() => { setSelecting(!selecting); setChecked(new Set()) }} />
          <IconButton label="Nova pasta" icon="folder-open-outline" disabled={busy}
            onPress={() => { setName(''); setDialog({ operation: 'mkdir' }) }} />
          {selected ? <>
            <IconButton label="Renomear" icon="pencil-outline" disabled={busy}
              onPress={() => { setName(selected.name); setDialog({ operation: 'rename', item: selected }) }} />
            <IconButton label="Copiar" icon="copy-outline" disabled={busy}
              onPress={() => {
                setClipboard({ operation: 'copy', source: selected.id, name: selected.name })
                setSelecting(false)
                setChecked(new Set())
              }} />
            <IconButton label="Mover" icon="arrow-forward-circle-outline" disabled={busy}
              onPress={() => {
                setClipboard({ operation: 'move', source: selected.id, name: selected.name })
                setSelecting(false)
                setChecked(new Set())
              }} />
            <IconButton label="Mover para a lixeira" icon="trash-outline" tone="danger" disabled={busy}
              onPress={() => setDialog({ operation: 'trash', item: selected })} />
          </> : null}
        </> : null}
        {path.length > 1 ? (
          <IconButton label="Pasta anterior" icon="arrow-up-outline" disabled={busy}
            onPress={() => { setSelecting(false); void navigate(path.slice(0, -1)) }} />
        ) : null}
      </View>
      {clipboard && manage ? (
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, paddingHorizontal: spacing.md }}>
          <GhostButton title={clipboard.operation === 'copy' ? 'Copiar nesta pasta' : 'Mover para esta pasta'}
            disabled={busy} onPress={() => void change(clipboard.operation, clipboard.source, clipboard.name)} />
          <GhostButton title="Cancelar destino" disabled={busy} onPress={() => setClipboard(undefined)} />
        </View>
      ) : null}
      {error ? <Notice text={error} tone="error"
        action={path.length === 0 && initialFolder ? <GhostButton title="Tentar acessar a pasta"
          onPress={() => void navigate([initialFolder])} /> : undefined} /> : null}
      {loading || working ? <Spinner label={working ? "Processando item…" : undefined} /> : null}
      {path.length > 0 ? (
        <Text numberOfLines={1} style={{ color: colors.muted, paddingHorizontal: 12 }}>
          {path.map((folder) => folder.name).join(' / ')}
        </Text>
      ) : null}
      <FlatList
        data={entries}
        key={`local-${view}-${wide}`}
        numColumns={view === 'grid' ? (wide ? 3 : 2) : 1}
        columnWrapperStyle={view === 'grid' ? { gap: 10, paddingTop: 8 } : undefined}
        contentContainerStyle={{ paddingHorizontal: spacing.md, paddingBottom: spacing.md }}
        keyExtractor={(entry) => entry.id}
        renderItem={({ item }) => {
          const directory = 'folder' in item
          const selected = checked.has(item.id)
          return <FileEntryTile
            item={{
              name: item.name,
              kind: directory ? 'directory' : 'file',
              size: directory ? 0 : item.size,
              hidden: false,
              modified_ms: null,
            }}
            view={view}
            wide={false}
            selecting={selecting || (!directory && destination !== null)}
            active={selected}
            isChecked={selected}
            testID={`local-item-${item.name}`}
            disabled={busy || (!directory && !manage && destination === null)}
            onLongPress={manage ? () => { setSelecting(true); setChecked(new Set([item.id])) } : undefined}
            onPress={() => {
              if (!selecting && 'folder' in item) {
                void navigate([...path, { name: item.name, load: item.folder, path: manage ? item.id : undefined }])
                return
              }
              setChecked((previous) => {
                const selection = new Set(previous)
                if (!selection.delete(item.id)) selection.add(item.id)
                return selection
              })
            }}
          />
        }}
      />
      {destination && uploadSelection.length > 0 ? (
        <PrimaryButton title={`Enviar ${uploadSelection.length} para ${destination}`} disabled={busy}
          onPress={() => {
            try {
              onUpload(uploadSelection.flatMap((entry) => 'source' in entry ? [entry.source()] : []))
            } catch (failure) {
              setError(friendlyError(failure, 'Não foi possível acessar os arquivos selecionados.'))
            }
          }} />
      ) : null}
      {dialog ? (
        <ModalPanel visible compact
          title={dialog.operation === 'trash' ? 'Mover para a lixeira?' : dialog.operation === 'mkdir' ? 'Nova pasta' : 'Renomear'}
          subtitle={dialog.operation === 'trash' ? dialog.item?.name : undefined}
          onClose={() => setDialog(undefined)}
          dismissible={!working}
          footer={<>
            <GhostButton title="Cancelar" disabled={working} onPress={() => setDialog(undefined)} />
            <PrimaryButton title={dialog.operation === 'trash' ? 'Confirmar' : 'Salvar'} loading={working}
              disabled={working || (dialog.operation !== 'trash' && !name.trim())}
              onPress={() => void change(dialog.operation, dialog.item?.id ?? null,
                dialog.operation === 'trash' ? null : name.trim())} />
          </>}
        >
          {dialog.operation === 'trash' ? (
            <Text style={{ color: colors.muted }}>O item será movido para a pasta .Cais-Lixeira.</Text>
          ) : <Field label="Nome" accessibilityLabel="Nome" value={name} onChangeText={setName} autoFocus maxLength={255} />}
        </ModalPanel>
      ) : null}
    </View>
  )
}
