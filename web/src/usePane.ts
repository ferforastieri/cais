import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import {
  ApiFailure,
  entriesUrl,
  friendlyError,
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
    return { message: friendlyError(error, 'falha ao ler a pasta'), status: error.status }
  }
  return {
    message: friendlyError(error, 'falha inesperada ao ler a pasta'),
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
  // A seleção é guardada pelo nome da entrada, não pela posição. Uma leitura
  // nova pode inserir ou remover itens antes dela; o nome reencontra o mesmo
  // item depois do refresh.
  const [selectedName, setSelectedName] = useState<string | null>(null)
  const [refreshKey, setRefreshKey] = useState(0)
  const request = useRef(0)

  const hasRoot = roots.some((item) => item.name === root)
  const resolvedRoot = hasRoot
    ? root
    : roots[Math.min(preferredRoot, Math.max(0, roots.length - 1))]?.name || ''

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

  const entries = useMemo(() => page?.entries ?? [], [page])
  const selectedIndex = selectedName
    ? entries.findIndex((entry) => entry.name === selectedName)
    : -1
  const selectedEntry = selectedIndex >= 0 ? entries[selectedIndex] : null

  // Se o item selecionado sumiu (remoção ou renomeio feito fora do app), a
  // posição antiga não aponta para o vizinho: a seleção fica vazia e a tela
  // avisa. O nome é mantido para reencontrar o item se ele voltar.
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

  /// Reconexão não recarrega a página: refaz a leitura do mesmo caminho e
  /// mantém a seleção para o usuário continuar de onde parou.
  const reconnect = useCallback(() => {
    if (!resolvedRoot) {
      return
    }
    request.current += 1
    setLoading(true)
    setLoadingMore(false)
    setFailure(null)
    setRefreshKey((value) => value + 1)
  }, [resolvedRoot])

  const navigate = useCallback(
    (next: string) => {
      if (next === path) {
        return
      }
      request.current += 1
      setLoading(true)
      setLoadingMore(false)
      setFailure(null)
      setPath(next)
      setSelectedName(null)
    },
    [path],
  )

  const changeRoot = useCallback((next: string) => {
    request.current += 1
    setLoading(true)
    setLoadingMore(false)
    setFailure(null)
    setRoot(next)
    setPath('')
    setSelectedName(null)
  }, [])

  const select = useCallback(
    (index: number) => {
      const entry = entries[Math.max(0, Math.min(index, entries.length - 1))]
      setSelectedName(entry?.name ?? null)
    },
    [entries],
  )

  const clearSelection = useCallback(() => {
    setSelectedName(null)
  }, [])

  /// Move a identidade da seleção quando um rename do próprio app troca o
  /// nome; o refresh seguinte reencontra o item pelo nome novo.
  const rekeySelection = useCallback((oldName: string, newName: string) => {
    setSelectedName((current) => (current === oldName ? newName : current))
  }, [])

  const loadMore = useCallback(async () => {
    if (!page?.next_cursor || loadingMore || loading) {
      return
    }
    const generation = request.current
    const loadRoot = resolvedRoot
    const loadPath = path
    setLoadingMore(true)
    try {
      const next = await getJson<DirectoryPage>(
        entriesUrl(loadRoot, loadPath, page.next_cursor),
      )
      if (generation !== request.current) {
        return
      }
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
      if (generation === request.current) {
        setFailure(failureOf(error))
      }
    } finally {
      if (generation === request.current) {
        setLoadingMore(false)
      }
    }
  }, [page, loading, loadingMore, resolvedRoot, path])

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
    selectionNotice,
    setRoot: changeRoot,
    navigate,
    refresh,
    reconnect,
    select,
    clearSelection,
    rekeySelection,
    loadMore,
    patchEntry,
  }
}
