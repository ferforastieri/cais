import { downloadServerFile, downloadSavedMessage } from '../download'
import { Ionicons } from '@expo/vector-icons'
import { Image } from 'expo-image'
import { useEffect, useMemo, useState, useRef } from 'react'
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
  apiUrl, authHeaders, getJson,
  sendJson,
  listTransferTargets,
  friendlyError,
  type TransferTarget,
  type AuthConfig,
} from '../api'
import {
  CheckboxMark,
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

import {
  rememberArchive,
  withoutRemoteCopies,
  timelinePair,
  watchOnline,
  localPage,
  ordered,
  type Photo,
} from '../timeline'
import { backupCycle, onSelection, observe, snapshot, type Item } from '../backup'
import { AppState, Platform } from 'react-native'
import { createVideoPlayer, useVideoPlayer, VideoView, type VideoThumbnail } from 'expo-video'
let thumbnailQueue = Promise.resolve()
function LocalFrame({ uri }: { uri: string }) {
  const [frame, set] = useState<VideoThumbnail>()
  useEffect(() => {
    if (Platform.OS === 'web') return
    let live = true
    let thumbnail: VideoThumbnail | undefined
    thumbnailQueue = thumbnailQueue
      .then(async () => {
        if (!live) return
        const player = createVideoPlayer(uri)
        try {
          const [image] = await player.generateThumbnailsAsync(0, { maxWidth: 240, maxHeight: 240 })
          if (live) {
            thumbnail = image
            set(image)
          } else image?.release()
        } finally {
          player.release()
        }
      })
      .catch(() => {
        /* A abertura continua disponível se o codec não gerar quadro. */
      })
    return () => {
      live = false
      thumbnail?.release()
    }
  }, [uri])
  if (Platform.OS === 'web')
    return (
      <video
        src={uri + '#t=0.1'}
        muted
        playsInline
        preload="metadata"
        style={{ width: '100%', height: '100%', objectFit: 'cover' }}
      />
    )
  return frame ? (
    <Image style={StyleSheet.absoluteFill} source={frame} />
  ) : (
    <Ionicons name="play-circle" size={30} />
  )
}
function LocalVideo({ uri }: { uri: string }) {
  const player = useVideoPlayer(uri)
  return <VideoView player={player} style={{ height: 320, width: '100%' }} nativeControls />
}
function LocalPicture({
  item,
  full = false,
  video = false,
}: {
  item: Item
  full?: boolean
  video?: boolean
}) {
  const [url, set] = useState(item.uri)
  useEffect(() => {
    let live = true
    let blobUrl = ''
    const assign = (blob: Blob) => {
      if (live) {
        blobUrl = URL.createObjectURL(blob)
        set(blobUrl)
      }
    }
    if (item.blob) assign(item.blob)
    else if (!item.uri && item.size && item.size <= 16 * 1024 * 1024)
      void (async () => {
        const src = await item.open()
        const chunks: BlobPart[] = []
        for (let i = 0; i < src.size && live; i += 1048576)
          chunks.push(await src.slice(i, Math.min(src.size, i + 1048576)))
        if (live) assign(new Blob(chunks))
      })().catch(() => set(undefined))
    return () => {
      live = false
      if (blobUrl) URL.revokeObjectURL(blobUrl)
    }
  }, [item])
  if (!url) return <Text>Prévia indisponível</Text>
  if (video) return full ? <LocalVideo uri={url} /> : <LocalFrame uri={url} />
  return (
    <Image
      style={StyleSheet.absoluteFill}
      cachePolicy="none"
      source={{ uri: url }}
      contentFit={full ? 'contain' : 'cover'}
    />
  )
}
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

function usePage<T extends { id: number; digest?: string; archived?: boolean }>(
  url: string,
  limit: number,
  toCursor: (row: T) => string,
  timeline?: AuthConfig,
  merge?: (remote: T[], local: Photo[]) => T[],
  includeArchived = false,
) {
  const [history, setHistory] = useState<string[]>([])
  const [data, setData] = useState<T[]>([])
  const [loading, busy] = useState(true)
  const [error, fail] = useState('')
  const [version, reload] = useState(0)
  const cursor = history.at(-1) ?? ''
  const epoch = useRef(0)
  const cache = useRef<import('../timeline').WindowCache>({})
  const [local, setLocal] = useState<Photo[]>([])
  const [revision, invalidate] = useState(0)
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    const schedule = () => {
      clearTimeout(timer)
      timer = setTimeout(() => invalidate((n) => n + 1), 250)
    }
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') schedule()
      else {
        epoch.current++
        cache.current = {}
        setLocal([])
      }
    })
    const clearLocal = () => {
      epoch.current++
      cache.current = {}
      setLocal([])
      schedule()
    }
    const detach = timeline ? onSelection(clearLocal) : undefined
    let started = timeline ? snapshot(timeline).running : false
    const unsubscribe = timeline
      ? observe(() => {
          const state = snapshot(timeline)
          if (state.errors.some((e) => /revogad|NotAllowed/i.test(e))) clearLocal()
          const running = state.running
          if (!running || !started) schedule()
          started = running
        })
      : undefined
    const stopOnline = watchOnline(schedule)
    return () => {
      clearTimeout(timer)
      detach?.()
      unsubscribe?.()
      sub.remove()
      stopOnline()
    }
  }, [timeline])
  useEffect(() => {
    setData([])
    setLocal([])
  }, [url, cursor, timeline])
  useEffect(() => {
    const controller = new AbortController()
    let retry = 2000
    let timer: ReturnType<typeof setTimeout>
    async function fetchPage() {
      const initial = timeline && backupCycle(timeline)
      const generation = epoch.current
      const stale = () => controller.signal.aborted || generation !== epoch.current
      const readLocal = (offline: boolean) =>
        timeline
          ? localPage(
              timeline,
              cursor,
              controller.signal,
              offline,
              cache.current,
              Platform.OS !== 'web' && snapshot(timeline).recent,
              includeArchived,
            )
          : Promise.resolve([])
      try {
        // A receipt can hide a local row only together with a newer server page.
        const localRows = readLocal(false).then((items) => {
          if (!stale() && cache.current.denied) {
            setLocal([])
            fail(cache.current.denied)
          }
          return items
        })
        const fetchRemote = () => getJson<T[]>(url + cursor.split('&local=')[0], controller.signal)
        const pair = await timelinePair(
          localRows,
          initial ? localRows.then(fetchRemote) : fetchRemote(),
          () => !!timeline && backupCycle(timeline) !== initial,
        )
        if (stale()) return
        if (!pair) {
          // Only a cycle boundary invalidates this read, never per-file progress.
          invalidate((n) => n + 1)
          return
        }
        setLocal(
          timeline ? withoutRemoteCopies(pair.items, pair.rows, cache.current.summary) : pair.items,
        )
        setData(pair.rows)
        fail(cache.current.denied ?? '')
        if (timeline) {
          void rememberArchive(timeline, pair.rows).catch(() => {
            if (!stale()) fail('Não foi possível salvar o estado para uso offline.')
          })
        }
      } catch (e) {
        if (stale()) return
        const offlineRows = await readLocal(true).catch(() => [])
        if (stale()) return
        setLocal(offlineRows)
        setData([])
        fail(friendlyError(e, 'Não foi possível carregar a biblioteca.'))
        timer = setTimeout(fetchPage, retry)
        retry = Math.min(60000, retry * 2)
      } finally {
        if (!controller.signal.aborted) busy(false)
      }
    }
    void fetchPage()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [url, cursor, version, revision, timeline, includeArchived])
  const refresh = () => {
    setHistory([])
    reload((v) => v + 1)
  }
  const combined = useMemo(() => (merge ? merge(data, local) : data), [data, local, merge])
  const last = combined.at(-1)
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
      {last && combined.length === limit ? (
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
  return { data: combined, controls, refresh, status, cursor }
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

function Preview({
  photo,
  close,
  change,
}: {
  photo: Photo
  close: () => void
  change?: () => Promise<void>
}) {
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState('')
  async function apply() {
    if (!change || saving) return
    setSaving(true)
    setFailure('')
    try {
      await change()
    } catch (e) {
      setFailure(friendlyError(e, 'Não foi possível alterar o arquivamento. Tente novamente.'))
    } finally {
      setSaving(false)
    }
  }
  const { colors } = useAppTheme()
  const [download, setDownload] = useState('')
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
          {change ? (
            <GhostButton
              title={photo.archived ? 'Desarquivar' : 'Arquivar'}
              icon={photo.archived ? 'arrow-undo-outline' : 'archive-outline'}
              onPress={() => void apply()}
              loading={saving}
            />
          ) : null}
          {failure ? <Notice text={failure} tone="error" /> : null}
          <GhostButton title="Baixar original" icon="download-outline" loading={download === 'Baixando…'}
            onPress={async () => {
              setDownload('Baixando…')
              try {
                const result = await downloadServerFile(apiUrl('/api/photos/' + photo.id + '/original'), authHeaders(), info.originalFileName || 'original')
                setDownload(downloadSavedMessage(result))
              } catch (e) {
                setDownload(friendlyError(e, 'Falha ao baixar o original.'))
              }
            }} />
          {download ? <Notice text={download} /> : null}
          {/\.(avi|wmv|bmp|tiff?)$/i.test(info.originalFileName ?? '') ?
            <Notice text="Se o aparelho não abrir a prévia, baixe o original e use um aplicativo compatível." /> : null}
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
        Quem tiver acesso poderá ver também as fotos e os vídeos adicionados depois.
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

function mergeTimeline(remote: Photo[], local: Photo[]) {
  return remote.concat(local).sort(ordered).slice(0, 100)
}
type Props = { section: 'photos' | 'albums'; config: AuthConfig }
function ArchiveToggle({ checked, toggle }: { checked: boolean; toggle: () => void }) {
  const { colors } = useAppTheme()
  return (
    <Pressable
      accessibilityRole="checkbox"
      onKeyDown={(event) => {
        if (Platform.OS !== 'web' || event.nativeEvent.key !== ' ') return
        event.preventDefault()
        if (!event.nativeEvent.repeat) toggle()
      }}
      accessibilityLabel="Mostrar arquivados"
      aria-checked={checked}
      accessibilityState={{ checked }}
      onPress={toggle}
      style={[styles.row, { minHeight: 36, gap: 5 }]}
    >
      <CheckboxMark checked={checked} />
      <Text style={{ color: colors.ink }}>Arquivados</Text>
    </Pressable>
  )
}
function ArchiveBadge() {
  return (
    <View
      style={{
        position: 'absolute',
        right: 4,
        bottom: 4,
        padding: 4,
        borderRadius: 6,
        backgroundColor: '#10233fcc',
      }}
    >
      <Ionicons name="archive" size={17} color="white" />
    </View>
  )
}
function Photos({
  album,
  back,
  config,
  includeArchived,
  toggleArchive,
}: { album?: Album; back: () => void; includeArchived: boolean; toggleArchive: () => void } & Pick<
  Props,
  'config'
>) {
  const { colors } = useAppTheme()
  const { width } = useWindowDimensions()
  const columns = Math.max(3, Math.floor((width - 30) / (width < 700 ? 88 : 142)))
  const page = usePage<Photo>(
    album
      ? '/api/albums/' + album.id + '/photos?'
      : includeArchived
        ? '/api/photos?include_archived=true&'
        : '/api/photos?',
    100,
    (p) =>
      'after=' +
      Math.max(1, p.id) +
      (album ? '' : '&taken=' + encodeURIComponent(p.taken) + (p.local ? '&local=' + p.id : '')),
    album ? undefined : config,
    album ? undefined : mergeTimeline,
    includeArchived,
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
  useEffect(() => {
    if (
      preview?.local &&
      !page.data.some(
        (row) => row.id === preview.id && row.local?.modified === preview.local?.modified,
      )
    )
      open(undefined)
  }, [preview, page.data])
  function choose(p: Photo) {
    if (p.local) return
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
    await sendJson('/api/albums/' + id + '/days', 'PUT', {
      days,
      ids,
      except,
      include_archived: includeArchived,
    })
    pick(false)
    clear()
    setNotice('Itens adicionados ao álbum.')
  }
  async function changeArchive(photo: Photo) {
    if (photo.local || photo.id <= 0 || (album && !album.mine)) return
    const archived = !photo.archived
    await sendJson('/api/photos/' + photo.id + '/archive', 'PUT', { archived })
    try {
      await rememberArchive(config, [{ digest: photo.digest, archived }])
      setNotice(archived ? 'Item arquivado.' : 'Item desarquivado.')
    } catch {
      setNotice('Alteração salva no servidor. Falha ao atualizar a cópia offline.')
    }
    open(undefined)
    clear()
    page.refresh()
  }
  const firstMonth = rows[0]?.month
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
      {album ? (
        <>
          <View style={styles.row}>
            <IconButton label="Voltar aos álbuns" icon="arrow-back" onPress={back} />
            <Text style={[styles.title, { color: colors.ink }]}>{album.title}</Text>
            {album.mine ? (
              <>
                <IconButton label="Adicionar fotos" icon="add" onPress={() => add(true)} />
                <IconButton
                  label="Compartilhar"
                  icon="people-outline"
                  onPress={() => share(true)}
                />
              </>
            ) : null}
          </View>
          <Text style={{ color: colors.muted }}>
            {album.owner} · {album.count} itens {album.description}
          </Text>
        </>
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
        ListHeaderComponent={album ? undefined : (
          <View style={[styles.row, { flexWrap: 'wrap', justifyContent: 'space-between' }]}>
            <Text accessibilityRole="header" style={[styles.month, { color: colors.ink, fontSize: width < 420 ? 17 : 21 }]}>
              {firstMonth ? firstMonth.charAt(0).toUpperCase() + firstMonth.slice(1) : 'Fotos'}
            </Text>
            <ArchiveToggle checked={includeArchived} toggle={toggleArchive} />
          </View>
        )}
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
                  : 'As fotos aparecem aqui quando o servidor encontra novas mídias.'
              }
            />
          )
        }
        ListFooterComponent={page.controls}
        renderItem={({ item: r, index }) => (
          <View>
            {index > 0 && r.month && !album ? (
              <Text accessibilityRole="header" style={[styles.month, { color: colors.ink, marginTop: 14 }]}>
                {r.month.charAt(0).toUpperCase() + r.month.slice(1)}
              </Text>
            ) : null}
            {r.day &&
            rows.some((row) => row.items.some((p) => !p.local && p.taken.startsWith(r.day!))) ? (
              <Pressable
                accessibilityRole="checkbox"
                aria-checked={days.includes(r.day)}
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
                <CheckboxMark checked={days.includes(r.day)} />
              </Pressable>
            ) : r.day ? (
              <Text style={{ color: colors.muted, paddingVertical: 12 }}>
                {weekday.format(new Date(r.day + 'T12:00:00'))}
              </Text>
            ) : null}
            <View style={{ flexDirection: 'row', marginBottom: 3 }}>
              {r.items.map((p) => {
                const checked =
                  !p.local && days.includes(p.taken.slice(0, 10))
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
                      accessibilityLabel={
                        'Abrir ' +
                        (p.video ? 'vídeo ' : 'foto ') +
                        p.id +
                        (p.archived ? ', arquivado' : '')
                      }
                      onPress={async () => {
                        if (selecting) return choose(p)
                        try {
                          await p.local?.validate?.()
                          open(p)
                        } catch {
                          setNotice('Álbum indisponível. Revise as permissões do Backup.')
                          page.refresh()
                        }
                      }}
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
                      {p.local ? (
                        <>
                          <LocalPicture item={p.local} video={p.video} />
                          <Text
                            style={{
                              position: 'absolute',
                              bottom: 4,
                              left: 4,
                              padding: 3,
                              color: 'white',
                              fontSize: 11,
                              backgroundColor: '#10233fcc',
                            }}
                          >
                            {p.video ? '▶ ' : ''}
                            {p.confirmed ? 'Salvo' : 'Local'}
                          </Text>
                        </>
                      ) : p.video ? (
                        <Ionicons name="play-circle" color={colors.accent} size={34} />
                      ) : (
                        <Picture id={p.id} />
                      )}
                      {p.archived ? <ArchiveBadge /> : null}
                    </Pressable>
                    {!album && !p.local ? (
                      <Pressable
                        accessibilityRole="checkbox"
                        accessibilityLabel={'Selecionar item ' + p.id}
                        aria-checked={checked}
                        accessibilityState={{ checked }}
                        onPress={() => choose(p)}
                        style={{ position: 'absolute', top: 0, left: 0, padding: 10 }}
                      >
                        <CheckboxMark checked={checked} backgroundColor={colors.panel} />
                      </Pressable>
                    ) : null}
                  </View>
                )
              })}
            </View>
          </View>
        )}
      />
      {preview?.local ? (
        <ModalPanel visible title={preview.local.name} onClose={() => open(undefined)}>
          <View style={{ height: 320 }}>
            <LocalPicture full video={preview.video} item={preview.local} />
          </View>
        </ModalPanel>
      ) : preview ? (
        <Preview
          photo={preview}
          close={() => open(undefined)}
          change={!album || album.mine ? () => changeArchive(preview) : undefined}
        />
      ) : null}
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

function PhotoSelection(props: { album: Album; done: () => void }) {
  const [include, setInclude] = useState(false)
  return (
    <SelectionPage
      key={String(include)}
      {...props}
      include={include}
      toggleArchive={() => setInclude(!include)}
    />
  )
}
function SelectionPage({
  album,
  done,
  include,
  toggleArchive,
}: {
  album: Album
  done: () => void
  include: boolean
  toggleArchive: () => void
}) {
  const { colors } = useAppTheme()
  const page = usePage<Photo>(
    include ? '/api/photos?include_archived=true&' : '/api/photos?',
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
      <View style={[styles.row, { flexWrap: 'wrap' }]}>
        <IconButton label="Voltar" icon="arrow-back" onPress={done} />
        <Text accessibilityRole="header" style={[styles.title, { color: colors.ink, fontSize: 18, minWidth: 136 }]}>
          Adicionar itens
        </Text>
        <ArchiveToggle checked={include} toggle={toggleArchive} />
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
            accessibilityLabel={'Escolher item ' + item.id + (item.archived ? ', arquivado' : '')}
            accessibilityRole="checkbox"
            aria-checked={ids.includes(item.id)}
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
            {item.archived ? <ArchiveBadge /> : null}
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
  const [include, setInclude] = useState(false)
  if (props.section === 'photos' || album)
    return (
      <Photos
        key={album ? 'album-' + album.id : String(include)}
        {...props}
        album={album}
        back={() => open(undefined)}
        includeArchived={include}
        toggleArchive={() => setInclude(!include)}
      />
    )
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
      <View style={{ position: 'absolute', right: 16, bottom: 16, borderRadius: 18, backgroundColor: colors.accent }}>
        <IconButton label="Criar álbum" icon="add" onPress={() => show(true)}
          color={colors.accentInk} />
      </View>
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
        contentContainerStyle={{ paddingBottom: 68 }}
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
  month: { fontSize: 21, fontFamily: fonts.bold, maxWidth: '100%' },
  title: { flex: 1, fontSize: 22, fontFamily: fonts.bold },
})
