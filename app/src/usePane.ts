import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ApiFailure,
  ENTRIES_PAGE_SIZE,
  entriesUrl,
  friendlyError,
  getJson,
  type DirectoryPage,
  type Entry,
  type RootInfo,
} from './api'

export type PaneFailure = { message: string; status: number | null }
export type PaneController = ReturnType<typeof usePane>

export type PaneOptions = {
  sort?: 'name' | 'modified' | 'size'
  order?: 'asc' | 'desc'
  ext?: string | null
  enabled?: boolean
}

function failureOf(error: unknown): PaneFailure {
  if (error instanceof ApiFailure) {
    return { message: friendlyError(error, 'falha ao ler a pasta'), status: error.status }
  }
  return { message: friendlyError(error, 'falha inesperada ao ler a pasta'), status: null }
}

export function usePane(
  roots: RootInfo[],
  preferredRoot: number,
  options: PaneOptions = {},
) {
  const { sort = 'name', order = 'asc', ext = null, enabled = true } = options
  const [root, setRootState] = useState('')
  const [path, setPath] = useState('')
  const [page, setPage] = useState<DirectoryPage | null>(null)
  const [loading, setLoading] = useState(enabled)
  const [loadingMore, setLoadingMore] = useState(false)
  const [failure, setFailure] = useState<PaneFailure | null>(null)
  const [selectedName, setSelectedName] = useState<string | null>(null)
  const [refreshKey, setRefreshKey] = useState(0)
  const request = useRef(0)
  const previousKey = useRef<string | null>(null)

  const hasRoot = roots.some((item) => item.name === root)
  const resolvedRoot = hasRoot
    ? root
    : roots[Math.min(preferredRoot, Math.max(0, roots.length - 1))]?.name || ''

  useEffect(() => {
    if (!resolvedRoot || (root && !hasRoot)) {
      request.current++
      setPage(null)
      setSelectedName(null)
      setRootState("")
      setPath("")
    }
  }, [hasRoot, resolvedRoot, root])
  useEffect(() => {
    if (!enabled || !resolvedRoot) {
      if (!resolvedRoot) setLoading(false)
      return
    }
    const key = `${resolvedRoot}\0${path}\0${sort}\0${order}\0${ext ?? ''}`
    if (previousKey.current !== key) {
      previousKey.current = key
      // Troca de pasta, raiz, ordenação ou filtro começa do zero para não
      // misturar páginas de consultas diferentes na memória.
      setPage(null)
      setSelectedName(null)
    }
    const controller = new AbortController()
    let active = true
    const current = ++request.current
    setLoading(true)
    setFailure(null)
    getJson<DirectoryPage>(
      entriesUrl(resolvedRoot, path, {
        sort,
        order,
        ext,
        limit: ENTRIES_PAGE_SIZE,
      }),
      controller.signal,
    )
      .then((payload) => {
        if (active && current === request.current) {
          setPage(payload)
        }
      })
      .catch((error) => {
        if (!active || controller.signal.aborted) return
        if (current === request.current) {
          setFailure(failureOf(error))
          setPage(null)
        }
      })
      .finally(() => {
        if (active && current === request.current) setLoading(false)
      })
    return () => {
      active = false
      controller.abort()
    }
  }, [enabled, ext, order, path, refreshKey, resolvedRoot, sort])

  const entries = useMemo(() => page?.entries ?? [], [page])
  const selectedIndex = selectedName ? entries.findIndex((entry) => entry.name === selectedName) : -1
  const selectedEntry = selectedIndex >= 0 ? entries[selectedIndex] ?? null : null
  const selectionNotice =
    selectedName && page && !loading && selectedIndex < 0
      ? 'O item selecionado não está mais nesta pasta; a seleção foi limpa.'
      : null

  const refresh = useCallback(() => {
    request.current += 1
    setLoading(true)
    setLoadingMore(false)
    setFailure(null)
    setRefreshKey((value) => value + 1)
  }, [])

  const navigate = useCallback(
    (next: string) => {
      if (next === path) return
      request.current += 1
      setLoading(true)
      setLoadingMore(false)
      setFailure(null)
      setPage(null)
      setPath(next)
      setSelectedName(null)
    },
    [path],
  )

  const changeRoot = useCallback(
    (next: string) => {
      if (next === resolvedRoot && path === '') return
      request.current += 1
      setLoading(true)
      setLoadingMore(false)
      setFailure(null)
      setPage(null)
      setRootState(next)
      setPath('')
      setSelectedName(null)
    },
    [path, resolvedRoot],
  )

  const select = useCallback(
    (index: number) => {
      const entry = entries[Math.max(0, Math.min(index, entries.length - 1))]
      setSelectedName(entry?.name ?? null)
    },
    [entries],
  )
  const selectEntry = useCallback((entry: Entry | null) => {
    setSelectedName(entry?.name ?? null)
  }, [])
  const clearSelection = useCallback(() => setSelectedName(null), [])
  const rekeySelection = useCallback((oldName: string, newName: string) => {
    setSelectedName((current) => (current === oldName ? newName : current))
  }, [])

  const loadMore = useCallback(async () => {
    if (!enabled || !page?.next_cursor || loadingMore || loading) return
    const generation = request.current
    const loadRoot = resolvedRoot
    const loadPath = path
    setLoadingMore(true)
    try {
      const next = await getJson<DirectoryPage>(
        entriesUrl(loadRoot, loadPath, {
          cursor: page.next_cursor,
          sort,
          order,
          ext,
          limit: ENTRIES_PAGE_SIZE,
        }),
      )
      if (generation !== request.current) return
      setPage((previous) => {
        if (!previous) return next
        const known = new Set(previous.entries.map((entry) => entry.name))
        return {
          ...previous,
          entries: [
            ...previous.entries,
            ...next.entries.filter((entry) => !known.has(entry.name)),
          ],
          next_cursor: next.next_cursor,
        }
      })
    } catch (error) {
      if (generation === request.current) setFailure(failureOf(error))
    } finally {
      if (generation === request.current) setLoadingMore(false)
    }
  }, [enabled, ext, loading, loadingMore, order, page, path, resolvedRoot, sort])

  const patchEntry = useCallback(
    (entryPath: string, patch: Partial<Entry>) => {
      const prefix = path ? `${path}/` : ''
      if (prefix && !entryPath.startsWith(prefix)) return
      const name = prefix ? entryPath.slice(prefix.length) : entryPath
      if (name.includes('/')) return
      setPage((previous) =>
        previous
          ? {
              ...previous,
              entries: previous.entries.map((entry) =>
                entry.name === name ? { ...entry, ...patch } : entry,
              ),
            }
          : previous,
      )
    },
    [path],
  )

  return {
    root: resolvedRoot,
    path,
    page,
    entries,
    loading,
    loadingMore,
    failure,
    selectedIndex,
    selectedEntry,
    selectionNotice,
    setRoot: changeRoot,
    navigate,
    refresh,
    reconnect: refresh,
    select,
    selectEntry,
    clearSelection,
    rekeySelection,
    loadMore,
    patchEntry,
  }
}
