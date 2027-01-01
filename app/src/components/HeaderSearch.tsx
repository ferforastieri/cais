import { Ionicons } from '@expo/vector-icons'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentRef,
} from 'react'
import {
  Animated,
  Easing,
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from 'react-native'
import {
  cancelSearch,
  formatSize,
  friendlyError,
  searchFiles,
  type RootInfo,
  type SearchItem,
  type SearchPage,
} from '../api'
import { iconForEntry, safeDisplayName } from '../fileMeta'
import { useAppTheme } from '../ThemeProvider'
import { control, fonts, radii, spacing, type AppColors } from '../theme'
import { GhostButton, Notice, SearchField, Spinner } from './ui'

function makeSearchId(): string {
  const random =
    (globalThis.crypto as { randomUUID?: () => string } | undefined)?.randomUUID?.() ??
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
  return `topo-${random}`.slice(0, 64)
}

/** Estado compartilhado entre o campo inline do topo e o painel de resultados. */
export function useHeaderSearch({
  roots,
  initialRoot,
  onOpenResult,
}: {
  roots: RootInfo[]
  initialRoot: string
  onOpenResult: (root: string, item: SearchItem) => void
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [root, setRoot] = useState(initialRoot)
  const [page, setPage] = useState<SearchPage | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [searchId] = useState(makeSearchId)
  const controller = useRef<AbortController | null>(null)
  const generation = useRef(0)
  const inputRef = useRef<ComponentRef<typeof TextInput>>(null)
  const hadSearch = useRef(false)

  useEffect(() => {
    if (!root) {
      const fallback = initialRoot || roots[0]?.name || ''
      if (fallback) setRoot(fallback)
    }
  }, [initialRoot, roots, root])

  useEffect(() => {
    if (!open) return
    const timer = setTimeout(() => inputRef.current?.focus(), 60)
    return () => clearTimeout(timer)
  }, [open])

  const runSearch = useCallback(
    async (reset: boolean, cursor?: string | null) => {
      const text = query.trim()
      if (!open || !text || !root) {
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
      hadSearch.current = true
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
    [open, query, root, searchId],
  )

  useEffect(() => {
    if (!open || !query.trim()) {
      controller.current?.abort()
      generation.current += 1
      setPage(null)
      setLoading(false)
      setError(null)
      return
    }
    const timer = setTimeout(() => void runSearch(true), 300)
    return () => clearTimeout(timer)
  }, [open, query, runSearch])

  useEffect(() => {
    return () => {
      controller.current?.abort()
      if (hadSearch.current) void cancelSearch(searchId).catch(() => undefined)
    }
  }, [searchId])

  const openSearch = useCallback(() => {
    setOpen((wasOpen) => {
      if (!wasOpen) {
        setQuery('')
        setPage(null)
        setError(null)
      }
      return true
    })
  }, [])

  const closeSearch = useCallback(() => {
    controller.current?.abort()
    generation.current += 1
    setOpen(false)
    setQuery('')
    setPage(null)
    setError(null)
    setLoading(false)
    if (hadSearch.current) {
      hadSearch.current = false
      void cancelSearch(searchId).catch(() => undefined)
    }
  }, [searchId])
  useEffect(() => {
    if (root && !roots.some(item => item.name === root)) {
      closeSearch()
      setRoot(roots[0]?.name ?? "")
    }
  }, [root, roots, closeSearch])

  const clearQuery = useCallback(() => {
    setQuery('')
    setPage(null)
    setError(null)
    controller.current?.abort()
    generation.current += 1
    inputRef.current?.focus()
  }, [])

  const submit = useCallback(() => {
    void runSearch(true)
  }, [runSearch])

  const loadMore = useCallback(() => {
    if (loading || !page?.next_cursor) return
    void runSearch(false, page.next_cursor)
  }, [loading, page, runSearch])

  const retry = useCallback(() => {
    void runSearch(true)
  }, [runSearch])

  const openResult = useCallback(
    (resultRoot: string, item: SearchItem) => {
      closeSearch()
      onOpenResult(resultRoot, item)
    },
    [closeSearch, onOpenResult],
  )

  const rootLabel = root || roots[0]?.name || ''

  return {
    open,
    query,
    setQuery,
    root,
    rootLabel,
    page,
    loading,
    error,
    inputRef,
    openSearch,
    closeSearch,
    clearQuery,
    submit,
    loadMore,
    retry,
    openResult,
  }
}

export type HeaderSearchController = ReturnType<typeof useHeaderSearch>

/** Campo que se abre para o lado do ícone de busca, no próprio cabeçalho. */
export function HeaderSearchField({
  controller,
  targetWidth,
}: {
  controller: HeaderSearchController
  targetWidth: number
}) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const { open, query, setQuery, clearQuery, inputRef, submit, rootLabel } = controller
  const animation = useRef(new Animated.Value(0)).current

  useEffect(() => {
    if (!open) {
      animation.stopAnimation()
      animation.setValue(0)
      return
    }
    animation.setValue(0)
    Animated.timing(animation, {
      toValue: 1,
      duration: 240,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: false,
    }).start()
  }, [animation, open])

  if (!open) return null
  const width = Math.max(1, targetWidth)
  return (
    <Animated.View
      testID="header-search-field"
      style={[
        styles.fieldWrap,
        {
          width: animation.interpolate({
            inputRange: [0, 1],
            outputRange: [0, width],
          }),
        },
      ]}
    >
      <View style={[styles.fieldInner, { width }]}>
        <SearchField
          value={query}
          onChangeText={setQuery}
          placeholder="Buscar arquivos…"
          accessibilityLabel={`Buscar arquivos em ${rootLabel || 'todas as pastas'}`}
          onClear={clearQuery}
          inputRef={inputRef}
          returnKeyType="search"
          onSubmitEditing={submit}
          autoFocus
          style={styles.searchBar}
        />
      </View>
    </Animated.View>
  )
}

/** Painel flutuante de resultados sobre a tela atual, sem trocar de aba. */
export function HeaderSearchResults({
  controller,
  desktop,
  anchorLeft,
  anchorWidth,
}: {
  controller: HeaderSearchController
  desktop: boolean
  anchorLeft?: number
  anchorWidth?: number
}) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const { height } = useWindowDimensions()
  const {
    open,
    query,
    rootLabel,
    page,
    loading,
    error,
    clearQuery,
    loadMore,
    retry,
    openResult,
  } = controller

  if (!open || !query.trim()) return null
  const text = query.trim()
  const maxHeight = Math.min(desktop ? 440 : 380, Math.round(height * 0.52))

  return (
    <View
      testID="header-search-panel"
      style={[
        styles.panel,
        desktop
          ? [
              styles.panelDesktop,
              {
                left: anchorLeft ?? 26,
                width: anchorWidth ?? 460,
              },
            ]
          : styles.panelMobile,
        { backgroundColor: colors.panel, borderColor: colors.line },
      ]}
    >
      {error ? (
        <View style={styles.panelNotice}>
          <Notice text={error} tone="error" />
          <GhostButton title="Tentar de novo" icon="refresh-outline" tone="accent" compact onPress={retry} />
        </View>
      ) : loading && !page ? (
        <Spinner label="Buscando arquivos…" />
      ) : (
        <FlatList
          data={page?.items ?? []}
          keyExtractor={(item) => `${item.kind}:${item.path}`}
          style={{ maxHeight }}
          contentContainerStyle={styles.listContent}
          keyboardShouldPersistTaps="handled"
          ListHeaderComponent={
            <View style={styles.panelHead}>
              <Text style={[styles.count, { color: colors.muted }]} numberOfLines={2}>
                {page
                  ? `${page.items.length} resultado(s) para “${text}” em ${safeDisplayName(rootLabel)}${page.truncated ? ' · resultado parcial' : ''}`
                  : `Buscando por “${text}” em ${safeDisplayName(rootLabel)}…`}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Limpar busca"
                onPress={clearQuery}
                style={({ pressed }) => [
                  styles.panelClear,
                  { backgroundColor: colors.accentSoft, opacity: pressed ? 0.7 : 1 },
                ]}
              >
                <Ionicons name="close" size={15} color={colors.accent} />
              </Pressable>
            </View>
          }
          ListEmptyComponent={
            !loading ? (
              <View style={styles.emptyWrap}>
                <Notice text="Nenhum arquivo encontrado com esse termo." />
              </View>
            ) : undefined
          }
          renderItem={({ item }) => (
            <Pressable
              testID={`header-search-result-${item.path}`}
              accessibilityRole="button"
              accessibilityLabel={`Abrir ${safeDisplayName(item.display_name || item.name)}`}
              onPress={() => openResult(rootLabel, item)}
              style={({ pressed }) => [
                styles.row,
                { borderColor: colors.line },
                pressed && { opacity: 0.72 },
              ]}
            >
              <View style={[styles.rowIcon, { backgroundColor: colors.accentSoft }]}>
                <Ionicons
                  name={iconForEntry({ name: item.name, kind: item.kind })}
                  size={19}
                  color={colors.accent}
                />
              </View>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={[styles.rowName, { color: colors.ink }]} numberOfLines={1}>
                  {safeDisplayName(item.display_name || item.name)}
                </Text>
                <Text style={[styles.rowMeta, { color: colors.muted }]} numberOfLines={1}>
                  {safeDisplayName(rootLabel)}:{safeDisplayName(item.path)} ·{' '}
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
                  onPress={loadMore}
                  style={styles.loadMoreButton}
                >
                  <Text style={[styles.loadMoreText, { color: colors.accent }]}>
                    {loading ? 'Carregando…' : 'Carregar mais'}
                  </Text>
                </Pressable>
              </View>
            ) : undefined
          }
        />
      )}
    </View>
  )
}

function makeStyles(colors: AppColors) {
  return StyleSheet.create({
    fieldWrap: {
      height: control.height,
      minHeight: control.height,
      maxHeight: control.height,
      flexGrow: 0,
      flexShrink: 0,
      overflow: 'hidden',
      justifyContent: 'center',
    },
    fieldInner: {
      height: control.height,
      minHeight: control.height,
      justifyContent: 'center',
      alignSelf: 'flex-end',
    },
    searchBar: {
      flex: 1,
      minWidth: 0,
      height: control.height,
      minHeight: control.height,
    },
    panel: {
      position: 'absolute',
      zIndex: 40,
      elevation: 14,
      borderWidth: 1,
      borderRadius: radii.lg,
      padding: 10,
      gap: 6,
      shadowColor: '#000000',
      shadowOpacity: 0.32,
      shadowRadius: 22,
      shadowOffset: { width: 0, height: 10 },
    },
    panelDesktop: { top: -6, width: 460 },
    panelMobile: { top: -4, left: 10, right: 10 },
    panelHead: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      paddingBottom: 4,
    },
    panelClear: {
      width: control.height,
      height: control.height,
      borderRadius: control.radius,
      alignItems: 'center',
      justifyContent: 'center',
    },
    panelNotice: { gap: 8, padding: 4 },
    count: { flex: 1, fontSize: 11.5, lineHeight: 16 },
    listContent: { paddingBottom: 4 },
    emptyWrap: { paddingTop: 6 },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingVertical: 9,
      paddingHorizontal: 2,
      borderBottomWidth: 1,
    },
    rowIcon: {
      width: 36,
      height: 36,
      borderRadius: 11,
      alignItems: 'center',
      justifyContent: 'center',
    },
    rowName: { fontSize: 14, fontFamily: fonts.bold },
    rowMeta: { fontSize: 11.5, marginTop: 2 },
    loadMore: { paddingVertical: 10, alignItems: 'center' },
    loadMoreButton: {
      height: control.height,
      borderRadius: control.radius,
      paddingHorizontal: 14,
      alignItems: 'center',
      justifyContent: 'center',
    },
    loadMoreText: { fontSize: 13, fontFamily: fonts.bold },
  })
}
