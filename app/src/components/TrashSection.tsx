import { useCallback, useEffect, useMemo, useState } from 'react'
import { Ionicons } from '@expo/vector-icons'
import { FlatList, StyleSheet, Text, View } from 'react-native'
import {
  emptyTrash,
  formatSize,
  friendlyError,
  listTrash,
  restoreTrash,
  type TrashItem,
} from '../api'
import { formatDate, iconForEntry, safeDisplayName } from '../fileMeta'
import { useAppTheme } from '../ThemeProvider'
import { radii, spacing, fonts, type AppColors } from '../theme'
import { EmptyState, GhostButton, Notice, PrimaryButton, Spinner, ModalPanel } from './ui'

function itemName(item: TrashItem): string {
  const parts = item.path.split('/').filter(Boolean)
  return safeDisplayName(parts[parts.length - 1] || item.path || item.id)
}

export function TrashSection({
  onChanged,
  onBack,
}: {
  onChanged: () => void
  onBack?: () => void
}) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const [items, setItems] = useState<TrashItem[]>([])
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [confirmEmpty, setConfirmEmpty] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const payload = await listTrash()
      setItems(payload.items)
      setNextCursor(payload.next_cursor ?? null)
      setFailure(null)
    } catch (error) {
      setFailure(friendlyError(error, 'falha ao carregar a lixeira'))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
    const timer = setInterval(() => {
      listTrash()
        .then((payload) => {
          setItems(payload.items)
          setNextCursor(payload.next_cursor ?? null)
          setFailure(null)
        })
        .catch(() => {
          // Mantém a lista atual enquanto a rede oscila.
        })
    }, 10_000)
    return () => clearInterval(timer)
  }, [load])

  async function restore(item: TrashItem) {
    if (busy) return
    setBusy(item.id)
    setFailure(null)
    try {
      await restoreTrash(item.id, 'refuse')
      setItems((previous) => previous.filter((entry) => entry.id !== item.id))
      onChanged()
    } catch (error) {
      setFailure(friendlyError(error, 'falha ao restaurar'))
    } finally {
      setBusy(null)
    }
  }

  async function loadMore() {
    if (!nextCursor || loadingMore) return
    setLoadingMore(true)
    try {
      const payload = await listTrash(200, nextCursor)
      setItems((previous) => [...previous, ...payload.items])
      setNextCursor(payload.next_cursor ?? null)
    } catch (error) {
      setFailure(friendlyError(error, 'falha ao carregar mais'))
    } finally {
      setLoadingMore(false)
    }
  }

  async function clear() {
    setBusy('empty')
    setFailure(null)
    try {
      const result = await emptyTrash()
      await load()
      setConfirmEmpty(false)
      onChanged()
      if (result.failed > 0) {
        setFailure(
          `${result.removed} itens removidos; ${result.failed} falharam e serão tentados de novo`,
        )
      }
    } catch (error) {
      setFailure(friendlyError(error, 'falha ao esvaziar a lixeira'))
    } finally {
      setBusy(null)
    }
  }

  return (
    <View style={styles.root}>
      <View style={styles.content}>
        <View style={styles.toolbar}>
          {onBack ? (
            <GhostButton title="Arquivos" icon="arrow-back-outline" compact onPress={onBack} />
          ) : null}
          <View style={{ flex: 1 }} />
          <GhostButton
            title="Esvaziar tudo"
            icon="trash-outline"
            tone="danger"
            compact
            disabled={items.length === 0 || busy !== null}
            loading={busy === 'empty'}
            onPress={() => setConfirmEmpty(true)}
          />
        </View>
        {failure ? <Notice text={failure} tone="error" /> : null}
        {loading ? (
          <Spinner label="Carregando lixeira…" />
        ) : (
          <FlatList
            testID="trash-list"
            style={styles.list}
            data={items}
            keyExtractor={(item) => item.id}
            contentContainerStyle={styles.listContent}
            ListEmptyComponent={
              <EmptyState
                icon="trash-outline"
                title="A lixeira está vazia."
                description="Itens apagados aparecem aqui e podem ser restaurados para a pasta original."
              />
            }
            renderItem={({ item }) => (
              <View testID={`trash-item-${item.id}`} style={[styles.row, { borderBottomColor: colors.line }]}>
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
                  <Text style={[styles.name, { color: colors.ink }]} numberOfLines={1}>
                    {itemName(item)}
                  </Text>
                  <Text style={[styles.meta, { color: colors.muted }]} numberOfLines={2}>
                    {safeDisplayName(item.root)}:{safeDisplayName(item.path)} ·{' '}
                    {item.kind === 'directory' ? 'Pasta' : formatSize(item.size)} · apagado em{' '}
                    {formatDate(item.deleted_at_ms)}
                  </Text>
                </View>
                <GhostButton
                  title={busy === item.id ? 'Restaurando…' : 'Restaurar'}
                  icon="arrow-undo-outline"
                  tone="accent"
                  compact
                  loading={busy === item.id}
                  disabled={busy !== null}
                  accessibilityLabel={`Restaurar ${itemName(item)}`}
                  onPress={() => void restore(item)}
                />
              </View>
            )}
            ListFooterComponent={
              nextCursor ? (
                <View style={styles.loadMore}>
                  <GhostButton
                    title={loadingMore ? 'Carregando…' : 'Carregar mais'}
                    loading={loadingMore}
                    disabled={busy !== null}
                    onPress={() => void loadMore()}
                  />
                </View>
              ) : undefined
            }
          />
        )}
      </View>
      <ModalPanel
        visible={confirmEmpty}
        title="Esvaziar lixeira?"
        subtitle={`${items.length} ${items.length === 1 ? 'item' : 'itens'} na lixeira`}
        onClose={() => {
          if (busy !== 'empty') setConfirmEmpty(false)
        }}
        compact
        footer={
          <>
            <GhostButton
              title="Cancelar"
              onPress={() => setConfirmEmpty(false)}
              disabled={busy === 'empty'}
            />
            <PrimaryButton
              title={busy === 'empty' ? 'Esvaziando…' : 'Esvaziar tudo'}
              icon="trash-outline"
              tone="danger"
              compact
              loading={busy === 'empty'}
              disabled={busy !== null}
              onPress={() => void clear()}
            />
          </>
        }
      >
        <Notice
          tone="warning"
          icon="warning-outline"
          text="Os itens da lixeira serão apagados de verdade. Não dá para restaurar depois."
        />
      </ModalPanel>
    </View>
  )
}

function makeStyles(colors: AppColors) {
  return StyleSheet.create({
    root: { flex: 1 },
    list: { flex: 1, borderRadius: radii.lg, overflow: 'hidden' },
    content: { flex: 1, paddingHorizontal: spacing.md, paddingTop: spacing.md, gap: 12 },
    toolbar: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    listContent: { paddingBottom: spacing.md, flexGrow: 1 },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingVertical: 10,
      paddingHorizontal: 6,
      borderBottomWidth: 1,
    },
    rowIcon: {
      width: 36,
      height: 36,
      borderRadius: 12,
      alignItems: 'center',
      justifyContent: 'center',
    },
    name: { fontSize: 14, fontFamily: fonts.bold },
    meta: { fontSize: 11.5, lineHeight: 16, marginTop: 2 },
    loadMore: { paddingVertical: 14, alignItems: 'center' },
  })
}
