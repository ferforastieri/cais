import { useCallback, useEffect, useMemo, useState } from 'react'
import { FlatList, StyleSheet, Text, View } from 'react-native'
import {
  emptyTrash,
  formatSize,
  friendlyError,
  listTrash,
  restoreTrash,
  type OverwritePolicy,
  type TrashItem,
} from '../api'
import { formatDate, safeDisplayName } from '../fileMeta'
import { useAppTheme } from '../ThemeProvider'
import { radii, spacing, fonts, type AppColors } from '../theme'
import { Card, EmptyState, GhostButton, Notice, PrimaryButton, Select, Spinner } from './ui'

const policies: Array<{ value: OverwritePolicy; label: string }> = [
  { value: 'refuse', label: 'Recusar' },
  { value: 'rename', label: 'Renomear' },
  { value: 'overwrite', label: 'Sobrescrever' },
]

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
  const [policiesByItem, setPoliciesByItem] = useState<Record<string, OverwritePolicy>>({})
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
    setBusy(item.id)
    setFailure(null)
    try {
      await restoreTrash(item.id, policiesByItem[item.id] ?? 'refuse')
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
        setFailure(`${result.removed} itens removidos; ${result.failed} falharam e serão tentados de novo`)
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
          <View style={styles.headerActions}>
            {confirmEmpty ? (
              <View style={styles.confirmRow}>
                <GhostButton
                  title={busy === 'empty' ? 'Esvaziando…' : 'Confirmar'}
                  tone="danger"
                  compact
                  onPress={() => void clear()}
                  disabled={busy !== null}
                />
                <GhostButton title="Cancelar" compact onPress={() => setConfirmEmpty(false)} />
              </View>
            ) : (
              <GhostButton
                title="Esvaziar"
                icon="trash-outline"
                tone="danger"
                compact
                disabled={items.length === 0 || busy !== null}
                onPress={() => setConfirmEmpty(true)}
              />
            )}
          </View>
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
            contentContainerStyle={{ gap: 10, paddingBottom: spacing.md }}
            ListEmptyComponent={
              <EmptyState
                icon="trash-outline"
                title="A lixeira está vazia."
                description="Itens apagados aparecem aqui e podem ser restaurados para a pasta original."
              />
            }
            renderItem={({ item }) => (
              <Card style={{ gap: 10 }}>
                <View style={{ gap: 3 }}>
                  <Text style={styles.name} numberOfLines={2}>
                    {safeDisplayName(item.root)}:{safeDisplayName(item.path)}
                  </Text>
                  <Text style={styles.meta}>
                    {item.kind === 'directory' ? 'pasta' : formatSize(item.size)} · apagado em{' '}
                    {formatDate(item.deleted_at_ms)} · expira em {formatDate(item.expires_at_ms)}
                  </Text>
                </View>
                <Select
                  label="Conflito ao restaurar"
                  value={policiesByItem[item.id] ?? 'refuse'}
                  options={policies}
                  onChange={(value) =>
                    setPoliciesByItem((previous) => ({ ...previous, [item.id]: value }))
                  }
                  style={{ maxWidth: 260 }}
                />
                <View style={styles.actions}>
                  <PrimaryButton
                    title={busy === item.id ? 'Restaurando…' : 'Restaurar'}
                    icon="arrow-undo-outline"
                    compact
                    loading={busy === item.id}
                    disabled={busy !== null}
                    onPress={() => void restore(item)}
                  />
                </View>
              </Card>
            )}
            ListFooterComponent={
              nextCursor ? (
                <PrimaryButton
                  title={loadingMore ? 'Carregando…' : 'Carregar mais'}
                  loading={loadingMore}
                  disabled={busy !== null}
                  onPress={() => void loadMore()}
                  style={{ marginTop: 8 }}
                />
              ) : undefined
            }
          />
        )}
      </View>
    </View>
  )
}

function makeStyles(colors: AppColors) {
  return StyleSheet.create({
    root: { flex: 1 },
    list: { flex: 1, borderRadius: radii.lg, overflow: 'hidden' },
    content: { flex: 1, paddingHorizontal: spacing.md, paddingTop: spacing.md, gap: 12 },
    toolbar: { flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
    confirmRow: { flexDirection: 'row', gap: 4, alignItems: 'center' },
    headerActions: { flexDirection: 'row', gap: 4, alignItems: 'center', flexWrap: 'wrap', justifyContent: 'flex-end', marginLeft: 'auto' },
    name: { color: colors.ink, fontSize: 14, fontFamily: 'monospace' },
    meta: { color: colors.muted, fontSize: 12, lineHeight: 17 },
    label: { color: colors.muted, fontSize: 12, fontFamily: fonts.bold },
    actions: { flexDirection: 'row', justifyContent: 'flex-end' },
  })
}
