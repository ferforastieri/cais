import { Ionicons } from '@expo/vector-icons'
import { useAudioPlayer } from 'expo-audio'
import * as Clipboard from 'expo-clipboard'
import { Directory, File, Paths } from 'expo-file-system'
import { Image } from 'expo-image'
import * as Sharing from 'expo-sharing'
import { VideoPreview } from './VideoPreview'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
  Alert,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native'
import {
  ApiFailure,
  apiUrl,
  authHeaders,
  fileProbeUrl,
  fileUrl,
  fileWindowUrl,
  formatSize,
  friendlyError,
  getJson,
  mediaKind,
  rawUrl,
  saveText,
  serverFetch,
  uploadFile,
  type Entry,
  type SavedFile,
  type TextContent,
} from '../api'
import { downloadServerFileTo, shareServerFile } from '../download'
import { displayEntryName, isLargeText, isTextLike } from '../fileMeta'
import { extractDocxText, isWordDocument, wordUploadSource } from '../docx'
import { useAppTheme } from '../ThemeProvider'
import { control, radii, spacing, fonts, type AppColors } from '../theme'
import { EmbedFrame } from './EmbedFrame'
import type { DownloadFeedback, DownloadFileAction } from '../types'
import { DownloadStatus, GhostButton, IconButton, ModalPanel, Notice, PrimaryButton, Spinner } from './ui'
import { CaisPdf, isNativePdfAvailable, type RenderedPdfPage } from '../../modules/cais-transfer'

const drafts = new Map<string, string>()

function keyFor(root: string, path: string): string {
  return `${root}:${path}`
}

export function useAuthedResource(relativePath: string, active: boolean) {
  const [state, setState] = useState<{
    uri: string
    headers?: Record<string, string>
    loading: boolean
    error: string | null
  }>(() =>
    Platform.OS === 'web'
      ? { uri: '', loading: true, error: null }
      : { uri: apiUrl(relativePath), headers: authHeaders(), loading: false, error: null },
  )

  useEffect(() => {
    if (!active) return
    if (Platform.OS !== 'web') {
      setState({ uri: apiUrl(relativePath), headers: authHeaders(), loading: false, error: null })
      return
    }
    let cancelled = false
    let objectUrl = ''
    const controller = new AbortController()
    setState({ uri: '', loading: true, error: null })
    serverFetch(apiUrl(relativePath), { headers: authHeaders(), signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error('não foi possível abrir o arquivo agora')
        const blob = await response.blob()
        if (cancelled) return
        objectUrl = URL.createObjectURL(blob)
        setState({ uri: objectUrl, loading: false, error: null })
      })
      .catch((error) => {
        if (!cancelled) {
          setState({ uri: '', loading: false, error: friendlyError(error, 'falha ao abrir o arquivo') })
        }
      })
    return () => {
      cancelled = true
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [active, relativePath])

  return state
}

export type PreviewTarget = {
  root: string
  path: string
  entry: Entry
}

export function PreviewModal({
  target,
  onClose,
  onSaved,
  onDownloadFile,
  downloadFeedback,
}: {
  onDownloadFile: DownloadFileAction
  downloadFeedback?: DownloadFeedback
  target: PreviewTarget | null
  onClose: () => void
  onSaved: (entryPath: string, saved: SavedFile) => void
}) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const [closing, setClosing] = useState(false)
  const [dirtyState, setDirtyState] = useState<{ dirty: boolean; value: string; discard: () => void } | null>(null)

  useEffect(() => {
    setClosing(false)
  }, [target])

  function requestClose(discardDraft = false) {
    if (!target) return
    if (dirtyState?.dirty && !closing) {
      setClosing(true)
      return
    }
    if (discardDraft) {
      drafts.delete(keyFor(target.root, target.path))
    }
    setDirtyState(null)
    onClose()
  }

  if (!target) return null

  return (
    <ModalPanel
      visible
      wide
      title={displayEntryName(target.entry)}
      subtitle={`${target.root}:${target.path} · ${formatSize(target.entry.size)}`}
      onClose={() => requestClose(false)}
      headerActions={
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
          {Platform.OS !== 'ios' ? (
            <IconButton
              icon="download-outline"
              label={downloadFeedback?.tone === 'error' ? 'Tentar baixar novamente' : 'Baixar'}
              disabled={downloadFeedback?.tone === 'progress'}
              tone="accent"
              onPress={() => void onDownloadFile(target.root, target.path, target.entry.name, target.entry.size)}
            />
          ) : null}
          <IconButton
            icon="share-social-outline"
            label="Compartilhar"
            tone="accent"
            onPress={() => {
              void shareServerFile(
                apiUrl(rawUrl(target.root, target.path)),
                authHeaders(),
                target.entry.name,
              )
                .then((result) => {
                  if (result.canceled) return
                })
                .catch((error) => {
                  Alert.alert(
                    'Não foi possível compartilhar',
                    friendlyError(error, 'falha ao compartilhar o arquivo'),
                  )
                })
            }}
          />
        </View>
      }
      footer={
        closing ? (
          <View style={styles.dirtyFooter}>
            <Text style={styles.dirtyText}>
              Há alterações não salvas. O que deseja fazer?
            </Text>
            <GhostButton title="Continuar editando" onPress={() => setClosing(false)} />
            <GhostButton
              title="Manter rascunho e sair"
              tone="accent"
              onPress={() => {
                if (dirtyState?.value) drafts.set(keyFor(target.root, target.path), dirtyState.value)
                setClosing(false)
                onClose()
              }}
            />
            <GhostButton
              title="Descartar e sair"
              tone="danger"
              onPress={() => requestClose(true)}
            />
          </View>
        ) : undefined
      }
    >
      <DownloadStatus feedback={downloadFeedback} />
      <PreviewBody
        target={target}
        onDirty={(dirty, value, discard) => setDirtyState({ dirty, value, discard })}
        onSaved={(saved) => onSaved(target.path, saved)}
      />
    </ModalPanel>
  )
}

function PreviewBody({
  target,
  onDirty,
  onSaved,
}: {
  target: PreviewTarget
  onDirty: (dirty: boolean, value: string, discard: () => void) => void
  onSaved: (saved: SavedFile) => void
}) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const kind = mediaKind('', target.entry.name)
  const word = isWordDocument(target.entry.name)
  const [probe, setProbe] = useState<TextContent | null>(null)
  const [loading, setLoading] = useState(true)
  const [failure, setFailure] = useState<string | null>(null)

  const resourcePath = rawUrl(target.root, target.path)
  const resource = useAuthedResource(resourcePath, kind === 'image' || kind === 'audio')

  useEffect(() => {
    if (kind !== 'other' || word) {
      setLoading(false)
      return
    }
    let active = true
    if (!isTextLike(target.entry.name)) {
      setLoading(false)
      setFailure(null)
      return
    }
    setLoading(true)
    setFailure(null)
    getJson<TextContent>(fileProbeUrl(target.root, target.path))
      .then((payload) => {
        if (active) setProbe(payload)
      })
      .catch((error) => {
        if (active) setFailure(friendlyError(error, 'falha ao abrir o arquivo'))
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [kind, target.entry.name, target.path, target.root, word])

  if (loading) return <Spinner label="Abrindo arquivo…" />
  if (failure) return <Notice text={failure} tone="error" icon="alert-circle-outline" />
  if (kind === 'image') {
    if (resource.loading) return <Spinner label="Carregando imagem…" />
    if (resource.error) return <Notice text={resource.error} tone="error" />
    return (
      <View style={styles.mediaBox}>
        <Image
          source={{ uri: resource.uri, headers: resource.headers }}
          style={styles.image}
          contentFit="contain"
          onError={() =>
            setFailure(
              'Não foi possível abrir a imagem. Verifique a conexão e o Token do Cloudflare Access.',
            )
          }
        />
      </View>
    )
  }
  if (kind === 'video') {
    return <VideoPreview key={resourcePath} path={resourcePath} size={target.entry.size} />
  }
  if (kind === 'audio') {
    if (resource.loading) return <Spinner label="Carregando áudio…" />
    if (resource.error) return <Notice text={resource.error} tone="error" />
    return <AudioPreview uri={resource.uri} headers={resource.headers} title={target.entry.name} />
  }
  if (kind === 'pdf') {
    return <PdfPreview root={target.root} path={target.path} name={target.entry.name} />
  }
  if (word) {
    return (
      <WordEditor
        root={target.root}
        path={target.path}
        name={target.entry.name}
        onDirty={onDirty}
        onSaved={onSaved}
      />
    )
  }
  if (kind === 'other' && !isTextLike(target.entry.name)) {
    return <GenericPreview root={target.root} path={target.path} name={target.entry.name} />
  }
  if (!probe) return null
  if (probe.binary) {
    return (
      <Notice
        text={`Arquivo binário (${probe.mime || 'tipo desconhecido'}). Use Baixar para abrir em outro app.`}
        icon="document-attach-outline"
      />
    )
  }
  if (isLargeText(probe)) {
    return <LargeTextViewer root={target.root} path={target.path} probe={probe} />
  }
  return (
    <TextEditor
      root={target.root}
      path={target.path}
      probe={probe}
      onDirty={onDirty}
      onSaved={onSaved}
    />
  )
}

function AudioPreview({
  uri,
  headers,
  title,
}: {
  uri: string
  headers?: Record<string, string>
  title: string
}) {
  const { colors } = useAppTheme()
  const player = useAudioPlayer({ uri, headers })
  return (
    <View style={{ alignItems: 'center', gap: 14, padding: 24 }}>
      <Ionicons name="musical-notes-outline" size={44} color={colors.accent} />
      <Text style={{ color: colors.ink, fontFamily: fonts.bold, textAlign: 'center' }}>{title}</Text>
      <PrimaryButton title="Tocar áudio" icon="play-outline" onPress={() => player.play()} />
      <GhostButton title="Pausar" icon="pause-outline" onPress={() => player.pause()} />
    </View>
  )
}

function PdfPreview({ root, path, name }: { root: string; path: string; name: string }) {
  const { colors } = useAppTheme()
  const [state, setState] = useState<{
    mode: 'loading' | 'web' | 'pages' | 'external' | 'error'
    webUri?: string
    pages?: RenderedPdfPage[]
    pageCount?: number
    localUri?: string
    error?: string
  }>({ mode: 'loading' })

  useEffect(() => {
    let active = true
    let objectUrl = ''
    if (Platform.OS === 'web') {
      serverFetch(apiUrl(rawUrl(root, path)), { headers: authHeaders() })
        .then(async (response) => {
          if (!response.ok) throw new Error('não foi possível abrir o PDF agora')
          const blob = await response.blob()
          if (!active) return
          objectUrl = URL.createObjectURL(new Blob([blob], { type: 'application/pdf' }))
          setState({ mode: 'web', webUri: objectUrl })
        })
        .catch((error) => {
          if (active) {
            setState({ mode: 'error', error: friendlyError(error, 'falha ao abrir PDF') })
          }
        })
      return () => {
        active = false
        if (objectUrl) URL.revokeObjectURL(objectUrl)
      }
    }

    const dir = new Directory(Paths.cache, 'pdf-preview')
    dir.create({ intermediates: true, idempotent: true })
    const dest = new File(dir, `${Date.now()}-${name}`)
    downloadServerFileTo(apiUrl(rawUrl(root, path)), authHeaders(), dest)
      .then(async (file) => {
        if (!active) return
        if (Platform.OS === 'android' && isNativePdfAvailable) {
          try {
            const rendered = await CaisPdf.renderPdf(file.uri, 50)
            if (!active) return
            if (rendered && rendered.pages.length > 0) {
              setState({
                mode: 'pages',
                pages: rendered.pages,
                pageCount: rendered.pageCount,
                localUri: file.uri,
              })
            } else {
              setState({ mode: 'error', error: 'Não foi possível renderizar este PDF.' })
            }
          } catch (error) {
            if (active) {
              setState({
                mode: 'error',
                error: friendlyError(error, 'Não foi possível visualizar o PDF dentro do app.'),
              })
            }
          }
          return
        }
        setState({ mode: 'external', localUri: file.uri })
      })
      .catch((error) => {
        if (active) {
          setState({ mode: 'error', error: friendlyError(error, 'falha ao baixar PDF') })
        }
      })
    return () => {
      active = false
    }
  }, [name, path, root])

  if (state.mode === 'loading') return <Spinner label="Carregando PDF…" />
  if (state.mode === 'error') {
    return <Notice text={state.error ?? 'Não foi possível abrir o PDF.'} tone="error" />
  }
  if (state.mode === 'web' && state.webUri) {
    return (
      <View style={{ minHeight: 460 }}>
        <EmbedFrame uri={state.webUri} title={name} />
      </View>
    )
  }
  if (state.mode === 'pages' && state.pages) {
    return (
      <View testID="pdf-pages" style={{ gap: 10 }}>
        <ScrollView
          style={{ maxHeight: 560 }}
          contentContainerStyle={{ gap: 12, paddingBottom: 4 }}
          nestedScrollEnabled
        >
          {state.pages.map((page, index) => (
            <View
              key={page.uri}
              style={{
                borderWidth: 1,
                borderColor: colors.line,
                borderRadius: radii.md,
                overflow: 'hidden',
                backgroundColor: '#ffffff',
              }}
            >
              <Image
                source={{ uri: page.uri }}
                style={{ width: '100%', aspectRatio: page.width / Math.max(1, page.height) }}
                contentFit="contain"
              />
              <Text
                style={{
                  color: colors.muted,
                  fontSize: 11.5,
                  textAlign: 'center',
                  paddingVertical: 6,
                }}
              >
                Página {index + 1}
              </Text>
            </View>
          ))}
        </ScrollView>
        {state.pageCount && state.pageCount > state.pages.length ? (
          <Notice
            tone="warning"
            icon="information-circle-outline"
            text={`Mostrando as primeiras ${state.pages.length} de ${state.pageCount} páginas para manter o app leve.`}
          />
        ) : null}
      </View>
    )
  }
  if (state.localUri) {
    return (
      <View style={{ minHeight: 460 }}>
        <EmbedFrame uri={state.localUri} title={name} />
      </View>
    )
  }
  return null
}

function GenericPreview({ root, path, name }: { root: string; path: string; name: string }) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)

  async function openOnDevice() {
    if (busy) return
    setBusy(true)
    setFailure(null)
    try {
      const directory = new Directory(Paths.cache, 'file-preview')
      directory.create({ intermediates: true, idempotent: true })
      const safeName = name.replace(/[^\w.\-]+/g, '_').slice(-120) || 'arquivo'
      const destination = new File(directory, `${Date.now()}-${safeName}`)
      const file = await downloadServerFileTo(apiUrl(rawUrl(root, path)), authHeaders(), destination)
      let previewed = false
      try {
        if (await File.canPreview(file)) {
          await File.preview(file, { title: name })
          previewed = true
        }
      } catch {
        previewed = false
      }
      if (!previewed) {
        if (await Sharing.isAvailableAsync()) {
          await Sharing.shareAsync(file.uri, { dialogTitle: name })
        } else {
          setFailure('Não há visualizador disponível neste aparelho.')
        }
      }
    } catch (error) {
      setFailure(friendlyError(error, 'não foi possível abrir o arquivo'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <View style={{ alignItems: 'center', gap: 12, paddingVertical: 20 }}>
      <View style={[styles.mediaBox, { minHeight: 140, width: '100%' }]}>
        <Ionicons name="document-attach-outline" size={48} color={colors.accent} />
      </View>
      <Text style={{ color: colors.ink, fontFamily: fonts.bold, textAlign: 'center' }}>
        {displayEntryName({ name })}
      </Text>
      <Text style={{ color: colors.muted, fontSize: 12.5, textAlign: 'center' }}>
        {Platform.OS === 'web'
          ? 'Use Baixar para abrir este tipo de arquivo no aplicativo padrão do computador.'
          : 'Baixe e abra este arquivo no visualizador ou em outro app do aparelho.'}
      </Text>
      {Platform.OS !== 'web' ? (
        <PrimaryButton
          title={busy ? 'Abrindo…' : 'Abrir no aparelho'}
          icon="open-outline"
          onPress={() => void openOnDevice()}
          loading={busy}
        />
      ) : null}
      {failure ? <Notice text={failure} tone="error" /> : null}
    </View>
  )
}

function WordEditor({
  root,
  path,
  name,
  onDirty,
  onSaved,
}: {
  root: string
  path: string
  name: string
  onDirty: (dirty: boolean, value: string, discard: () => void) => void
  onSaved: (saved: SavedFile) => void
}) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const [value, setValue] = useState('')
  const [original, setOriginal] = useState('')
  const [size, setSize] = useState(0)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const draft = drafts.get(keyFor(root, path))

  const load = useCallback(async () => {
    setLoading(true)
    setFailure(null)
    try {
      let buffer: ArrayBuffer
      if (Platform.OS === 'web') {
        const response = await serverFetch(apiUrl(rawUrl(root, path)), { headers: authHeaders() })
        if (!response.ok) throw new Error('não foi possível abrir o documento agora')
        buffer = await response.arrayBuffer()
      } else {
        const directory = new Directory(Paths.cache, 'word-preview')
        directory.create({ intermediates: true, idempotent: true })
        const safeName = name.replace(/[^\w.\-]+/g, '_').slice(-120) || 'documento.docx'
        const destination = new File(directory, `${Date.now()}-${safeName}`)
        const file = await downloadServerFileTo(apiUrl(rawUrl(root, path)), authHeaders(), destination)
        buffer = await file.arrayBuffer()
      }
      const bytes = new Uint8Array(buffer)
      const extracted = extractDocxText(bytes)
      const initial = drafts.get(keyFor(root, path)) ?? extracted
      setValue(initial)
      setOriginal(extracted)
      setSize(bytes.byteLength)
    } catch (error) {
      setFailure(friendlyError(error, 'Não foi possível abrir o documento do Word.'))
    } finally {
      setLoading(false)
    }
  }, [name, path, root])

  useEffect(() => {
    void load()
  }, [load])

  const onDirtyRef = useRef(onDirty)
  onDirtyRef.current = onDirty
  useEffect(() => {
    onDirtyRef.current(value !== original, value, () => setValue(original))
  }, [original, value])

  async function save() {
    if (saving || value === original) return
    setSaving(true)
    setFailure(null)
    try {
      const source = wordUploadSource(name, value)
      const saved = await uploadFile(root, path, source, 'overwrite', () => undefined)
      setOriginal(value)
      setSize(saved.size ?? source.size)
      drafts.delete(keyFor(root, path))
      onSaved({
        path,
        size: saved.size ?? source.size,
        hash: '',
        total_lines: Math.max(1, value.split('\n').length),
        modified_ms: saved.modified_ms ?? Date.now(),
      })
    } catch (error) {
      setFailure(friendlyError(error, 'Não foi possível salvar o documento do Word.'))
    } finally {
      setSaving(false)
    }
  }

  if (loading) return <Spinner label="Abrindo documento do Word…" />
  if (!value && failure) return <Notice text={failure} tone="error" />
  const dirty = value !== original

  return (
    <View style={{ gap: 10 }}>
      <View style={styles.editorMeta}>
        <Text style={styles.metaText}>
          DOCX · {Math.max(1, value.split('\n').length)} linhas · {formatSize(size)} · editável
        </Text>
      </View>
      <TextInput
        value={value}
        onChangeText={setValue}
        editable
        multiline
        autoCapitalize="sentences"
        style={[
          styles.editorInput,
          { borderColor: colors.line, color: colors.ink, backgroundColor: colors.panel2 },
        ]}
      />
      {failure ? <Notice text={failure} tone="error" /> : null}
      <View style={styles.editorActions}>
        <GhostButton title="Descartar" onPress={() => setValue(original)} disabled={!dirty || saving} />
        <GhostButton title="Recarregar" icon="refresh-outline" onPress={() => void load()} disabled={saving} />
        <PrimaryButton
          title={saving ? 'Salvando…' : dirty ? 'Salvar' : 'Salvo'}
          icon="save-outline"
          onPress={() => void save()}
          disabled={!dirty || saving}
          loading={saving}
          compact
        />
      </View>
      <Text style={styles.hintText}>
        O documento é salvo como DOCX novo com o texto editado.
      </Text>
    </View>
  )
}

function LargeTextViewer({ root, path, probe }: { root: string; path: string; probe: TextContent }) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const [content, setContent] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [endLine, setEndLine] = useState(0)

  useEffect(() => {
    let active = true
    setLoading(true)
    getJson<TextContent>(fileWindowUrl(root, path, 1, 400))
      .then((payload) => {
        if (!active) return
        setContent(payload.content ?? '')
        setEndLine(payload.end_line)
        setError(null)
      })
      .catch((failure) => {
        if (active) setError(friendlyError(failure, 'falha ao ler o arquivo'))
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [path, root])

  const loadMore = useCallback(async () => {
    setLoading(true)
    try {
      const payload = await getJson<TextContent>(fileWindowUrl(root, path, endLine + 1, 400))
      setContent((previous) => `${previous}\n${payload.content ?? ''}`)
      setEndLine(payload.end_line)
    } catch (failure) {
      setError(friendlyError(failure, 'falha ao continuar a leitura'))
    } finally {
      setLoading(false)
    }
  }, [endLine, path, root])

  return (
    <View style={{ gap: 10 }}>
      <Notice
        tone="warning"
        icon="information-circle-outline"
        text={`Arquivo grande (${formatSize(probe.size)}): leitura somente leitura em janelas para não travar a interface.`}
      />
      {error ? <Notice text={error} tone="error" /> : null}
      <ScrollView style={[styles.readerBox, { borderColor: colors.line }]} nestedScrollEnabled>
        <Text selectable style={[styles.readerText, { color: colors.ink }]}>
          {content || (loading ? 'Carregando…' : '(vazio)')}
        </Text>
      </ScrollView>
      {endLine < probe.total_lines ? (
        <PrimaryButton
          title={loading ? 'Carregando…' : `Carregar mais linhas (${endLine}/${probe.total_lines})`}
          onPress={() => void loadMore()}
          loading={loading}
        />
      ) : null}
    </View>
  )
}

function TextEditor({
  root,
  path,
  probe,
  onDirty,
  onSaved,
}: {
  root: string
  path: string
  probe: TextContent
  onDirty: (dirty: boolean, value: string, discard: () => void) => void
  onSaved: (saved: SavedFile) => void
}) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const [file, setFile] = useState<TextContent | null>(null)
  const [value, setValue] = useState('')
  const [original, setOriginal] = useState('')
  const [hash, setHash] = useState(probe.hash ?? '')
  const [loading, setLoading] = useState(true)
  const [failure, setFailure] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [conflict, setConflict] = useState<string | null>(null)
  const [partialConflict, setPartialConflict] = useState(false)
  const [copied, setCopied] = useState(false)
  const draft = drafts.get(keyFor(root, path))

  const load = useCallback(async () => {
    setLoading(true)
    setFailure(null)
    try {
      const full = await getJson<TextContent>(fileUrl(root, path))
      setFile(full)
      const initial = drafts.get(keyFor(root, path)) ?? full.content ?? ''
      setValue(initial)
      setOriginal(full.content ?? '')
      setHash(full.hash ?? '')
    } catch (error) {
      setFailure(friendlyError(error, 'falha ao abrir o arquivo'))
    } finally {
      setLoading(false)
    }
  }, [path, root])

  useEffect(() => {
    void load()
  }, [load])

  const onDirtyRef = useRef(onDirty)
  onDirtyRef.current = onDirty
  useEffect(() => {
    onDirtyRef.current(value !== original, value, () => {
      setValue(original)
      setConflict(null)
      setPartialConflict(false)
    })
  }, [original, value])

  async function save(allowPartial = false) {
    if (!file || saving || !dirty || !editable) return
    setSaving(true)
    setFailure(null)
    setConflict(null)
    setPartialConflict(false)
    try {
      const saved = await saveText(root, path, hash, value, allowPartial)
      setHash(saved.hash)
      setOriginal(value)
      setFile((prev) =>
        prev
          ? {
              ...prev,
              hash: saved.hash,
              size: saved.size,
              total_lines: saved.total_lines,
              truncated: false,
            }
          : prev,
      )
      drafts.delete(keyFor(root, path))
      onSaved(saved)
    } catch (error) {
      if (error instanceof ApiFailure && error.status === 409) {
        if (error.code === 'conteudo_parcial') {
          setPartialConflict(true)
        } else {
          const current = error.payload.current_hash
          setConflict(typeof current === 'string' ? current : '')
        }
      } else {
        setFailure(friendlyError(error, 'falha ao salvar'))
      }
    } finally {
      setSaving(false)
    }
  }

  if (loading) return <Spinner label="Carregando texto…" />
  if (!file && failure) return <Notice text={failure} tone="error" />
  if (!file) return null
  const dirty = value !== original
  const editable = file.editable && !file.truncated && !file.binary

  return (
    <View style={{ gap: 10 }}>
      <View style={styles.editorMeta}>
        <Text style={styles.metaText}>
          {file.encoding.toUpperCase()} · {file.total_lines} linhas · {formatSize(file.size)}
          {editable ? ' · editável' : ' · somente leitura'}
        </Text>
        {hash ? (
          <GhostButton
            icon={copied ? 'checkmark-outline' : 'copy-outline'}
            title={copied ? 'Hash copiado' : `Hash ${hash.slice(0, 10)}…`}
            compact
            tone="accent"
            onPress={() => {
              void Clipboard.setStringAsync(hash)
              setCopied(true)
              setTimeout(() => setCopied(false), 1500)
            }}
          />
        ) : null}
      </View>
      {file.warnings.map((warning, index) => (
        <Notice key={index} text={warning} tone="warning" icon="warning-outline" />
      ))}
      {!editable ? (
        <Notice
          tone="warning"
          icon="lock-closed-outline"
          text="Este arquivo não pode ser editado aqui (binário, grande ou truncado)."
        />
      ) : null}
      <TextInput
        value={value}
        onChangeText={setValue}
        editable={editable}
        multiline
        autoCapitalize="none"
        autoCorrect={false}
        spellCheck={false}
        style={[styles.editorInput, { borderColor: colors.line, color: colors.ink, backgroundColor: colors.panel2 }]}
      />
      {failure ? <Notice text={failure} tone="error" /> : null}
      {conflict !== null ? (
        <Notice
          tone="warning"
          icon="git-compare-outline"
          text={`O arquivo mudou no servidor. Hash atual: ${conflict || 'desconhecido'}. Recarregue antes de salvar.`}
          action={<GhostButton title="Recarregar" tone="accent" onPress={() => void load()} />}
        />
      ) : null}
      {partialConflict ? (
        <Notice
          tone="warning"
          icon="cut-outline"
          text="O texto enviado parece ser um trecho do arquivo atual. Confirme para salvar mesmo assim (o restante será removido)."
          action={<GhostButton title="Salvar parcial" tone="danger" onPress={() => void save(true)} />}
        />
      ) : null}
      {editable ? (
        <View style={styles.editorActions}>
          <GhostButton title="Descartar" onPress={() => setValue(original)} disabled={!dirty || saving} />
          <GhostButton title="Recarregar" icon="refresh-outline" onPress={() => void load()} disabled={saving} />
          <PrimaryButton
            title={saving ? 'Salvando…' : dirty ? 'Salvar' : 'Salvo'}
            icon="save-outline"
            onPress={() => void save()}
            disabled={!dirty || saving}
            loading={saving}
            compact
          />
        </View>
      ) : null}
      <Text style={styles.hintText}>
        {draft !== undefined && value === draft && dirty ? 'Rascunho restaurado da sessão anterior.' : 'Ctrl+S não é necessário: use Salvar.'}
      </Text>
    </View>
  )
}

function makeStyles(colors: AppColors) {
  return StyleSheet.create({
    dirtyFooter: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, alignItems: 'center', width: '100%' },
    dirtyText: { color: colors.ink, fontSize: 13, fontFamily: fonts.bold, width: '100%' },
    mediaBox: { alignItems: 'center', justifyContent: 'center', minHeight: 320, borderRadius: 12, overflow: 'hidden' },
    image: { width: '100%', height: 460, borderRadius: 12 },
    readerBox: { maxHeight: 440, borderWidth: 1, borderRadius: radii.md, padding: 12, backgroundColor: colors.panel2 },
    readerText: { fontFamily: 'monospace', fontSize: 12.5, lineHeight: 19 },
    editorMeta: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
    metaText: { color: colors.muted, fontSize: 12 },
    editorInput: {
      minHeight: 360,
      borderWidth: 1,
      borderRadius: control.radius,
      padding: 12,
      fontFamily: 'monospace',
      fontSize: 13,
      lineHeight: 20,
      textAlignVertical: 'top',
    },
    editorActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, alignItems: 'center', justifyContent: 'flex-end' },
    hintText: { color: colors.faint, fontSize: 11.5 },
  })
}
