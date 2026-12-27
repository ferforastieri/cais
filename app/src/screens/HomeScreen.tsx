import { useMemo } from 'react'
import { Ionicons } from '@expo/vector-icons'
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import type { RootInfo } from '../api'
import { FileBrowser } from '../components/FileBrowser'
import { IconButton, Spinner } from '../components/ui'
import { control, radii, fonts } from '../theme'
import { useAppTheme } from '../ThemeProvider'
import type { BrowsePrefs } from '../storage'
import type { PaneController } from '../usePane'
import type { Device, OutboxJob, ShareFile } from '../types'
import { SendPanel } from './SendScreen'

type Props = {
  roots: RootInfo[]
  rootsReady: boolean
  pane: PaneController
  treeVersion: number
  onTreeInvalidate: () => void
  browsePrefs: BrowsePrefs
  onBrowsePrefsChange: (patch: Partial<BrowsePrefs>) => void
  onRefreshRoots: () => void | Promise<void>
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
  onOpenTrash: () => void
  onToast: (message: string) => void
}

export function HomeScreen({
  roots,
  rootsReady,
  pane,
  treeVersion,
  onTreeInvalidate,
  browsePrefs,
  onBrowsePrefsChange,
  onRefreshRoots,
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
  onOpenTrash,
  onToast,
}: Props) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(), [])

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
              <View style={styles.sectionHeader}>
                <Text style={[styles.sectionTitle, desktop && styles.sectionTitleDesktop]}>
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

            <View style={[styles.filesColumn, desktop && styles.filesColumnDesktop]}>
              <View style={styles.sectionHeader}>
                <Text
                  testID="home-files-title"
                  style={[styles.sectionTitle, desktop && styles.sectionTitleDesktop]}
                >
                  Arquivos
                </Text>
                <View style={styles.filesActions}>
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

              <View
                testID="home-files-card"
                style={[
                  styles.filesCard,
                  desktop && styles.filesCardDesktop,
                  { backgroundColor: colors.panel + 'f2', borderColor: colors.line },
                ]}
              >
                {!rootsReady ? (
                  <View style={styles.filesLoading}>
                    <Spinner label="Carregando arquivos…" />
                  </View>
                ) : (
                  <FileBrowser
                    roots={roots}
                    rootsReady={rootsReady}
                    pane={pane}
                    treeVersion={treeVersion}
                    onTreeInvalidate={onTreeInvalidate}
                    browsePrefs={browsePrefs}
                    onBrowsePrefsChange={onBrowsePrefsChange}
                    desktopTree={desktop}
                    embedded
                    onRefreshRoots={onRefreshRoots}
                    onOpenTrash={onOpenTrash}
                    onOpenProfile={onOpenProfile}
                    onToast={onToast}
                  />
                )}
              </View>
            </View>
          </View>
        </View>
      </ScrollView>
    </View>
  )
}

function makeStyles() {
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
    filesColumn: { minWidth: 0, gap: 12 },
    filesColumnDesktop: { flex: 1 },
    sectionHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
      minHeight: 44,
    },
    sectionTitle: {
      flex: 1,
      color: 'white',
      fontSize: 21,
      fontFamily: fonts.extraBold,
      letterSpacing: -0.3,
    },
    sectionTitleDesktop: { fontSize: 30, letterSpacing: -0.7 },
    filesActions: { flexDirection: 'row', alignItems: 'center', gap: 6 },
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
    filesCard: {
      borderWidth: 1,
      borderRadius: radii.lg,
      overflow: 'hidden',
      height: 420,
    },
    filesCardDesktop: { height: 520 },
    filesLoading: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  })
}
