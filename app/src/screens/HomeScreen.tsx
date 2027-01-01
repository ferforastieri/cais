import { canAuthorizeLocalFiles, hasLocalAccess, listLocalVolumes, supportsLocalFiles } from '../localFiles'
import type { LocalFolder, LocalVolume } from '../localFiles.types'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Ionicons } from '@expo/vector-icons'
import { AppState, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import {
  formatSize,
  friendlyError,
  getStorage,
  type StorageRoot,
} from '../api'
import { formatBytes } from '../format'
import { iconForEntry, safeDisplayName } from '../fileMeta'
import { EmptyState, GhostButton, IconButton, Notice, ProgressBar, Spinner } from '../components/ui'
import { radii, fonts } from '../theme'
import { useAppTheme } from '../ThemeProvider'
import type { FavoriteItem } from '../storage'

type Props = {
  desktop: boolean
  favorites: FavoriteItem[]
  onOpenFavorite: (favorite: FavoriteItem) => void
  onRemoveFavorite: (favorite: FavoriteItem) => void
  onOpenFiles: () => void
  onOpenLocal: (folder?: LocalFolder) => void
  onOpenRoot: (root: string) => void
}

function favoriteLabel(favorite: FavoriteItem): string {
  return safeDisplayName(favorite.name)
}

function favoriteLocation(favorite: FavoriteItem): string {
  const path = favorite.path ? `${favorite.root}/${favorite.path}` : favorite.root
  return safeDisplayName(path)
}

function storageStatusColor(status: string, colors: ReturnType<typeof useAppTheme>['colors']): string {
  if (status === 'critico') return colors.danger
  if (status === 'baixo') return colors.warning
  return colors.muted
}

export function HomeScreen({
  desktop,
  favorites,
  onOpenFavorite,
  onRemoveFavorite,
  onOpenFiles,
  onOpenLocal,
  onOpenRoot,
}: Props) {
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
  }, [loadStorage])

  const titleStyle = [styles.sectionTitle, desktop && styles.sectionTitleDesktop]
  const cardStyle = [styles.card, desktop && styles.cardDesktop]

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
        <View style={[styles.columns, desktop && styles.columnsDesktop]}>
          <View style={[styles.column, desktop && styles.columnDesktop]}>
            <View style={styles.sectionHeader}>
              <Text testID="home-favorites-title" style={titleStyle}>
                Favoritos
              </Text>
            </View>
            <View
              testID="home-favorites-card"
              style={[
                ...cardStyle,
                { backgroundColor: colors.panel + 'f2', borderColor: colors.line },
              ]}
            >
              <View style={styles.cardTop}>
                <Text style={[styles.cardMeta, { color: colors.muted }]} numberOfLines={1}>
                  {favorites.length === 0
                    ? 'Nenhum favorito salvo'
                    : `${favorites.length} ${favorites.length === 1 ? 'favorito' : 'favoritos'}`}
                </Text>
                <GhostButton
                  title="Abrir Arquivos"
                  icon="folder-open-outline"
                  compact
                  onPress={onOpenFiles}
                />
              </View>
              {favorites.length === 0 ? (
                <EmptyState
                  icon="star-outline"
                  title="Nenhum favorito ainda."
                  description="Em Arquivos, abra o menu de um arquivo ou pasta e escolha Favoritar para vê-lo aqui."
                />
              ) : (
                <ScrollView
                  testID="home-favorites-list"
                  nestedScrollEnabled
                  showsVerticalScrollIndicator={false}
                  style={desktop ? styles.listDesktop : styles.listMobile}
                  contentContainerStyle={styles.listContent}
                >
                  {favorites.map((favorite, index) => (
                    <View
                      key={`${favorite.root}:${favorite.path}`}
                      style={[
                        styles.row,
                        index > 0 && { borderTopWidth: 1, borderTopColor: colors.line },
                      ]}
                    >
                      <Pressable
                        testID={`home-favorite-${favorite.root}-${favorite.path}`}
                        accessibilityRole="button"
                        accessibilityLabel={`Abrir favorito ${favoriteLabel(favorite)}`}
                        onPress={() => onOpenFavorite(favorite)}
                        style={({ pressed }) => [
                          styles.rowMain,
                          { opacity: pressed ? 0.65 : 1 },
                        ]}
                      >
                        <View
                          style={[styles.rowIcon, { backgroundColor: colors.accentSoft }]}
                        >
                          <Ionicons
                            name={
                              favorite.kind === 'directory'
                                ? 'folder-outline'
                                : iconForEntry({ name: favorite.name, kind: favorite.kind })
                            }
                            size={19}
                            color={colors.accent}
                          />
                        </View>
                        <View style={{ flex: 1, minWidth: 0 }}>
                          <Text
                            style={[styles.rowName, { color: colors.ink }]}
                            numberOfLines={1}
                          >
                            {favoriteLabel(favorite)}
                          </Text>
                          <Text
                            style={[styles.rowMeta, { color: colors.muted }]}
                            numberOfLines={1}
                          >
                            {favoriteLocation(favorite)}
                            {favorite.kind === 'directory'
                              ? ' · Pasta'
                              : ` · ${favorite.size > 0 ? formatSize(favorite.size) : 'Arquivo'}`}
                          </Text>
                        </View>
                      </Pressable>
                      <IconButton
                        icon="star"
                        label={`Remover ${favoriteLabel(favorite)} dos favoritos`}
                        tone="accent"
                        onPress={() => onRemoveFavorite(favorite)}
                      />
                    </View>
                  ))}
                </ScrollView>
              )}
            </View>
          </View>

          <View style={[styles.column, desktop && styles.columnDesktop]}>
            <View style={styles.sectionHeader}>
              <Text testID="home-storage-title" style={titleStyle}>
                Armazenamento
              </Text>
            </View>
            <View
              testID="home-storage-card"
              style={[
                ...cardStyle,
                { backgroundColor: colors.panel + 'f2', borderColor: colors.line },
              ]}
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
                <GhostButton
                  title="Atualizar"
                  icon="refresh-outline"
                  compact
                  loading={storageLoading}
                  disabled={storageLoading}
                  onPress={() => { void loadStorage(); void loadVolumes() }}
                />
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
                  testID="home-storage-list"
                  nestedScrollEnabled
                  showsVerticalScrollIndicator={false}
                  style={desktop ? styles.listDesktop : styles.listMobile}
                  contentContainerStyle={styles.listContent}
                >
                  {[
                    ...volumes.map((volume) => ({
                      name: volume.name, free_bytes: volume.free, total_bytes: volume.total,
                      used_percent: Math.min(100, Math.max(0, 100 * (1 - volume.free / volume.total))),
                      status: '', local: volume, key: volume.id,
                    })),
                    ...storage.map((root) => ({ ...root, local: null, key: root.name })),
                  ].map((root, index) => (
                    <Pressable
                      key={root.local ? `local-${root.key}` : root.key}
                      testID={`home-storage-${root.local ? "volume" : "root"}-${root.name}`}
                      accessibilityRole="button"
                      accessibilityLabel={`Abrir pasta ${safeDisplayName(root.name)}`}
                      onPress={() => root.local ? onOpenLocal(root.local) : onOpenRoot(root.name)}
                      style={({ pressed }) => [
                        styles.storageRow,
                        index > 0 && { borderTopWidth: 1, borderTopColor: colors.line },
                        { opacity: pressed ? 0.65 : 1 },
                      ]}
                    >
                      <View style={styles.storageMain}>
                        <View style={[styles.rowIcon, { backgroundColor: colors.accentSoft }]}>
                          <Ionicons name={root.local ? "hardware-chip-outline" : "server-outline"} size={19} color={colors.accent} />
                        </View>
                        <View style={{ flex: 1, minWidth: 0 }}>
                          <Text
                            style={[styles.rowName, { color: colors.ink }]}
                            numberOfLines={1}
                          >
                            {safeDisplayName(root.name)}
                          </Text>
                          <Text
                            style={[
                              styles.rowMeta,
                              { color: storageStatusColor(root.status, colors) },
                            ]}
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
                  {supportsLocalFiles && volumes.length === 0 && (canAuthorizeLocalFiles ? !hasLocalAccess() : Platform.OS === 'android') ? (
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => onOpenLocal()}
                      style={[styles.storageRow, storage.length > 0 && { borderTopWidth: 1, borderTopColor: colors.line }]}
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
        </View>
      </ScrollView>
    </View>
  )
}

function makeStyles() {
  return StyleSheet.create({
    root: { flex: 1 },
    scroll: { flex: 1, borderRadius: radii.lg, overflow: 'hidden' },
    content: { paddingHorizontal: 12, paddingTop: 0, paddingBottom: 24 },
    contentDesktop: { paddingHorizontal: 0, paddingTop: 0, paddingBottom: 24 },
    columns: { gap: 14 },
    columnsDesktop: { flexDirection: 'row', alignItems: 'flex-start', gap: 16 },
    column: { minWidth: 0, gap: 12 },
    columnDesktop: { flex: 1 },
    sectionHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
      minHeight: 40,
    },
    sectionTitle: {
      flex: 1,
      color: 'white',
      fontSize: 21,
      fontFamily: fonts.extraBold,
      letterSpacing: -0.3,
    },
    sectionTitleDesktop: { fontSize: 30, letterSpacing: -0.7 },
    card: {
      borderWidth: 1,
      borderRadius: radii.lg,
      overflow: 'hidden',
      padding: 14,
      gap: 10,
    },
    cardDesktop: { height: 420, padding: 16 },
    cardTop: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
    },
    cardMeta: { flex: 1, minWidth: 0, fontSize: 12.5, fontFamily: fonts.semiBold },
    listDesktop: { flex: 1 },
    listMobile: { maxHeight: 300 },
    listContent: { paddingBottom: 2 },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      paddingVertical: 8,
    },
    rowMain: {
      flex: 1,
      minWidth: 0,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
    },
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
