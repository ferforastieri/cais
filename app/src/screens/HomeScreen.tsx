import { useCallback, useEffect, useMemo, useState } from 'react'
import { Ionicons } from '@expo/vector-icons'
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import {
  formatSize,
  friendlyError,
  listTrash,
  restoreTrash,
  type TrashItem,
} from '../api'
import { formatDate, iconForEntry, safeDisplayName } from '../fileMeta'
import { EmptyState, GhostButton, IconButton, Notice, Spinner } from '../components/ui'
import { radii, fonts } from '../theme'
import { useAppTheme } from '../ThemeProvider'
import type { FavoriteItem } from '../storage'

type Props = {
  desktop: boolean
  favorites: FavoriteItem[]
  onOpenFavorite: (favorite: FavoriteItem) => void
  onRemoveFavorite: (favorite: FavoriteItem) => void
  onOpenFiles: () => void
  onOpenTrash: () => void
  onTreeInvalidate: () => void
  onToast: (message: string) => void
}

function favoriteLabel(favorite: FavoriteItem): string {
  return safeDisplayName(favorite.name)
}

function favoriteLocation(favorite: FavoriteItem): string {
  const path = favorite.path ? `${favorite.root}/${favorite.path}` : favorite.root
  return safeDisplayName(path)
}

function trashName(item: TrashItem): string {
  const parts = item.path.split('/').filter(Boolean)
  return safeDisplayName(parts[parts.length - 1] || item.path || item.id)
}

export function HomeScreen({
  desktop,
  favorites,
  onOpenFavorite,
  onRemoveFavorite,
  onOpenFiles,
  onOpenTrash,
  onTreeInvalidate,
  onToast,
}: Props) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(), [])
  const [trash, setTrash] = useState<TrashItem[]>([])
  const [trashLoading, setTrashLoading] = useState(true)
  const [trashError, setTrashError] = useState<string | null>(null)
  const [restoring, setRestoring] = useState<string | null>(null)

  const loadTrash = useCallback(async () => {
    setTrashLoading(true)
    setTrashError(null)
    try {
      const payload = await listTrash(50)
      setTrash(payload.items)
    } catch (error) {
      setTrashError(friendlyError(error, 'não foi possível carregar a lixeira'))
    } finally {
      setTrashLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadTrash()
  }, [loadTrash])

  async function handleRestore(item: TrashItem) {
    if (restoring) return
    setRestoring(item.id)
    setTrashError(null)
    try {
      await restoreTrash(item.id, 'refuse')
      setTrash((previous) => previous.filter((entry) => entry.id !== item.id))
      onTreeInvalidate()
      onToast(`${trashName(item)} restaurado.`)
    } catch (error) {
      setTrashError(friendlyError(error, 'falha ao restaurar'))
    } finally {
      setRestoring(null)
    }
  }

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
              <Text testID="home-trash-title" style={titleStyle}>
                Lixeira
              </Text>
            </View>
            <View
              testID="home-trash-card"
              style={[
                ...cardStyle,
                { backgroundColor: colors.panel + 'f2', borderColor: colors.line },
              ]}
            >
              <View style={styles.cardTop}>
                <Text style={[styles.cardMeta, { color: colors.muted }]} numberOfLines={1}>
                  {trashLoading
                    ? 'Carregando lixeira…'
                    : trash.length === 0
                      ? 'Lixeira vazia'
                      : `${trash.length} ${trash.length === 1 ? 'item' : 'itens'} na lixeira`}
                </Text>
                <GhostButton
                  title="Abrir lixeira"
                  icon="trash-outline"
                  compact
                  onPress={onOpenTrash}
                />
              </View>
              {trashError ? (
                <View style={styles.errorBox}>
                  <Notice text={trashError} tone="error" />
                  <GhostButton
                    title="Tentar novamente"
                    icon="refresh-outline"
                    compact
                    onPress={() => void loadTrash()}
                  />
                </View>
              ) : null}
              {trashLoading ? (
                <Spinner label="Carregando lixeira…" />
              ) : trash.length === 0 ? (
                <EmptyState
                  icon="trash-outline"
                  title="A lixeira está vazia."
                  description="Itens apagados aparecem aqui e podem ser restaurados para a pasta original."
                />
              ) : (
                <ScrollView
                  testID="home-trash-list"
                  nestedScrollEnabled
                  showsVerticalScrollIndicator={false}
                  style={desktop ? styles.listDesktop : styles.listMobile}
                  contentContainerStyle={styles.listContent}
                >
                  {trash.map((item, index) => (
                    <View
                      key={item.id}
                      style={[
                        styles.row,
                        index > 0 && { borderTopWidth: 1, borderTopColor: colors.line },
                      ]}
                    >
                      <View style={[styles.rowIcon, { backgroundColor: colors.dangerSoft }]}>
                        <Ionicons
                          name={
                            item.kind === 'directory'
                              ? 'folder-outline'
                              : iconForEntry({
                                  name: item.path,
                                  kind: item.kind === 'directory' ? 'directory' : 'file',
                                })
                          }
                          size={19}
                          color={colors.danger}
                        />
                      </View>
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <Text
                          style={[styles.rowName, { color: colors.ink }]}
                          numberOfLines={1}
                        >
                          {trashName(item)}
                        </Text>
                        <Text
                          style={[styles.rowMeta, { color: colors.muted }]}
                          numberOfLines={2}
                        >
                          {safeDisplayName(item.root)}:{safeDisplayName(item.path)} ·{' '}
                          {item.kind === 'directory' ? 'Pasta' : formatSize(item.size)} · apagado
                          em {formatDate(item.deleted_at_ms)}
                        </Text>
                      </View>
                      <IconButton
                        icon="arrow-undo-outline"
                        label={`Restaurar ${trashName(item)}`}
                        tone="accent"
                        loading={restoring === item.id}
                        disabled={restoring !== null}
                        onPress={() => void handleRestore(item)}
                      />
                    </View>
                  ))}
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
    errorBox: { gap: 8 },
  })
}
