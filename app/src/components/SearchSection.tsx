import { Ionicons } from '@expo/vector-icons'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { FlatList, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import {
  cancelSearch,
  formatSize,
  friendlyError,
  searchFiles,
  type SearchItem,
  type SearchPage,
} from '../api'
import { safeDisplayName } from '../fileMeta'
import { useAppTheme } from '../ThemeProvider'
import { radii, spacing, type AppColors } from '../theme'
import { Card, GhostButton, Notice, PrimaryButton, SectionHeader, SegmentedControl, Spinner } from './ui'

function makeSearchId(): string {
  const random =
    (globalThis.crypto as { randomUUID?: () => string } | undefined)?.randomUUID?.() ??
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
  return `busca-${random}`.slice(0, 64)
}

function truncationMessage(page: SearchPage): string | null {
  if (page.cancelled || page.reason === 'cancelada') return null
  switch (page.reason) {
    case 'tempo':
      return 'A busca passou do tempo máximo e devolveu o que encontrou até parar.'
    case 'limite':
      return 'A busca atingiu o limite de resultados. Refine o termo para ver menos.'
    case 'entradas':
      return 'Uma pasta tem entradas demais e foi lida só até o limite. Refine a busca ou procure dentro de uma subpasta.'
    case 'profundidade':
      return 'A busca parou na profundidade máxima de pastas. Abra uma subpasta para procurar mais fundo.'
    case 'arquivo_grande':
      return 'Há arquivo maior que o limite de leitura e só o começo dele foi buscado.'
    case 'permissao':
      return 'Há itens sem permissão de leitura que ficaram fora do resultado.'
    default:
      return null
  }
}

function skippedMessage(page: SearchPage): string | null {
  const parts: string[] = []
  if ((page.stats.skipped_depth ?? 0) > 0) parts.push(`${page.stats.skipped_depth} pasta(s) além da profundidade máxima`)
  if (page.stats.files_capped > 0) parts.push(`${page.stats.files_capped} arquivo(s) lidos só até o limite`)
  if ((page.stats.skipped_permissions ?? 0) > 0) parts.push(`${page.stats.skipped_permissions} item(ns) sem permissão`)
  return parts.length > 0 ? `Ficaram fora: ${parts.join(' · ')}.` : null
}

export function SearchSection({
  root,
  path,
  onOpen,
}: {
  root: string
  path: string
  onOpen: (item: SearchItem) => void
}) {
  const { colors } = useAppTheme()
  const styles = useMemo(() => makeStyles(colors), [colors])
  const [query, setQuery] = useState('')
  const [mode, setMode] = useState<'name' | 'content'>('name')
  const [page, setPage] = useState<SearchPage | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [stopped, setStopped] = useState(false)
  const [searchId] = useState(makeSearchId)
  const controller = useRef<AbortController | null>(null)
  const generation = useRef(0)

  const runSearch = useCallback(
    async (reset: boolean, cursor?: string | null) => {
      const text = query.trim()
      if (!text) {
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
      setStopped(false)
      if (reset) setPage(null)
      try {
        const result = await searchFiles(
          root,
          {
            query: text,
            mode,
            path,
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
    [mode, path, query, root, searchId],
  )

  useEffect(() => {
    if (!query.trim()) return
    const timer = setTimeout(() => void runSearch(true), 300)
    return () => clearTimeout(timer)
  }, [query, runSearch])

  useEffect(() => {
    return () => {
      controller.current?.abort()
      if (generation.current > 0) void cancelSearch(searchId).catch(() => undefined)
    }
  }, [searchId])

  function stop() {
    setStopped(true)
    void cancelSearch(searchId).catch(() => undefined)
  }

  return (
    <View style={styles.root}>
      <SectionHeader
        title="Busca"
        subtitle={`em ${root}:${path || '/'}`}
        right={<GhostButton title="Parar" icon="stop-outline" compact onPress={stop} disabled={!loading} />}
      />
      <View style={styles.content}>
        <Card style={styles.form}>
          <Text style={styles.label}>Buscar por</Text>
          <SegmentedControl
            value={mode}
            options={[
              { value: 'name', label: 'Nome' },
              { value: 'content', label: 'Conteúdo' },
            ]}
            onChange={setMode}
          />
          <View style={styles.searchRow}>
            <TextInput
              value={query}
              onChangeText={(value) => {
                setQuery(value)
                if (!value.trim()) {
                  controller.current?.abort()
                  generation.current += 1
                  setPage(null)
                  setLoading(false)
                  setError(null)
                  setStopped(false)
                }
              }}
              placeholder={mode === 'name' ? 'nome, *.rs, relat?rio' : 'texto dentro dos arquivos'}
              placeholderTextColor={colors.faint}
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="search"
              onSubmitEditing={() => void runSearch(true)}
              style={[styles.input, { backgroundColor: colors.panel2, borderColor: colors.line, color: colors.ink }]}
            />
            <PrimaryButton
              title={loading ? 'Buscando…' : 'Buscar'}
              icon="search-outline"
              compact
              loading={loading}
              onPress={() => void runSearch(true)}
              disabled={!query.trim()}
            />
          </View>
        </Card>

        {error ? <Notice text={error} tone="error" /> : null}
        {stopped && loading ? <Notice text="Parando a busca e devolvendo o que já foi encontrado…" /> : null}

        {page ? (
          <View style={styles.summary}>
            <Text style={styles.summaryText}>
              {page.items.length} resultado(s) em {page.elapsed_ms} ms · {page.stats.entries} entradas lidas
              {page.truncated ? ' · resultado parcial' : ''}
            </Text>
            {truncationMessage(page) ? (
              <Notice text={truncationMessage(page) ?? ''} tone="warning" icon="warning-outline" />
            ) : null}
            {skippedMessage(page) ? <Notice text={skippedMessage(page) ?? ''} /> : null}
          </View>
        ) : null}

        {loading && !page ? <Spinner label="Buscando arquivos…" /> : null}
        {!loading && !page && query.trim() === '' ? (
          <Notice text="Digite um nome, padrão com * ou ? ou texto para buscar dentro dos arquivos." />
        ) : null}

        {page ? (
          <FlatList
            data={page.items}
            keyExtractor={(item) => `${item.kind}:${item.path}`}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={{ gap: 8, paddingBottom: 40 }}
            ListEmptyComponent={
              !loading ? <Notice text="Nenhum arquivo encontrado com esse termo." /> : undefined
            }
            renderItem={({ item }) => (
              <Pressable
                onPress={() => onOpen(item)}
                style={({ pressed }) => [
                  styles.result,
                  { backgroundColor: colors.panel, borderColor: colors.line, opacity: pressed ? 0.75 : 1 },
                ]}
              >
                <Ionicons
                  name={item.kind === 'directory' ? 'folder-outline' : 'document-text-outline'}
                  size={21}
                  color={colors.accent}
                />
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={styles.resultName} numberOfLines={1}>
                    {safeDisplayName(item.display_name || item.name)}
                  </Text>
                  <Text style={styles.resultPath} numberOfLines={1}>
                    {root}:{safeDisplayName(item.path)} · {item.kind === 'directory' ? 'Pasta' : formatSize(item.size)}
                  </Text>
                  {item.matches.slice(0, 3).map((match) => (
                    <Text key={match.line} style={styles.match} numberOfLines={2}>
                      {match.line}: {match.text}
                    </Text>
                  ))}
                  {item.matches_truncated ? (
                    <Text style={styles.matchNote}>Mais trechos neste arquivo.</Text>
                  ) : null}
                </View>
                <Ionicons name="chevron-forward" size={16} color={colors.faint} />
              </Pressable>
            )}
            ListFooterComponent={
              page.next_cursor ? (
                <PrimaryButton
                  title={loading ? 'Carregando…' : 'Carregar mais'}
                  loading={loading}
                  onPress={() => void runSearch(false, page.next_cursor)}
                  style={{ marginTop: 8 }}
                />
              ) : undefined
            }
          />
        ) : null}
      </View>
    </View>
  )
}

function makeStyles(colors: AppColors) {
  return StyleSheet.create({
    root: { flex: 1 },
    content: { flex: 1, paddingHorizontal: spacing.md, gap: 12, paddingBottom: 12 },
    form: { gap: 10 },
    label: { color: colors.muted, fontSize: 12, fontWeight: '700' },
    searchRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    input: {
      flex: 1,
      borderWidth: 1,
      borderRadius: radii.md,
      paddingHorizontal: 12,
      paddingVertical: 11,
      fontSize: 14,
    },
    summary: { gap: 8 },
    summaryText: { color: colors.muted, fontSize: 12 },
    result: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 11,
      borderWidth: 1,
      borderRadius: radii.lg,
      padding: 12,
    },
    resultName: { color: colors.ink, fontSize: 14, fontWeight: '800' },
    resultPath: { color: colors.muted, fontSize: 12, marginTop: 2 },
    match: { color: colors.muted, fontSize: 11.5, fontFamily: 'monospace', marginTop: 4 },
    matchNote: { color: colors.faint, fontSize: 11, marginTop: 3 },
  })
}
