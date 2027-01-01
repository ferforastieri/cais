import { BackupEntry } from '../components/Backup'
import { Ionicons } from '@expo/vector-icons'
import { Image } from 'expo-image'
import { useEffect, useMemo, useState } from 'react'
import {
  BackHandler,
  FlatList,
  Pressable,
  Text,
  TextInput,
  View,
  StyleSheet,
  useWindowDimensions,
} from 'react-native'
import {
  getJson,
  sendJson,
  listTransferTargets,
  friendlyError,
  type TransferTarget,
  type AuthConfig,
} from '../api'
import {
  Field,
  GhostButton,
  IconButton,
  ModalPanel,
  Notice,
  PrimaryButton,
  Spinner,
  EmptyState,
} from '../components/ui'
import { useAuthedResource } from '../components/PreviewModal'
import { VideoPreview } from '../components/VideoPreview'
import { useAppTheme } from '../ThemeProvider'
import { fonts } from '../theme'

type Photo = { id: number; taken: string; video: boolean }
type Album = {
  id: number
  title: string
  owner: string
  mine: boolean
  cover: number | null
  count: number
  description?: string
  readers: number[]
}
type Details = {
  originalFileName: string
  description?: string
  city?: string
  country?: string
  latitude?: number
  longitude?: number
  timeZone?: string
  model?: string
  size: number
  dateSource?: string
}
type Row = { month?: string; day?: string; items: Photo[] }
const month = new Intl.DateTimeFormat('pt-BR', { month: 'long', year: 'numeric' })
const weekday = new Intl.DateTimeFormat('pt-BR', {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
})
const toggle = <T,>(arr: T[], id: T) =>
  arr.includes(id) ? arr.filter((v) => v !== id) : arr.concat(id)

function usePage<T extends { id: number }>(
  url: string,
  limit: number,
  toCursor: (row: T) => string,
) {
  const [history, setHistory] = useState<string[]>([])
  const [data, setData] = useState<T[]>([])
  const [loading, busy] = useState(true)
  const [error, fail] = useState('')
  const [version, reload] = useState(0)
  const cursor = history.at(-1) ?? ''
  useEffect(() => {
    const controller = new AbortController()
    busy(true)
    fail('')
    setData([])
    getJson<T[]>(url + cursor, controller.signal)
      .then((rows) => {
        if (!controller.signal.aborted) setData(rows)
      })
      .catch((e) => {
        if (!controller.signal.aborted)
          fail(friendlyError(e, 'Não foi possível carregar a biblioteca.'))
      })
      .finally(() => {
        if (!controller.signal.aborted) busy(false)
      })
    return () => controller.abort()
  }, [url, cursor, version])
  const refresh = () => {
    setHistory([])
    reload((v) => v + 1)
  }
  const last = data.at(-1)
  const controls = (
    <View style={styles.row}>
      {history.length ? (
        <GhostButton
          compact
          icon="chevron-back"
          title="Anterior"
          onPress={() => setHistory(history.slice(0, -1))}
        />
      ) : null}
      {last && data.length === limit ? (
        <GhostButton
          compact
          title="Próxima página"
          icon="chevron-forward"
          onPress={() => setHistory([...history, toCursor(last)])}
        />
      ) : null}
    </View>
  )
  const status = loading ? (
    <Spinner label="Carregando…" />
  ) : error ? (
    <Notice
      text={error}
      tone="error"
      action={<GhostButton title="Tentar novamente" onPress={refresh} />}
    />
  ) : null
  return { data, controls, refresh, status, cursor }
}

function Picture({ id, full = false }: { id: number; full?: boolean }) {
  const { colors } = useAppTheme()
  const resource = useAuthedResource(
    '/api/photos/' + id + (full ? '/original' : '/thumbnail'),
    true,
  )
  const [failed, setFailed] = useState(false)
  if (resource.loading) return <View style={[styles.fill, { backgroundColor: colors.panel2 }]} />
  if (resource.error || failed)
    return full ? (
      <Notice tone="error" text="Prévia indisponível. Verifique o formato ou a montagem." />
    ) : (
      <Ionicons
        accessibilityLabel="Miniatura indisponível"
        name="image-outline"
        size={26}
        color={colors.muted}
      />
    )
  return (
    <Image
      style={StyleSheet.absoluteFill}
      source={{ uri: resource.uri, headers: resource.headers }}
      contentFit={full ? 'contain' : 'cover'}
      cachePolicy="none"
      onError={() => setFailed(true)}
    />
  )
}

function Preview({ photo, close }: { photo: Photo; close: () => void }) {
  const { colors } = useAppTheme()
  const [info, setInfo] = useState<Details>()
  const [error, fail] = useState('')
  useEffect(() => {
    const c = new AbortController()
    getJson<Details>('/api/photos/' + photo.id + '/details', c.signal)
      .then(setInfo)
      .catch(() => fail('Arquivo indisponível ou acesso revogado.'))
    return () => c.abort()
  }, [photo.id])
  return (
    <ModalPanel visible wide title={info?.originalFileName ?? 'Detalhes'} onClose={close}>
      {error ? (
        <Notice tone="error" text={error} />
      ) : !info ? (
        <Spinner />
      ) : (
        <View testID="photo-details" style={{ gap: 10 }}>
          {photo.video ? (
            <VideoPreview path={'/api/photos/' + photo.id + '/original'} size={info.size} />
          ) : (
            <View
              style={[
                styles.center,
                { height: 320, backgroundColor: colors.panel2, borderRadius: 12 },
              ]}
            >
              <Picture full id={photo.id} />
            </View>
          )}
          <Text style={{ color: colors.ink, fontFamily: fonts.bold }}>
            {photo.taken.slice(0, 10).split('-').reverse().join('/')} · {photo.taken.slice(11)}{' '}
            {info.timeZone ?? '· fuso desconhecido'}
          </Text>
          <Text style={{ color: colors.muted }}>
            {[
              info.dateSource,
              info.model,
              info.city,
              info.country,
              info.latitude != null && info.longitude != null
                ? [info.latitude, info.longitude].join(', ')
                : null,
            ]
              .filter(Boolean)
              .join(' · ') || 'Sem localização registrada'}
          </Text>
          {info.description ? <Text style={{ color: colors.ink }}>{info.description}</Text> : null}
        </View>
      )}
    </ModalPanel>
  )
}

function AlbumPicker({
  close,
  save,
}: {
  close: () => void
  save: (album: number) => Promise<void>
}) {
  const page = usePage<Album>(
    '/api/albums?scope=mine',
    50,
    (a) => '&title=' + encodeURIComponent(a.title) + '&after=' + a.id,
  )
  const [title, setTitle] = useState('')
  const [error, fail] = useState('')
  const [busy, setBusy] = useState(false)
  async function add(id?: number) {
    setBusy(true)
    try {
      const album = id ?? (await sendJson<{ id: number }>('/api/albums', 'POST', { title })).id
      if (!id) {
        setTitle('')
        page.refresh()
      }
      await save(album)
    } catch (e) {
      fail(friendlyError(e, 'Não foi possível adicionar os itens.'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <ModalPanel visible title="Adicionar ao álbum" onClose={close} dismissible={!busy}>
      <Field label="Novo álbum" value={title} onChangeText={setTitle} placeholder="Título" />
      <PrimaryButton
        title="Criar e adicionar"
        loading={busy}
        disabled={!title.trim()}
        onPress={() => void add()}
      />
      {error ? <Notice text={error} tone="error" /> : null}
      {page.status}
      {page.data.map((a) => (
        <GhostButton
          key={a.id}
          disabled={busy}
          icon="albums-outline"
          title={a.title}
          onPress={() => void add(a.id)}
        />
      ))}
      {page.controls}
    </ModalPanel>
  )
}

function Sharing({
  album,
  config,
  close,
}: {
  album: Album
  config: AuthConfig
  close: () => void
}) {
  const { colors } = useAppTheme()
  const [users, setUsers] = useState<TransferTarget[]>()
  const [readers, setReaders] = useState(album.readers ?? [])
  const [busy, setBusy] = useState(false)
  const [error, fail] = useState('')
  useEffect(() => {
    listTransferTargets(config)
      .then((u) => setUsers(u.filter((t) => !t.current)))
      .catch(() => fail('Não foi possível consultar as contas.'))
  }, [config])
  async function grant(id: number) {
    setBusy(true)
    fail('')
    try {
      await sendJson(
        '/api/albums/' + album.id + '/readers/' + id,
        readers.includes(id) ? 'DELETE' : 'PUT',
      )
      setReaders(toggle(readers, id))
    } catch (e) {
      fail(friendlyError(e, 'Falha ao alterar o acesso.'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <ModalPanel visible title="Compartilhar álbum" onClose={close} dismissible={!busy}>
      <Text style={{ color: colors.muted }}>
        Você gerencia a leitura deste álbum no Cais, inclusive de novos itens. Revogações no Immich
        não se propagam.
      </Text>
      {error ? <Notice text={error} tone="error" /> : null}
      {!users && !error ? <Spinner /> : null}
      {users?.length === 0 ? <Notice text="Nenhuma outra conta disponível." /> : null}
      {users?.map((u) => (
        <View key={u.id} style={styles.row}>
          <Text style={{ flex: 1, color: colors.ink }}>{u.username}</Text>
          <GhostButton
            title={readers.includes(u.id) ? 'Revogar' : 'Conceder leitura'}
            disabled={busy}
            onPress={() => void grant(u.id)}
          />
        </View>
      ))}
    </ModalPanel>
  )
}

type Props = { section: 'photos' | 'albums'; config: AuthConfig; onSettings: () => void }
function Photos({
  album,
  back,
  config,
  onSettings,
}: { album?: Album; back: () => void } & Pick<Props, 'config' | 'onSettings'>) {
  const { colors } = useAppTheme()
  const { width } = useWindowDimensions()
  const columns = Math.max(3, Math.floor((width - 30) / (width < 700 ? 88 : 142)))
  const page = usePage<Photo>(
    album ? '/api/albums/' + album.id + '/photos?' : '/api/photos?',
    100,
    (p) => 'after=' + p.id + (album ? '' : '&taken=' + encodeURIComponent(p.taken)),
  )
  const [individual, setIndividual] = useState<Photo[]>([])
  const [excluded, setExcluded] = useState<Photo[]>([])
  const ids = individual.map((p) => p.id)
  const except = excluded.map((p) => p.id)
  const [days, setDays] = useState<string[]>([])
  const [preview, open] = useState<Photo>()
  const [picker, pick] = useState(false)
  const [sharing, share] = useState(false)
  const [adding, add] = useState(false)
  const [notice, setNotice] = useState('')
  const selecting = !!(ids.length || days.length)
  function clear() {
    setDays([])
    setIndividual([])
    setExcluded([])
  }
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (selecting) {
        clear()
        return true
      }
      if (adding) {
        add(false)
        return true
      }
      if (album) {
        back()
        return true
      }
      return false
    })
    return () => sub.remove()
  }, [selecting, album, adding, back])
  const rows = useMemo(() => {
    const list: Row[] = []
    let prev = ''
    for (const p of page.data) {
      const d = p.taken.slice(0, 10)
      let row = list.at(-1)
      if (!row || (!album && prev !== d) || row.items.length === columns) {
        const date = new Date(d + 'T12:00:00')
        row = {
          month: prev.slice(0, 7) !== d.slice(0, 7) ? month.format(date) : undefined,
          day: prev !== d && !album ? d : undefined,
          items: [],
        }
        list.push(row)
      }
      row.items.push(p)
      prev = d
    }
    return list
  }, [page.data, columns, album])
  function choose(p: Photo) {
    const group = days.includes(p.taken.slice(0, 10))
    const list = group ? except : ids
    if (ids.length + except.length >= 500 && !list.includes(p.id)) {
      setNotice('Adicione os itens selecionados antes de selecionar mais.')
      return
    }
    const change = (previous: Photo[]) =>
      list.includes(p.id) ? previous.filter((row) => row.id !== p.id) : [...previous, p]
    if (group) setExcluded(change)
    else setIndividual(change)
  }
  async function save(id: number) {
    await sendJson('/api/albums/' + id + '/days', 'PUT', { days, ids, except })
    pick(false)
    clear()
    setNotice('Itens adicionados ao álbum.')
  }
  if (adding && album)
    return (
      <PhotoSelection
        album={album}
        done={() => {
          add(false)
          page.refresh()
        }}
      />
    )
  return (
    <View style={styles.fill} testID={album ? 'album-detail' : 'photos-screen'}>
      <View style={styles.row}>
        {album ? <IconButton label="Voltar aos álbuns" icon="arrow-back" onPress={back} /> : null}
        <Text style={[styles.title, { color: colors.ink }]} numberOfLines={1}>
          {album?.title ?? 'Fotos'}
        </Text>
        {album?.mine ? (
          <>
            <IconButton label="Adicionar fotos" icon="add" onPress={() => add(true)} />
            <IconButton label="Compartilhar" icon="people-outline" onPress={() => share(true)} />
          </>
        ) : null}
        {!album ? <BackupEntry config={config} compact /> : null}
        <IconButton label="Atualizar biblioteca" icon="refresh-outline" onPress={page.refresh} />
      </View>
      {album ? (
        <Text style={{ color: colors.muted }}>
          {album.owner} · {album.count} itens {album.description}
        </Text>
      ) : null}
      {selecting ? (
        <View testID="photo-selection" style={styles.row}>
          <IconButton label="Limpar seleção" icon="close" onPress={clear} />
          <Text style={{ flex: 1, color: colors.ink }}>
            {days.length ? days.length + ' dia(s) ' : ''}
            {ids.length ? ' + ' + ids.length : ''}
            {except.length ? ' − ' + except.length : ''}
          </Text>
          <GhostButton
            compact
            icon="albums-outline"
            title="Adicionar ao álbum"
            tone="accent"
            onPress={() => pick(true)}
          />
        </View>
      ) : null}
      {notice ? (
        <Notice
          text={notice}
          action={<IconButton label="Dispensar" icon="close" onPress={() => setNotice('')} />}
        />
      ) : null}
      {page.status}
      <FlatList
        key={page.cursor}
        data={rows}
        windowSize={4}
        initialNumToRender={6}
        maxToRenderPerBatch={4}
        keyExtractor={(r) => String(r.items[0]!.id)}
        ListEmptyComponent={
          page.status ? undefined : (
            <EmptyState
              icon="images-outline"
              title={
                page.cursor ? 'Fim da página' : album ? 'Álbum vazio' : 'Nenhuma foto ou vídeo'
              }
              description={
                album
                  ? 'Os itens adicionados aparecem aqui.'
                  : 'Use uma origem privada em Configurações para indexar o HD.'
              }
              action={
                !album ? (
                  <GhostButton title="Configurar biblioteca" onPress={onSettings} />
                ) : undefined
              }
            />
          )
        }
        ListFooterComponent={page.controls}
        renderItem={({ item: r }) => (
          <View>
            {r.month && !album ? (
              <Text
                style={{
                  fontSize: 21,
                  fontFamily: fonts.bold,
                  color: colors.ink,
                  marginTop: 14,
                }}
              >
                {r.month.charAt(0).toUpperCase() + r.month.slice(1)}
              </Text>
            ) : null}
            {r.day ? (
              <Pressable
                accessibilityRole="checkbox"
                accessibilityState={{ checked: days.includes(r.day) }}
                accessibilityLabel={'Selecionar dia ' + r.day}
                onPress={() => {
                  const d = r.day!
                  if (days.length >= 366 && !days.includes(d)) {
                    setNotice('Adicione os dias ao álbum antes de selecionar mais.')
                    return
                  }
                  setDays(toggle(days, d))
                  setIndividual(individual.filter((p) => !p.taken.startsWith(d)))
                  setExcluded(excluded.filter((p) => !p.taken.startsWith(d)))
                }}
                style={[styles.row, { height: 46 }]}
              >
                <Text style={{ color: colors.muted, flex: 1, fontFamily: fonts.semiBold }}>
                  {weekday.format(new Date(r.day + 'T12:00:00'))}
                </Text>
                <Ionicons
                  name={days.includes(r.day) ? 'checkmark-circle' : 'checkmark-circle-outline'}
                  size={23}
                  color={days.includes(r.day) ? colors.accent : colors.muted}
                />
              </Pressable>
            ) : null}
            <View style={{ flexDirection: 'row', marginBottom: 3 }}>
              {r.items.map((p) => {
                const checked = days.includes(p.taken.slice(0, 10))
                  ? !except.includes(p.id)
                  : ids.includes(p.id)
                return (
                  <View
                    key={p.id}
                    style={{
                      width: (100 / columns + '%') as `${number}%`,
                      aspectRatio: 1,
                      paddingHorizontal: 1.5,
                    }}
                  >
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={'Abrir ' + (p.video ? 'vídeo ' : 'foto ') + p.id}
                      onPress={() => (selecting ? choose(p) : open(p))}
                      onLongPress={album ? undefined : () => choose(p)}
                      style={[
                        styles.center,
                        {
                          flex: 1,
                          backgroundColor: colors.panel2,
                          borderRadius: 5,
                          margin: checked ? 5 : 0,
                        },
                      ]}
                    >
                      {p.video ? (
                        <Ionicons name="play-circle" color={colors.accent} size={34} />
                      ) : (
                        <Picture id={p.id} />
                      )}
                    </Pressable>
                    {!album ? (
                      <Pressable
                        accessibilityRole="checkbox"
                        accessibilityLabel={'Selecionar item ' + p.id}
                        accessibilityState={{ checked }}
                        onPress={() => choose(p)}
                        style={{ position: 'absolute', top: 0, left: 0, padding: 7 }}
                      >
                        <Ionicons
                          name={checked ? 'checkmark-circle' : 'ellipse-outline'}
                          size={20}
                          color="white"
                          style={{
                            backgroundColor: checked ? '#1668c9' : '#0a162652',
                            borderRadius: 11,
                          }}
                        />
                      </Pressable>
                    ) : null}
                  </View>
                )
              })}
            </View>
          </View>
        )}
      />
      {preview ? <Preview photo={preview} close={() => open(undefined)} /> : null}
      {picker ? <AlbumPicker close={() => pick(false)} save={save} /> : null}
      {sharing && album ? (
        <Sharing
          album={album}
          config={config}
          close={() => {
            share(false)
            back()
          }}
        />
      ) : null}
    </View>
  )
}

function PhotoSelection({ album, done }: { album: Album; done: () => void }) {
  const { colors } = useAppTheme()
  const page = usePage<Photo>(
    '/api/photos?',
    100,
    (p) => 'after=' + p.id + '&taken=' + encodeURIComponent(p.taken),
  )
  const [ids, setIds] = useState<number[]>([])
  const [error, fail] = useState('')
  const [busy, setBusy] = useState(false)
  async function add() {
    setBusy(true)
    try {
      await sendJson('/api/albums/' + album.id + '/photos', 'PUT', ids)
      done()
    } catch (e) {
      fail(friendlyError(e, 'Falha ao adicionar fotos.'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <View style={styles.fill}>
      <View style={styles.row}>
        <IconButton label="Voltar" icon="arrow-back" onPress={done} />
        <Text style={[styles.title, { color: colors.ink }]}>Adicionar itens</Text>
      </View>
      {page.status}
      {error ? <Notice tone="error" text={error} /> : null}
      <FlatList
        data={page.data}
        numColumns={4}
        keyExtractor={(p) => String(p.id)}
        ListFooterComponent={page.controls}
        renderItem={({ item }) => (
          <Pressable
            accessibilityLabel={'Escolher item ' + item.id}
            accessibilityRole="checkbox"
            accessibilityState={{ checked: ids.includes(item.id) }}
            disabled={ids.length >= 500 && !ids.includes(item.id)}
            onPress={() => setIds(toggle(ids, item.id))}
            style={[
              styles.center,
              {
                width: '25%',
                aspectRatio: 1,
                borderWidth: 4,
                borderColor: ids.includes(item.id) ? colors.accent : colors.panel,
                backgroundColor: colors.panel2,
              },
            ]}
          >
            {item.video ? (
              <Ionicons name="play-circle" size={26} color={colors.accent} />
            ) : (
              <Picture id={item.id} />
            )}
          </Pressable>
        )}
      />
      <PrimaryButton
        loading={busy}
        disabled={!ids.length}
        title={'Adicionar (' + ids.length + ')'}
        onPress={() => void add()}
      />
    </View>
  )
}

export function Library(props: Props) {
  const [album, open] = useState<Album>()
  const [version, reload] = useState(0)
  if (props.section === 'photos' || album)
    return <Photos {...props} album={album} back={() => open(undefined)} />
  return <Albums key={version} open={open} refresh={() => reload((n) => n + 1)} />
}
function Albums({ open, refresh }: { open: (a: Album) => void; refresh: () => void }) {
  const { colors } = useAppTheme()
  const [scope, filter] = useState('all')
  const [q, search] = useState('')
  const [term, apply] = useState('')
  const [grid, layout] = useState(false)
  const [desc, sort] = useState(false)
  const [create, show] = useState(false)
  const [title, setTitle] = useState('')
  const [error, fail] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => apply(q), 220)
    return () => clearTimeout(timer)
  }, [q])
  async function save() {
    setBusy(true)
    try {
      await sendJson('/api/albums', 'POST', { title })
      refresh()
    } catch (e) {
      fail(friendlyError(e, 'Não foi possível criar o álbum.'))
    } finally {
      setBusy(false)
    }
  }
  const url = '/api/albums?scope=' + scope + '&desc=' + desc + '&q=' + encodeURIComponent(term)
  return (
    <View style={styles.fill} testID="albums-screen">
      <View style={styles.row}>
        <Text style={[styles.title, { color: colors.ink }]}>Álbuns</Text>
        <IconButton label="Criar álbum" icon="add" onPress={() => show(true)} />
      </View>
      <View
        style={[
          styles.row,
          { backgroundColor: colors.panel2, borderRadius: 20, paddingHorizontal: 12, height: 40 },
        ]}
      >
        <Ionicons name="search-outline" size={20} color={colors.muted} />
        <TextInput
          style={{ flex: 1, color: colors.ink, fontFamily: fonts.regular }}
          value={q}
          onChangeText={search}
          placeholderTextColor={colors.muted}
          placeholder="Pesquisar álbuns"
          accessibilityLabel="Pesquisar álbuns"
        />
      </View>
      <View style={[styles.row, { flexWrap: 'wrap', gap: 4 }]}>
        {Object.entries({ all: 'Todos', shared: 'Compartilhado comigo', mine: 'Meus Álbuns' }).map(
          ([id, label]) => (
            <Pressable
              key={id}
              accessibilityRole="button"
              accessibilityState={{ selected: scope === id }}
              onPress={() => filter(id)}
              style={{
                paddingHorizontal: 8,
                paddingVertical: 10,
                borderRadius: 20,
                backgroundColor: scope === id ? colors.accentSoft : colors.panel2,
              }}
            >
              <Text
                style={{
                  fontSize: 11,
                  fontFamily: fonts.semiBold,
                  color: scope === id ? colors.accent : colors.ink,
                }}
              >
                {label}
              </Text>
            </Pressable>
          ),
        )}
      </View>
      <View style={styles.row}>
        <GhostButton
          compact
          title="Título"
          icon={desc ? 'arrow-down' : 'arrow-up'}
          onPress={() => sort(!desc)}
        />
        <View style={{ flex: 1 }} />
        <IconButton
          icon={grid ? 'list-outline' : 'grid-outline'}
          label={grid ? 'Ver em lista' : 'Ver em grade'}
          onPress={() => layout(!grid)}
        />
      </View>
      <AlbumList key={url} url={url} grid={grid} open={open} />
      {create ? (
        <ModalPanel visible title="Criar álbum" onClose={() => show(false)}>
          <Field label="Título" value={title} onChangeText={setTitle} autoFocus />
          {error ? <Notice tone="error" text={error} /> : null}
          <PrimaryButton
            loading={busy}
            title="Criar"
            disabled={!title.trim()}
            onPress={() => void save()}
          />
        </ModalPanel>
      ) : null}
    </View>
  )
}
function AlbumList({ url, grid, open }: { url: string; grid: boolean; open: (a: Album) => void }) {
  const { colors } = useAppTheme()
  const { width } = useWindowDimensions()
  const columns = grid ? Math.max(2, Math.floor(width / 240)) : 1
  const page = usePage<Album>(
    url,
    50,
    (a) => '&title=' + encodeURIComponent(a.title) + '&after=' + a.id,
  )
  return (
    <>
      {page.status}
      <FlatList
        testID={grid ? 'album-grid' : 'album-list'}
        key={columns}
        data={page.data}
        numColumns={columns}
        keyExtractor={(a) => String(a.id)}
        windowSize={4}
        ListFooterComponent={page.controls}
        ListEmptyComponent={
          page.status ? undefined : (
            <EmptyState
              icon="albums-outline"
              title="Nenhum álbum encontrado"
              description="Crie um álbum ou altere os filtros."
            />
          )
        }
        renderItem={({ item: a }) => (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={'Abrir álbum ' + a.title}
            onPress={() => open(a)}
            style={{
              width: (100 / columns + '%') as `${number}%`,
              flexDirection: grid ? 'column' : 'row',
              alignItems: grid ? 'stretch' : 'center',
              gap: 12,
              padding: 6,
            }}
          >
            <View
              style={[
                styles.center,
                {
                  aspectRatio: 1,
                  width: grid ? '100%' : 76,
                  borderRadius: 14,
                  backgroundColor: colors.panel2,
                },
              ]}
            >
              {a.cover ? (
                <Picture id={a.cover} />
              ) : (
                <Ionicons name="albums-outline" size={26} color={colors.muted} />
              )}
            </View>
            <View style={{ flexShrink: 1, gap: 5 }}>
              <Text
                numberOfLines={1}
                style={{ color: colors.ink, fontSize: 16, fontFamily: fonts.semiBold }}
              >
                {a.title}
              </Text>
              <Text numberOfLines={1} style={{ color: colors.muted, fontSize: 12 }}>
                {a.count} {a.count === 1 ? 'item' : 'itens'} · {a.mine ? 'Seu' : a.owner}
              </Text>
            </View>
          </Pressable>
        )}
      />
    </>
  )
}
const styles = StyleSheet.create({
  fill: { flex: 1, minHeight: 0, padding: 12, gap: 9 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  center: { alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  title: { flex: 1, fontSize: 22, fontFamily: fonts.bold },
})
