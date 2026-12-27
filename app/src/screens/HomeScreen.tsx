import { useEffect, useMemo, useState } from 'react'
import { Ionicons } from '@expo/vector-icons'
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import {
  friendlyError,
  getJson,
  recentPageUrl,
  type Entry,
  type RecentPage,
  type RootInfo,
} from '../api'
import { FileThumb } from '../components/FileBrowser'
import { PreviewModal, type PreviewTarget } from '../components/PreviewModal'
import { EmptyState, GhostButton, IconButton, Notice, PrimaryButton, Spinner } from '../components/ui'
import { displayEntryName, kindLabel, safeDisplayName } from '../fileMeta'
import { formatBytes } from '../format'
import { control, radii, spacing, fonts, type AppColors } from '../theme'
import { useAppTheme } from '../ThemeProvider'
import type { Device, OutboxJob, ShareFile } from '../types'
import { SendPanel } from './SendScreen'

type RecentFile = {
  root: string
  path: string
  entry: Entry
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
    // O servidor varre as raízes em uma única chamada paginada e devolve só
    // os itens mais recentes, sem trazer listas intermediárias para o app.
    getJson<RecentPage>(recentPageUrl(8), controller.signal)
      .then((page) => {
        if (!active) return
        setRecent(
          page.items.map((item) => ({
            root: item.root,
            path: item.path,
            entry: item.entry,
          })),
        )
      })
      .catch((failure) => {
        if (!active || controller.signal.aborted) return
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

  // Arquivos recentes são atualizados automaticamente, sem botão manual.
  useEffect(() => {
    if (!rootsReady || roots.length === 0) return
    const timer = setInterval(() => setReload((value) => value + 1), 10_000)
    return () => clearInterval(timer)
  }, [roots.length, rootsReady])

  const panelStyle = [styles.stateCard, { backgroundColor: colors.panel + 'f2', borderColor: colors.line }]

  return (
    <View style={styles.root}>
      <ScrollView
        testID="home-scroll"
        style={styles.scroll}
        contentContainerStyle={[styles.content, desktop && styles.contentDesktop]}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
      >
        <View style={styles.container}>
          <View style={[styles.columns, desktop && styles.columnsDesktop]}>
            <View style={[styles.sendColumn, desktop && styles.sendColumnDesktop]}>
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

            <View style={[styles.recentColumn, desktop && styles.recentColumnDesktop]}>
              <View style={styles.recentHeader}>
                <Text style={[styles.recentTitle, desktop && styles.recentTitleDesktop]}>
                  Arquivos recentes
                </Text>
                <View style={styles.recentActions}>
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
                  <View
                    testID="recent-files-list"
                    style={[
                      styles.recentList,
                      desktop && styles.recentListDesktop,
                      { backgroundColor: colors.panel + 'f5', borderColor: colors.line },
                    ]}
                  >
                    {recent.map((item, index) => {
                      const name = safeDisplayName(displayEntryName(item.entry))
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
                            })
                          }
                          style={({ pressed }) => [
                            styles.recentRow,
                            desktop && styles.recentRowDesktop,
                            index < recent.length - 1 && {
                              borderBottomWidth: 1,
                              borderBottomColor: colors.line,
                            },
                            { opacity: pressed ? 0.75 : 1 },
                          ]}
                        >
                          <View style={[styles.recentThumb, desktop && styles.recentThumbDesktop]}>
                            <FileThumb
                              entry={item.entry}
                              root={item.root}
                              path={item.path}
                              boxSize={desktop ? 40 : 48}
                            />
                          </View>
                          <View style={styles.recentText}>
                            <Text
                              style={[
                                styles.recentName,
                                desktop && styles.recentNameDesktop,
                                { color: colors.ink },
                              ]}
                              numberOfLines={1}
                            >
                              {name}
                            </Text>
                            <Text
                              style={[
                                styles.recentMeta,
                                desktop && styles.recentMetaDesktop,
                                { color: colors.muted },
                              ]}
                              numberOfLines={1}
                            >
                              {kindLabel(item.entry.name)} · {formatBytes(item.entry.size)} ·{' '}
                              {recentDay(item.entry.modified_ms)}
                            </Text>
                          </View>
                          <Ionicons
                            name="expand-outline"
                            size={desktop ? 16 : 17}
                            color={colors.muted}
                          />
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
    scroll: { flex: 1, borderRadius: radii.lg, overflow: 'hidden' },
    content: { paddingHorizontal: 12, paddingTop: 0, paddingBottom: 8 },
    contentDesktop: { paddingHorizontal: 0, paddingTop: 0, paddingBottom: 24 },
    container: { width: '100%' },
    columns: { gap: 14 },
    columnsDesktop: { flexDirection: 'row', alignItems: 'flex-start', gap: 16 },
    sendColumn: { minWidth: 0, gap: 12 },
    sendColumnDesktop: { width: 384 },
    recentColumn: { minWidth: 0, gap: 12 },
    recentColumnDesktop: { flex: 1 },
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
      height: control.height,
      borderRadius: control.radius,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 7,
      paddingHorizontal: 14,
      backgroundColor: 'rgba(20, 18, 43, 0.65)',
    },
    allFilesPillText: { color: 'white', fontSize: 12.5, fontFamily: fonts.bold },
    recentList: {
      borderWidth: 1,
      borderRadius: radii.lg,
      overflow: 'hidden',
      paddingHorizontal: 10,
    },
    recentListDesktop: { paddingHorizontal: 8 },
    recentRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      paddingVertical: 9,
      minHeight: 66,
    },
    recentRowDesktop: { gap: 10, paddingVertical: 6, minHeight: 58 },
    recentThumb: {
      width: 48,
      height: 48,
      borderRadius: radii.md,
      overflow: 'hidden',
      backgroundColor: colors.accentSoft,
    },
    recentThumbDesktop: { width: 40, height: 40, borderRadius: 12 },
    recentText: { flex: 1, minWidth: 0 },
    recentName: { fontSize: 14, fontFamily: fonts.bold },
    recentNameDesktop: { fontSize: 13.5 },
    recentMeta: { fontSize: 11.5, marginTop: 2 },
    recentMetaDesktop: { fontSize: 11, marginTop: 1 },
    stateCard: {
      borderWidth: 1,
      borderRadius: radii.lg,
      padding: spacing.md,
      gap: 10,
      alignItems: 'stretch',
    },
  })
}
