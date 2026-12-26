import { Ionicons } from '@expo/vector-icons'
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef } from 'react'
import { FlatList, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import {
  cancelSearch,
  formatSize,
  friendlyError,
  searchFiles,
  type RootInfo,
  type SearchItem,
  type SearchPage,
} from '../api'
import { safeDisplayName } from '../fileMeta'
import { useAppTheme } from '../ThemeProvider'
import { fonts, spacing, type AppColors } from '../theme'
import { IconButton, Notice, SearchField, Spinner } from './ui'

function makeSearchId(): string {
  const random =
    (globalThis.crypto as { randomUUID?: () => string } | undefined)?.randomUUID?.() ??
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
  return `topo-${random}`.slice(0, 64)
}

/** Busca inline aberta pela lupa do topo, sem modal e sem trocar a aba ativa. */
export function HeaderSearch({
  roots,
  initialRoot,
  focusRequest = 0,
  onClose,
  onOpenResult,
}: {
  roots: RootInfo[]
  initialRoot: string
  focusRequest?: number
  onClose: () => void
  onOpenResult: (root: string, item: SearchItem) => void
}) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const [query, setQuery] = useState('')
  const [root, setRoot] = useState(initialRoot)
  const [page, setPage] = useState<SearchPage | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [searchId] = useState(makeSearchId)
  const controller = useRef<AbortController | null>(null)
  const generation = useRef(0)
  const inputRef = useRef<ComponentRef<typeof TextInput>>(null)

  useEffect(() => {
    if (!root) {
      const fallback = initialRoot || roots[0]?.name || ''
      if (fallback) setRoot(fallback)
    }
  }, [initialRoot, roots, root])

  useEffect(() => {
    const timer = setTimeout(() => inputRef.current?.focus(), focusRequest ? 30 : 60)
    return () => clearTimeout(timer)
  }, [focusRequest])

  const runSearch = useCallback(
    async (reset: boolean, cursor?: string | null) => {
      const text = query.trim()
      if (!text || !root) {
        controller.current?.abort()
        setPage(null)
        setLoading(false)
        setError(null)
        return
      }
      controller.current?.abort()
      const active = new AbortController()
      controller.current = active
      const currentGeneration = ++generation.current
      setLoading(true)
      setError(null)
      if (reset) setPage(null)
      try {
        const result = await searchFiles(
          root,
          {
            query: text,
            mode: 'name',
            path: '',
            cursor,
            searchId,
            generation: currentGeneration,
            limit: 50,
          },
          active.signal,
        )
        if (currentGeneration !== generation.current) return
        setPage((previous) =>
          reset || !cursor
            ? result
            : previous
              ? { ...result, items: [...previous.items, ...result.items] }
              : result,
        )
      } catch (caught) {
        if (active.signal.aborted || currentGeneration !== generation.current) return
        setError(friendlyError(caught, 'falha inesperada na busca'))
      } finally {
        if (currentGeneration === generation.current) setLoading(false)
      }
    },
    [query, root, searchId],
  )

  useEffect(() => {
    if (!query.trim()) {
      controller.current?.abort()
      generation.current += 1
      setPage(null)
      setLoading(false)
      setError(null)
      return
    }
    const timer = setTimeout(() => void runSearch(true), 300)
    return () => clearTimeout(timer)
  }, [query, runSearch])

  useEffect(() => {
    return () => {
      controller.current?.abort()
      if (generation.current > 0) void cancelSearch(searchId).catch(() => undefined)
    }
  }, [searchId])

  function clearQuery() {
    setQuery('')
    setPage(null)
    setError(null)
    controller.current?.abort()
    generation.current += 1
    inputRef.current?.focus()
  }

  const rootLabel = root || roots[0]?.name || ''

  return (
    <View style={styles.root}>
      <View style={styles.barRow}>
        <SearchField
          value={query}
          onChangeText={setQuery}
          placeholder="Buscar arquivos…"
          onClear={clearQuery}
          inputRef={inputRef}
          returnKeyType="search"
          onSubmitEditing={() => void runSearch(true)}
          autoFocus
          style={styles.searchBar}
        />
        <IconButton icon="close" label="Fechar busca" onPress={onClose} />
      </View>
      {!query.trim() ? (
        <View style={styles.empty}>
          <Ionicons name="search-outline" size={26} color={colors.faint} />
          <Text style={[styles.emptyText, { color: colors.muted }]}>
            {rootLabel ? `Digite para buscar em ${safeDisplayName(rootLabel)}` : 'Digite para buscar arquivos'}
          </Text>
        </View>
      ) : error ? (
        <View style={styles.noticeWrap}>
          <Notice text={error} tone="error" />
        </View>
      ) : loading && !page ? (
        <Spinner label="Buscando arquivos…" />
      ) : (
        <FlatList
          data={page?.items ?? []}
          keyExtractor={(item) => `${item.kind}:${item.path}`}
          contentContainerStyle={styles.listContent}
          keyboardShouldPersistTaps="handled"
          ListHeaderComponent={
            page ? (
              <Text style={[styles.count, { color: colors.muted }]}>
                {page.items.length} resultado(s) para “{query.trim()}” em {safeDisplayName(root)}
                {page.truncated ? ' · resultado parcial' : ''}
              </Text>
            ) : undefined
          }
          ListEmptyComponent={
            !loading ? (
              <View style={styles.noticeWrap}>
                <Notice text="Nenhum arquivo encontrado com esse termo." />
              </View>
            ) : undefined
          }
          renderItem={({ item }) => (
            <Pressable
              testID={`header-search-result-${item.path}`}
              accessibilityRole="button"
              accessibilityLabel={`Abrir ${safeDisplayName(item.display_name || item.name)}`}
              onPress={() => onOpenResult(root, item)}
              style={({ pressed }) => [
                styles.row,
                { borderColor: colors.line },
                pressed && { opacity: 0.72 },
              ]}
            >
              <Ionicons
                name={item.kind === 'directory' ? 'folder-outline' : 'document-outline'}
                size={20}
                color={colors.accent}
              />
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={[styles.rowName, { color: colors.ink }]} numberOfLines={1}>
                  {safeDisplayName(item.display_name || item.name)}
                </Text>
                <Text style={[styles.rowMeta, { color: colors.muted }]} numberOfLines={1}>
                  {safeDisplayName(root)}:{safeDisplayName(item.path)} ·{' '}
                  {item.kind === 'directory' ? 'Pasta' : formatSize(item.size)}
                </Text>
              </View>
            </Pressable>
          )}
          ListFooterComponent={
            page?.next_cursor ? (
              <View style={styles.loadMore}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={loading ? 'Carregando…' : 'Carregar mais'}
                  disabled={loading}
                  onPress={() => void runSearch(false, page.next_cursor)}
                  style={styles.loadMoreButton}
                >
                  <Text style={[styles.loadMoreText, { color: colors.accent }]}>
                    {loading ? 'Carregando…' : 'Carregar mais'}
                  </Text>
                </Pressable>
              </View>
            ) : (
              <View style={{ height: 24 }} />
            )
          }
        />
      )}
    </View>
  )
}

function makeStyles(colors: AppColors) {
  return StyleSheet.create({
    root: { flex: 1 },
    barRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      paddingHorizontal: spacing.md,
      paddingTop: spacing.md,
      paddingBottom: 6,
    },
    searchBar: { flex: 1, minWidth: 0 },
    empty: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      padding: spacing.xl,
      gap: 8,
    },
    emptyText: { fontSize: 13, textAlign: 'center' },
    noticeWrap: { paddingHorizontal: spacing.md, paddingTop: 10 },
    listContent: { paddingHorizontal: spacing.md, paddingBottom: 24 },
    count: { fontSize: 11.5, paddingTop: 10, paddingBottom: 4 },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingVertical: 10,
      borderBottomWidth: 1,
    },
    rowName: { fontSize: 14, fontFamily: fonts.bold },
    rowMeta: { fontSize: 11.5, marginTop: 2 },
    loadMore: { paddingVertical: 16, alignItems: 'center' },
    loadMoreButton: { paddingHorizontal: 16, paddingVertical: 10 },
    loadMoreText: { fontSize: 13, fontFamily: fonts.bold },
  })
}
