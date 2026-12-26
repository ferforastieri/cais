import { useEffect, useMemo, useState } from 'react'
import { Ionicons } from '@expo/vector-icons'
import { Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native'
import {
  friendlyError,
  getJson,
  mediaKind,
  recentEntriesUrl,
  type DirectoryPage,
  type Entry,
  type RootInfo,
} from '../api'
import { FileThumb } from '../components/FileBrowser'
import { PreviewModal, type PreviewTarget } from '../components/PreviewModal'
import { EmptyState, GhostButton, IconButton, Notice, PrimaryButton, Spinner } from '../components/ui'
import { displayEntryName, joinPath, safeDisplayName } from '../fileMeta'
import { formatBytes } from '../format'
import { radii, spacing, fonts, type AppColors } from '../theme'
import { useAppTheme } from '../ThemeProvider'
import type { Device, OutboxJob, ShareFile } from '../types'
import { SendPanel } from './SendScreen'

type RecentFile = {
  root: string
  path: string
  entry: Entry
  readOnly: boolean
}

type DirRef = {
  root: string
  path: string
  readOnly: boolean
  modified: number
}

type Props = {
  roots: RootInfo[]
  rootsReady: boolean
  devices: Device[]
  jobs: OutboxJob[]
  draftFiles: ShareFile[]
  targetId: string | null
  picking: boolean
  sending: boolean
  sendError: string | null
  desktop: boolean
  onSelectTarget: (id: string) => void
  onPickFiles: () => void
  onRemoveFile: (id: string) => void
  onSend: () => void
  onCancelJob: (id: string) => void
  onOpenFiles: () => void
  onOpenProfile: () => void
}

function modifiedOf(entry: Entry): number {
  return entry.modified_ms ?? 0
}

function isVisibleName(entry: Entry): boolean {
  return !entry.hidden && !entry.name.startsWith('.')
}

function recentDay(ms: number | null): string {
  if (!ms) return 'sem data'
  const now = new Date()
  const when = new Date(ms)
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const whenStart = new Date(when.getFullYear(), when.getMonth(), when.getDate()).getTime()
  const days = Math.round((todayStart - whenStart) / 86_400_000)
  if (days === 0) return 'Hoje'
  if (days === 1) return 'Ontem'
  if (days > 1 && days < 7) return `Há ${days} dias`
  return when.toLocaleDateString('pt-BR', { day: '2-digit', month: 'short' })
}

/**
 * Reúne os arquivos modificados mais recentemente nas raízes e em até duas
 * camadas de pastas. A varredura é curta e usa a listagem por modificação do
 * servidor, sem varrer a árvore inteira.
 */
async function loadRecentFiles(roots: RootInfo[], signal: AbortSignal): Promise<RecentFile[]> {
  const files: RecentFile[] = []
  const seen = new Set<string>()
  let rootReads = 0

  function addEntries(root: string, readOnly: boolean, basePath: string, entries: Entry[]) {
    for (const entry of entries) {
      if (!isVisibleName(entry)) continue
      const path = joinPath(basePath, entry.name)
      if (entry.kind !== 'file') continue
      const key = `${root}:${path}`
      if (seen.has(key)) continue
      seen.add(key)
      files.push({ root, path, entry, readOnly })
    }
  }

  function directoriesOf(
    root: string,
    readOnly: boolean,
    basePath: string,
    entries: Entry[],
  ): DirRef[] {
    return entries
      .filter((entry) => entry.kind === 'directory' && isVisibleName(entry))
      .map((entry) => ({
        root,
        path: joinPath(basePath, entry.name),
        readOnly,
        modified: modifiedOf(entry),
      }))
  }

  async function readDirectories(dirs: DirRef[]) {
    const pages = await Promise.allSettled(
      dirs.map((dir) =>
        getJson<DirectoryPage>(recentEntriesUrl(dir.root, dir.path, 16)).then((page) => ({
          dir,
          page,
        })),
      ),
    )
    const nextDirs: DirRef[] = []
    for (const result of pages) {
      if (result.status !== 'fulfilled' || signal.aborted) continue
      const { dir, page } = result.value
      addEntries(dir.root, dir.readOnly, dir.path, page.entries)
      nextDirs.push(...directoriesOf(dir.root, dir.readOnly, dir.path, page.entries))
    }
    return nextDirs
  }

  const rootPages = await Promise.allSettled(
    roots.map((root) =>
      getJson<DirectoryPage>(recentEntriesUrl(root.name, '', 40)).then((page) => ({ root, page })),
    ),
  )
  if (signal.aborted) return []

  let firstLevelDirs: DirRef[] = []
  for (const result of rootPages) {
    if (result.status !== 'fulfilled') continue
    rootReads += 1
    const { root, page } = result.value
    const readOnly = page.read_only || root.read_only
    addEntries(root.name, readOnly, '', page.entries)
    firstLevelDirs.push(...directoriesOf(root.name, readOnly, '', page.entries))
  }
  if (roots.length > 0 && rootReads === 0) {
    throw new Error('não foi possível listar os arquivos recentes')
  }

  const levelOne = await readDirectories(
    firstLevelDirs.sort((left, right) => right.modified - left.modified).slice(0, 8),
  )
  if (!signal.aborted && levelOne.length > 0) {
    await readDirectories(
      levelOne.sort((left, right) => right.modified - left.modified).slice(0, 2),
    )
  }

  return files
    .sort((left, right) => modifiedOf(right.entry) - modifiedOf(left.entry))
    .slice(0, 8)
}

export function HomeScreen({
  roots,
  rootsReady,
  devices,
  jobs,
  draftFiles,
  targetId,
  picking,
  sending,
  sendError,
  desktop,
  onSelectTarget,
  onPickFiles,
  onRemoveFile,
  onSend,
  onCancelJob,
  onOpenFiles,
  onOpenProfile,
}: Props) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const { width } = useWindowDimensions()
  const rootsKey = roots.map((root) => root.name).join('|')
  const [recent, setRecent] = useState<RecentFile[] | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [reload, setReload] = useState(0)
  const [preview, setPreview] = useState<PreviewTarget | null>(null)

  useEffect(() => {
    if (!rootsReady) return
    if (roots.length === 0) {
      setRecent([])
      setLoading(false)
      setError(null)
      return
    }
    const controller = new AbortController()
    let active = true
    setLoading(true)
    setError(null)
    void loadRecentFiles(roots, controller.signal)
      .then((items) => {
        if (!active) return
        setRecent(items)
      })
      .catch((failure) => {
        if (!active) return
        setError(friendlyError(failure, 'Não foi possível carregar os arquivos recentes.'))
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
      controller.abort()
    }
    // rootsKey representa a lista atual de raízes; reload força nova consulta.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rootsKey, rootsReady, reload])

  const homeMaxWidth = 1120
  const bodyInnerWidth = Math.max(260, width - (desktop ? 26 * 2 : 20))
  const desktopContentWidth = Math.min(bodyInnerWidth, homeMaxWidth)
  const mobileContentWidth = Math.max(240, bodyInnerWidth - 12 * 2)
  const sendWidth = desktop
    ? Math.min(384, Math.max(300, Math.round(desktopContentWidth * 0.34)))
    : mobileContentWidth
  const recentWidth = desktop
    ? desktopContentWidth - sendWidth - 16
    : mobileContentWidth
  const tileWidth = (recentWidth - 12) / 2
  const tileAspect = width >= 700 ? 1.62 : 1.04

  const panelStyle = [styles.stateCard, { backgroundColor: colors.panel + 'f2', borderColor: colors.line }]

  return (
    <View style={styles.root}>
      <ScrollView
        contentContainerStyle={[styles.content, desktop && styles.contentDesktop]}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        <View style={[styles.container, desktop && styles.containerDesktop]}>
        <View style={[styles.columns, desktop && styles.columnsDesktop]}>
          <View style={[styles.sendColumn, desktop && { width: sendWidth }]}>
            <View style={styles.recentHeader}>
              <Text style={[styles.recentTitle, desktop && styles.recentTitleDesktop]}>
                Envio em andamento
              </Text>
            </View>
            <SendPanel
              devices={devices}
              jobs={jobs}
              draftFiles={draftFiles}
              targetId={targetId}
              picking={picking}
              sending={sending}
              sendError={sendError}
              onSelectTarget={onSelectTarget}
              onPickFiles={onPickFiles}
              onRemoveFile={onRemoveFile}
              onSend={onSend}
              onCancelJob={onCancelJob}
              hideHeader
            />
          </View>

          <View style={styles.recentColumn}>
            <View style={styles.recentHeader}>
              <Text style={[styles.recentTitle, desktop && styles.recentTitleDesktop]}>
                Arquivos recentes
              </Text>
              <View style={styles.recentActions}>
                <IconButton
                  compact
                  icon="refresh-outline"
                  label="Atualizar arquivos recentes"
                  color="white"
                  disabled={loading}
                  onPress={() => setReload((value) => value + 1)}
                />
                {desktop ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Todos os arquivos"
                    onPress={onOpenFiles}
                    style={({ pressed }) => [
                      styles.allFilesPill,
                      { opacity: pressed ? 0.75 : 1 },
                    ]}
                  >
                    <Ionicons name="folder-open-outline" size={16} color="white" />
                    <Text style={styles.allFilesPillText}>Todos os arquivos</Text>
                  </Pressable>
                ) : (
                  <IconButton
                    compact
                    icon="folder-open-outline"
                    label="Todos os arquivos"
                    color="white"
                    onPress={onOpenFiles}
                  />
                )}
              </View>
            </View>

            {!rootsReady || (loading && !recent) ? (
              <View style={panelStyle}>
                <Spinner label="Carregando arquivos recentes…" />
              </View>
            ) : error && !recent ? (
              <View style={panelStyle}>
                <Notice text={error} tone="error" icon="alert-circle-outline" />
                <GhostButton
                  title="Tentar novamente"
                  icon="refresh-outline"
                  tone="accent"
                  onPress={() => setReload((value) => value + 1)}
                />
              </View>
            ) : roots.length === 0 ? (
              <View style={panelStyle}>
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
            ) : recent && recent.length > 0 ? (
              <>
                {error ? (
                  <Notice text={error} tone="error" icon="alert-circle-outline" />
                ) : null}
                <View style={styles.grid}>
                {recent.map((item) => {
                  const name = safeDisplayName(displayEntryName(item.entry))
                  const isImage = mediaKind('', item.entry.name) === 'image'
                  return (
                    <Pressable
                      key={`${item.root}:${item.path}`}
                      testID={`recent-file-${item.entry.name}`}
                      accessibilityRole="button"
                      accessibilityLabel={`Abrir ${name}`}
                      onPress={() =>
                        setPreview({
                          root: item.root,
                          path: item.path,
                          entry: item.entry,
                          readOnly: item.readOnly,
                        })
                      }
                      style={({ pressed }) => [
                        styles.recentCard,
                        {
                          width: tileWidth,
                          aspectRatio: tileAspect,
                          backgroundColor: isImage ? colors.panel2 : colors.accentSoft,
                          borderColor: colors.line,
                          opacity: pressed ? 0.86 : 1,
                        },
                      ]}
                    >
                      <FileThumb
                        entry={item.entry}
                        root={item.root}
                        path={item.path}
                        grid
                      />
                      <View style={styles.recentCaption}>
                        <View style={{ flex: 1, minWidth: 0 }}>
                          <Text style={styles.recentName} numberOfLines={1}>
                            {name}
                          </Text>
                          <Text style={styles.recentMeta} numberOfLines={1}>
                            {formatBytes(item.entry.size)} · {recentDay(item.entry.modified_ms)}
                          </Text>
                        </View>
                        <Ionicons name="expand-outline" size={15} color="white" />
                      </View>
                    </Pressable>
                  )
                })}
                </View>
              </>
            ) : (
              <View style={panelStyle}>
                <EmptyState
                  icon="images-outline"
                  title="Nenhum arquivo recente por aqui"
                  description="Abra Todos os arquivos para navegar pelas pastas ou escolha um arquivo em Novo envio."
                  action={
                    <PrimaryButton
                      title="Todos os arquivos"
                      icon="folder-open-outline"
                      onPress={onOpenFiles}
                    />
                  }
                />
              </View>
            )}
          </View>
        </View>
        </View>
      </ScrollView>

      <PreviewModal
        target={preview}
        onClose={() => setPreview(null)}
        onSaved={() => setReload((value) => value + 1)}
      />
    </View>
  )
}

function makeStyles(colors: AppColors) {
  return StyleSheet.create({
    root: { flex: 1 },
    content: { paddingHorizontal: 12, paddingTop: 4, paddingBottom: 28 },
    contentDesktop: { paddingHorizontal: 0, paddingTop: 0, paddingBottom: 24 },
    container: { width: '100%' },
    containerDesktop: { maxWidth: 1120, alignSelf: 'center' },
    columns: { gap: 14 },
    columnsDesktop: { flexDirection: 'row', alignItems: 'flex-start', gap: 16 },
    sendColumn: { minWidth: 0, gap: 12 },
    recentColumn: { flex: 1, minWidth: 0, gap: 12 },
    recentHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
      minHeight: 44,
    },
    recentTitle: {
      flex: 1,
      color: 'white',
      fontSize: 21,
      fontFamily: fonts.extraBold,
      letterSpacing: -0.3,
    },
    recentTitleDesktop: { fontSize: 30, letterSpacing: -0.7 },
    recentActions: { flexDirection: 'row', alignItems: 'center', gap: 6 },
    allFilesPill: {
      height: 40,
      borderRadius: 20,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 7,
      paddingHorizontal: 14,
      backgroundColor: 'rgba(20, 18, 43, 0.65)',
    },
    allFilesPillText: { color: 'white', fontSize: 12.5, fontFamily: fonts.bold },
    grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
    recentCard: {
      borderRadius: radii.lg,
      borderWidth: 1,
      overflow: 'hidden',
    },
    recentCaption: {
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: 0,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      paddingHorizontal: 12,
      paddingTop: 9,
      paddingBottom: 11,
      backgroundColor: 'rgba(13, 11, 30, 0.62)',
    },
    recentName: { color: 'white', fontSize: 14, fontFamily: fonts.extraBold },
    recentMeta: { color: 'rgba(255,255,255,0.82)', fontSize: 11, marginTop: 2 },
    stateCard: {
      borderWidth: 1,
      borderRadius: radii.lg,
      padding: spacing.md,
      gap: 10,
      alignItems: 'stretch',
    },
  })
}
