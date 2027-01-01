import {
  canAuthorizeLocalFiles,
  hasLocalAccess,
  listLocalVolumes,
  supportsLocalFiles,
} from '../localFiles'
import type { LocalFolder, LocalVolume } from '../localFiles.types'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Ionicons } from '@expo/vector-icons'
import { AppState, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { friendlyError, getStorage, type StorageRoot } from '../api'
import { formatBytes } from '../format'
import { safeDisplayName } from '../fileMeta'
import { EmptyState, GhostButton, IconButton, Notice, ProgressBar, Spinner } from '../components/ui'
import { radii, fonts } from '../theme'
import { useAppTheme } from '../ThemeProvider'

type Props = {
  desktop: boolean
  onOpenFiles: () => void
  onOpenLocal: (folder?: LocalFolder) => void
  onOpenRoot: (root: string) => void
}

function storageStatusColor(
  status: string,
  colors: ReturnType<typeof useAppTheme>['colors'],
): string {
  if (status === 'critico') return colors.danger
  if (status === 'baixo') return colors.warning
  return colors.muted
}

export function StorageSection({ desktop, onOpenFiles, onOpenLocal, onOpenRoot }: Props) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(), [])
  const [storage, setStorage] = useState<StorageRoot[]>([])
  const [volumes, setVolumes] = useState<LocalVolume[]>([])
  const [localError, setLocalError] = useState(false)
  const loadVolumes = useCallback(async () => {
    try {
      setVolumes(await listLocalVolumes())
      setLocalError(false)
    } catch {
      setVolumes([])
      setLocalError(true)
    }
  }, [])
  useEffect(() => {
    void loadVolumes()
    if (!supportsLocalFiles) return
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') void loadVolumes()
    })
    return () => subscription.remove()
  }, [loadVolumes])

  const [storageLoading, setStorageLoading] = useState(true)
  const [storageError, setStorageError] = useState<string | null>(null)

  const loadStorage = useCallback(async () => {
    setStorageLoading(true)
    setStorageError(null)
    try {
      const payload = await getStorage()
      setStorage(payload.roots)
    } catch (error) {
      setStorageError(friendlyError(error, 'não foi possível carregar o armazenamento'))
    } finally {
      setStorageLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadStorage()
    const sub=AppState.addEventListener('change',state=>{if(state==='active')void loadStorage()})
    const refresh=()=>{void loadStorage();void loadVolumes()}
    if(Platform.OS==='web')window.addEventListener('online',refresh)
    return ()=>{sub.remove();if(Platform.OS==='web')window.removeEventListener('online',refresh)}
  }, [loadStorage,loadVolumes])

  const cardStyle = [styles.card, desktop && styles.cardDesktop]

  return (
    <View style={styles.column}>
      <View style={styles.sectionHeader}>
        <Text testID="storage-title" style={[styles.sectionTitle, { color: colors.ink }]}>
          Armazenamento
        </Text>
      </View>
      <View
        testID="storage-card"
        style={[...cardStyle, { backgroundColor: colors.panel + 'f2', borderColor: colors.line }]}
      >
        <View style={styles.cardTop}>
          <Text style={[styles.cardMeta, { color: colors.muted }]} numberOfLines={1}>
            {storageLoading
              ? 'Carregando armazenamento…'
              : storageError
                ? 'Armazenamento indisponível'
                : storage.length === 0
                  ? 'Nenhuma pasta permitida'
                  : `${storage.length} ${storage.length === 1 ? 'pasta permitida' : 'pastas permitidas'}`}
          </Text>

        </View>
        {storageError ? (
          <Notice
            text={storageError}
            tone="error"
            action={
              <GhostButton
                title="Tentar novamente"
                icon="refresh-outline"
                compact
                onPress={() => void loadStorage()}
              />
            }
          />
        ) : null}
        {localError ? <Notice tone="warning" text="Armazenamento local indisponível." /> : null}
        {storageLoading && volumes.length === 0 && !canAuthorizeLocalFiles ? (
          <Spinner label="Carregando armazenamento…" />
        ) : storage.length === 0 && !storageError && !supportsLocalFiles ? (
          <EmptyState
            icon="server-outline"
            title="Nenhuma pasta para mostrar."
            description="As pastas permitidas aparecem aqui com o espaço livre de cada uma."
            action={
              <GhostButton
                title="Abrir Arquivos"
                icon="folder-open-outline"
                compact
                onPress={onOpenFiles}
              />
            }
          />
        ) : (
          <ScrollView
            testID="storage-list"
            nestedScrollEnabled
            showsVerticalScrollIndicator={false}
            style={desktop ? styles.listDesktop : styles.listMobile}
            contentContainerStyle={styles.listContent}
          >
            {[
              ...volumes.map((volume) => ({
                name: volume.name,
                free_bytes: volume.free,
                total_bytes: volume.total,
                used_percent: Math.min(100, Math.max(0, 100 * (1 - volume.free / volume.total))),
                status: '',
                local: volume,
                key: volume.id,
              })),
              ...storage.map((root) => ({ ...root, local: null, key: root.name })),
            ].map((root, index) => (
              <Pressable
                key={root.local ? `local-${root.key}` : root.key}
                testID={`storage-${root.local ? 'volume' : 'root'}-${root.name}`}
                accessibilityRole="button"
                accessibilityLabel={`Abrir pasta ${safeDisplayName(root.name)}`}
                onPress={() => (root.local ? onOpenLocal(root.local) : onOpenRoot(root.name))}
                style={({ pressed }) => [
                  styles.storageRow,
                  index > 0 && { borderTopWidth: 1, borderTopColor: colors.line },
                  { opacity: pressed ? 0.65 : 1 },
                ]}
              >
                <View style={styles.storageMain}>
                  <View style={[styles.rowIcon, { backgroundColor: colors.accentSoft }]}>
                    <Ionicons
                      name={root.local ? 'hardware-chip-outline' : 'server-outline'}
                      size={19}
                      color={colors.accent}
                    />
                  </View>
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={[styles.rowName, { color: colors.ink }]} numberOfLines={1}>
                      {safeDisplayName(root.name)}
                    </Text>
                    <Text
                      style={[styles.rowMeta, { color: storageStatusColor(root.status, colors) }]}
                      numberOfLines={2}
                    >
                      {formatBytes(root.free_bytes)} livres de {formatBytes(root.total_bytes)} ·{' '}
                      {root.used_percent.toFixed(1)}% usado
                    </Text>
                  </View>
                  <Ionicons name="chevron-forward" size={18} color={colors.muted} />
                </View>
                <ProgressBar value={root.used_percent / 100} />
              </Pressable>
            ))}
            {supportsLocalFiles &&
            volumes.length === 0 &&
            (canAuthorizeLocalFiles ? !hasLocalAccess() : Platform.OS === 'android') ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => onOpenLocal()}
                style={[
                  styles.storageRow,
                  storage.length > 0 && { borderTopWidth: 1, borderTopColor: colors.line },
                ]}
              >
                <View style={styles.storageMain}>
                  <View style={[styles.rowIcon, { backgroundColor: colors.accentSoft }]}>
                    <Ionicons name="hardware-chip-outline" size={19} color={colors.accent} />
                  </View>
                  <Text style={[styles.rowName, { color: colors.ink }]}>Armazenamento interno</Text>
                  <Ionicons name="chevron-forward" size={18} color={colors.muted} />
                </View>
              </Pressable>
            ) : null}
          </ScrollView>
        )}
      </View>
    </View>
  )
}

function makeStyles() {
  return StyleSheet.create({
    column: { minWidth: 0, gap: 12 },
    sectionHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
      minHeight: 40,
    },
    sectionTitle: {
      flex: 1,
      fontSize: 18,
      fontFamily: fonts.extraBold,
      letterSpacing: -0.3,
    },
    card: {
      borderWidth: 1,
      borderRadius: radii.lg,
      overflow: 'hidden',
      padding: 14,
      gap: 10,
    },
    cardDesktop: { maxHeight: 420, padding: 16 },
    cardTop: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
    },
    cardMeta: { flex: 1, minWidth: 0, fontSize: 12.5, fontFamily: fonts.semiBold },
    listDesktop: { maxHeight: 320 },
    listMobile: { maxHeight: 300 },
    listContent: { paddingBottom: 2 },
    rowIcon: {
      width: 36,
      height: 36,
      borderRadius: 12,
      alignItems: 'center',
      justifyContent: 'center',
    },
    rowName: { fontSize: 14, fontFamily: fonts.bold },
    rowMeta: { fontSize: 11.5, marginTop: 2, lineHeight: 16 },
    storageRow: { gap: 7, paddingVertical: 10 },
    storageMain: { flexDirection: 'row', alignItems: 'center', gap: 10, minWidth: 0 },
  })
}
