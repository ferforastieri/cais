import { useCallback, useEffect, useRef, useState } from 'react'

import {
  ApiFailure,
  entriesUrl,
  getJson,
  type DirectoryPage,
  type Entry,
  type RootInfo,
} from './api'

export type PaneFailure = {
  message: string
  status: number | null
}

export type PaneController = ReturnType<typeof usePane>

function failureOf(error: unknown): PaneFailure {
  if (error instanceof ApiFailure) {
    return { message: error.message, status: error.status }
  }
  return {
    message: error instanceof Error ? error.message : 'falha inesperada ao ler a pasta',
    status: null,
  }
}

export function usePane(roots: RootInfo[], preferredRoot: number) {
  const [root, setRoot] = useState('')
  const [path, setPath] = useState('')
  const [page, setPage] = useState<DirectoryPage | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [failure, setFailure] = useState<PaneFailure | null>(null)
  const [selectedIndex, setSelectedIndex] = useState(-1)
  const [refreshKey, setRefreshKey] = useState(0)
  const request = useRef(0)

  const resolvedRoot =
    root || roots[Math.min(preferredRoot, Math.max(0, roots.length - 1))]?.name || ''

  useEffect(() => {
    if (!resolvedRoot) {
      return
    }
    let active = true
    const current = ++request.current

    getJson<DirectoryPage>(entriesUrl(resolvedRoot, path))
      .then((payload) => {
        if (active && current === request.current) {
          setPage(payload)
        }
      })
      .catch((error) => {
        if (active && current === request.current) {
          setFailure(failureOf(error))
          setPage(null)
        }
      })
      .finally(() => {
        if (active && current === request.current) {
          setLoading(false)
        }
      })

    return () => {
      active = false
    }
  }, [resolvedRoot, path, refreshKey])

  const entries = page?.entries ?? []
  const selectedEntry = selectedIndex >= 0 ? (entries[selectedIndex] ?? null) : null

  const refresh = useCallback(() => {
    setLoading(true)
    setFailure(null)
    setSelectedIndex(-1)
    setRefreshKey((value) => value + 1)
  }, [])

  const navigate = useCallback(
    (next: string) => {
      if (next === path) {
        return
      }
      setLoading(true)
      setFailure(null)
      setPath(next)
      setSelectedIndex(-1)
    },
    [path],
  )

  const changeRoot = useCallback((next: string) => {
    setLoading(true)
    setFailure(null)
    setRoot(next)
    setPath('')
    setSelectedIndex(-1)
  }, [])

  const select = useCallback(
    (index: number) => {
      setSelectedIndex(Math.max(-1, Math.min(index, entries.length - 1)))
    },
    [entries.length],
  )

  const clearSelection = useCallback(() => setSelectedIndex(-1), [])

  const loadMore = useCallback(async () => {
    if (!page?.next_cursor || loadingMore || loading) {
      return
    }
    setLoadingMore(true)
    try {
      const next = await getJson<DirectoryPage>(entriesUrl(root, path, page.next_cursor))
      setPage((previous) => {
        if (!previous) {
          return next
        }
        const known = new Set(previous.entries.map((entry) => entry.name))
        return {
          ...previous,
          entries: [...previous.entries, ...next.entries.filter((entry) => !known.has(entry.name))],
          next_cursor: next.next_cursor,
        }
      })
    } catch (error) {
      setFailure(failureOf(error))
    } finally {
      setLoadingMore(false)
    }
  }, [page, loading, loadingMore, root, path])

  const patchEntry = useCallback(
    (entryPath: string, patch: Partial<Entry>) => {
      const prefix = path ? `${path}/` : ''
      if (prefix && !entryPath.startsWith(prefix)) {
        return
      }
      const name = prefix ? entryPath.slice(prefix.length) : entryPath
      if (name.includes('/')) {
        return
      }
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
    setRoot: changeRoot,
    navigate,
    refresh,
    select,
    clearSelection,
    loadMore,
    patchEntry,
  }
}
