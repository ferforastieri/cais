import { useEffect, useState } from 'react'
import { Text, View } from 'react-native'
import { entriesUrl, friendlyError, getJson, sendJson, type DirectoryPage, type RootSetting, type ManagedUser } from '../api'
import { useAppTheme } from '../ThemeProvider'
import { GhostButton, ModalPanel, Notice, PrimaryButton, Spinner } from './ui'

export type Folder = { root: string; path: string }
const label = (folder: Folder) => folder.root + '/' + folder.path

export function FolderAccess({ roots, value, change }: {
  roots: RootSetting[]
  value: Folder[]
  change: (folders: Folder[]) => void
}) {
  const { colors } = useAppTheme()
  const [folder, browse] = useState<Folder>()
  const [cursor, page] = useState<string | null>(null)
  const [listing, setListing] = useState<DirectoryPage>()
  const [error, fail] = useState('')
  function open(next?: Folder, token: string | null = null) {
    browse(next)
    page(token)
    setListing(undefined)
    fail('')
  }
  useEffect(() => {
    if (!folder) return
    const controller = new AbortController()
    getJson<DirectoryPage>(entriesUrl(folder.root, folder.path, { cursor, limit: 30 }) + '&directories_only=true', controller.signal)
      .then(data => { if (!controller.signal.aborted) setListing(data) })
      .catch(e => { if (!controller.signal.aborted) fail(friendlyError(e, 'Falha ao listar pastas.')) })
    return () => controller.abort()
  }, [folder, cursor])
  const dirs = listing?.entries
  return <View style={{ gap: 8 }}>
    <Text style={{ color: colors.ink, fontWeight: '600' }}>Arquivos do servidor</Text>
    <Text style={{ color: colors.muted }}>{value.length
      ? 'Acesso de leitura e escrita, incluindo subpastas.'
      : 'Só Fotos. Sem acesso a pastas do servidor.'}</Text>
    {value.map(item => <GhostButton key={label(item)} compact icon="remove-circle-outline"
      title={'Remover ' + label(item)} onPress={() => change(value.filter(f => f !== item))} />)}
    {!folder ? roots.length ? roots.map(r => <GhostButton key={r.name} compact icon="folder-open-outline"
      title={'Explorar ' + r.name} onPress={() => open({ root: r.name, path: '' })} />)
      : <Notice text="Nenhuma raiz disponível." /> : <>
      <Text selectable style={{ color: colors.ink }}>{label(folder)}</Text>
      <GhostButton compact title="Voltar" icon="arrow-back-outline"
        onPress={() => open(folder.path ? { ...folder, path: folder.path.split('/').slice(0, -1).join('/') } : undefined)} />
      {error ? <Notice tone="error" text={error} /> : !listing ? <Spinner /> : <>
        <GhostButton compact title={folder.path ? 'Permitir esta pasta' : 'Permitir toda a raiz'}
          icon="add-outline" disabled={value.some(f => label(f) === label(folder))}
          onPress={() => { change([...value, folder]); open() }} />
        {!dirs?.length ? <Text style={{ color: colors.muted }}>Sem subpastas nesta página.</Text> : null}
        {dirs?.map(e => <GhostButton key={e.name} compact icon="folder-outline" title={e.name}
          onPress={() => open({ root: folder.root, path: [folder.path, e.name].filter(Boolean).join('/') })} />)}
        {listing.next_cursor ? <GhostButton compact title="Próxima página" onPress={() => open(folder, listing.next_cursor)} /> : null}
        {cursor ? <GhostButton compact title="Primeira página" onPress={() => open({ ...folder })} /> : null}
      </>}
    </>}
  </View>
}

export function FolderDialog({ user, roots, close }: {
  user: ManagedUser; roots: RootSetting[]; close: (saved: boolean) => void
}) {
  const url = '/api/users/' + user.id + '/folders'
  const [folders, change] = useState<Folder[]>()
  const [busy, saving] = useState(false)
  const [error, fail] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    getJson<Folder[]>(url, controller.signal).then(change).catch(e => fail(friendlyError(e, 'Falha ao carregar permissões.')))
    return () => controller.abort()
  }, [url])
  async function save() {
    if (!folders || busy) return
    saving(true)
    fail('')
    try {
      await sendJson(url, 'PUT', folders)
      close(true)
    } catch (e) {
      fail(friendlyError(e, 'Falha ao salvar permissões.'))
      saving(false)
    }
  }
  return <ModalPanel visible compact title={'Pastas de ' + user.username} onClose={() => { if (!busy) close(false) }}
    footer={<PrimaryButton compact title="Salvar permissões" loading={busy} disabled={!folders || busy} onPress={() => void save()} />}>
    {error ? <Notice tone="error" text={error} /> : null}
    {folders ? <View pointerEvents={busy ? 'none' : 'auto'}><FolderAccess roots={roots} value={folders} change={change} /></View> : !error ? <Spinner /> : null}
  </ModalPanel>
}
