import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'

import {
  cancelSearch,
  formatSize,
  friendlyError,
  searchFiles,
  type SearchItem,
  type SearchPage,
} from './api'
import { safeDisplayName } from './display'

type Props = {
  root: string
  path: string
  onClose: () => void
  onOpen: (item: SearchItem) => void
}

function makeSearchId(): string {
  const random =
    globalThis.crypto?.randomUUID?.() ??
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
  return `busca-${random}`.slice(0, 64)
}

function messageFor(error: unknown): string {
  return friendlyError(error, 'falha inesperada na busca')
}

function hasGlob(value: string): boolean {
  return value.includes('*') || value.includes('?') || value.includes('[')
}

function Highlighted({ text, query }: { text: string; query: string }): ReactNode {
  if (!query || hasGlob(query)) {
    return <>{text}</>
  }

  const lower = text.toLocaleLowerCase()
  const needle = query.toLocaleLowerCase()
  if (!needle) {
    return <>{text}</>
  }

  const pieces: ReactNode[] = []
  let position = 0
  let key = 0

  while (position < text.length) {
    const found = lower.indexOf(needle, position)
    if (found === -1) {
      pieces.push(text.slice(position))
      break
    }
    if (found > position) {
      pieces.push(text.slice(position, found))
    }
    pieces.push(
      <mark key={key} className="rounded bg-cais-accent/20 px-0.5 text-inherit">
        {text.slice(found, found + needle.length)}
      </mark>,
    )
    key += 1
    position = found + needle.length
  }

  return <>{pieces}</>
}

function truncationMessage(page: SearchPage): string | null {
  if (page.cancelled || page.reason === 'cancelada') {
    return null
  }
  if (page.reason === 'tempo') {
    return 'A busca passou do tempo máximo e devolveu o que encontrou até parar.'
  }
  if (page.reason === 'limite') {
    return 'A busca atingiu o limite de resultados. Refine o termo para ver menos.'
  }
  if (page.reason === 'entradas') {
    return 'Uma pasta tem entradas demais e foi lida só até o limite. Refine a busca ou procure dentro de uma subpasta.'
  }
  if (page.reason === 'profundidade') {
    return 'A busca parou na profundidade máxima de pastas. Abra uma subpasta para procurar mais fundo.'
  }
  if (page.reason === 'arquivo_grande') {
    return 'Há arquivo maior que o limite de leitura e só o começo dele foi buscado.'
  }
  if (page.reason === 'permissao') {
    return 'Há itens sem permissão de leitura que ficaram fora do resultado.'
  }
  return null
}

function skippedMessage(page: SearchPage): string | null {
  const parts: string[] = []
  if ((page.stats.skipped_depth ?? 0) > 0) {
    parts.push(`${page.stats.skipped_depth} pasta(s) além da profundidade máxima`)
  }
  if (page.stats.files_capped > 0) {
    parts.push(`${page.stats.files_capped} arquivo(s) lidos só até o limite`)
  }
  if ((page.stats.skipped_permissions ?? 0) > 0) {
    parts.push(`${page.stats.skipped_permissions} item(ns) sem permissão`)
  }
  return parts.length > 0 ? `Ficaram fora: ${parts.join(' · ')}.` : null
}

export function SearchPanel({ root, path, onClose, onOpen }: Props) {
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
    async (reset: boolean, cursor?: string | null): Promise<void> => {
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
      if (reset) {
        setPage(null)
      }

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
        if (currentGeneration !== generation.current) {
          return
        }
        setPage((previous) =>
          reset || !cursor
            ? result
            : previous
              ? { ...result, items: [...previous.items, ...result.items] }
              : result,
        )
        setLoading(false)
      } catch (caught) {
        if (active.signal.aborted || currentGeneration !== generation.current) {
          return
        }
        setError(messageFor(caught))
        setLoading(false)
      }
    },
    [mode, path, query, root, searchId],
  )

  useEffect(() => {
    if (!query.trim()) {
      return
    }
    const timer = window.setTimeout(() => {
      void runSearch(true)
    }, 300)
    return () => window.clearTimeout(timer)
  }, [query, runSearch])

  useEffect(() => {
    return () => {
      controller.current?.abort()
      if (generation.current > 0) {
        void cancelSearch(searchId).catch(() => undefined)
      }
    }
  }, [searchId])

  function stop(): void {
    setStopped(true)
    // Não aborta o fetch: o servidor devolve a página parcial já encontrada
    // assim que o token de cancelamento chega na travessia.
    void cancelSearch(searchId).catch(() => undefined)
  }

  function submit(event: FormEvent): void {
    event.preventDefault()
    void runSearch(true)
  }

  const truncation = page ? truncationMessage(page) : null
  const skipped = page ? skippedMessage(page) : null
  const scope = path || 'raiz'

  return (
    <section
      aria-label="Busca de arquivos"
      className="flex min-h-0 w-full min-w-0 flex-col overflow-hidden rounded-lg border border-cais-line bg-cais-panel"
    >
      <div className="flex min-w-0 items-center justify-between gap-2 border-b border-cais-line px-3 py-2">
        <div className="min-w-0">
          <p className="font-mono text-xs tracking-[0.2em] text-cais-accent uppercase">Busca</p>
          <p className="min-w-0 truncate text-xs text-cais-ink/60">em {safeDisplayName(scope)}</p>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="cais-search-back inline-flex items-center rounded border border-cais-line px-3 text-xs font-semibold"
        >
          Voltar
        </button>
      </div>

      <form onSubmit={submit} className="flex flex-col gap-2 border-b border-cais-line px-3 py-2">
        <label className="flex min-w-0 flex-col gap-1 text-xs font-semibold text-cais-ink/75">
          Buscar por
          <input
            data-dialog-autofocus
            value={query}
            onChange={(event) => {
              const value = event.target.value
              setQuery(value)
              if (!value.trim()) {
                controller.current?.abort()
                generation.current += 1
                setPage(null)
                setLoading(false)
                setStopped(false)
                setError(null)
              }
            }}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                onClose()
              }
            }}
            placeholder={mode === 'name' ? 'nome, *.rs, relat?rio' : 'texto dentro dos arquivos'}
            aria-label="Termo de busca"
            className="cais-search-input w-full min-w-0 rounded border border-cais-line bg-cais-paper px-3 py-2 font-normal"
          />
        </label>

        <div className="flex flex-wrap items-center gap-2">
          <div role="group" aria-label="Modo de busca" className="flex rounded border border-cais-line">
            <button
              type="button"
              aria-pressed={mode === 'name'}
              onClick={() => setMode('name')}
              className={`cais-search-mode px-2.5 py-1 text-xs font-semibold ${mode === 'name' ? 'bg-cais-accent text-cais-accent-ink' : ''}`}
            >
              Nome
            </button>
            <button
              type="button"
              aria-pressed={mode === 'content'}
              onClick={() => setMode('content')}
              className={`cais-search-mode border-l border-cais-line px-2.5 py-1 text-xs font-semibold ${mode === 'content' ? 'bg-cais-accent text-cais-accent-ink' : ''}`}
            >
              Conteúdo
            </button>
          </div>
          <span className="text-xs text-cais-ink/55">Ctrl+K abre e fecha</span>
          {loading && (
            <button
              type="button"
              onClick={stop}
              className="cais-small-button ml-auto border-cais-danger/50 text-cais-danger-ink"
            >
              {stopped ? 'Parando…' : 'Parar'}
            </button>
          )}
        </div>
      </form>

      <div className="min-h-0 flex-1 overflow-auto px-3 py-2" aria-live="polite">
        {error && (
          <p role="alert" className="rounded border border-cais-danger/50 bg-cais-danger-soft px-3 py-2 text-sm text-cais-danger-ink">
            {error}
          </p>
        )}

        {!error && !query.trim() && (
          <div className="py-8 text-center">
            <p className="text-sm font-medium">Digite para buscar.</p>
            <p className="mt-1 text-xs text-cais-ink/60">
              No modo Nome, use * e ? como curingas. No modo Conteúdo, só arquivos de texto entram.
            </p>
          </div>
        )}

        {!error && query.trim() && loading && !page && (
          <p className="py-4 text-sm text-cais-ink/65">Buscando…</p>
        )}

        {stopped && (
          <p className="mb-2 rounded border border-cais-line bg-cais-accent-soft/40 px-3 py-2 text-sm">
            Busca parada. Os resultados abaixo são os que chegaram.
          </p>
        )}

        {!error && page && page.items.length === 0 && !loading && !page.truncated && (
          <div className="py-8 text-center">
            <p className="text-sm font-medium">Nenhum resultado para “{query.trim()}”.</p>
            <p className="mt-1 text-xs text-cais-ink/60">
              Tente outro termo, outro modo ou uma pasta mais acima.
            </p>
          </div>
        )}

        {!error && page && page.items.length === 0 && !loading && page.truncated && (
          <div className="py-8 text-center">
            <p className="text-sm font-medium">A busca parou antes do primeiro resultado.</p>
            <p className="mt-1 text-xs text-cais-ink/60">
              Tente um termo mais específico ou uma pasta mais acima.
            </p>
          </div>
        )}

        {page && page.items.length > 0 && (
          <ul className="divide-y divide-cais-line/70">
            {page.items.map((item) => (
              <li key={item.path} className="py-2">
                <button
                  type="button"
                  onClick={() => onOpen(item)}
                  className="cais-search-result flex w-full min-w-0 items-baseline gap-2 rounded px-1 py-1 text-left hover:bg-cais-accent-soft/60"
                >
                  <span className="shrink-0 rounded border border-cais-line px-1 text-[0.65rem] font-semibold uppercase text-cais-ink/65">
                    {item.kind === 'directory' ? 'pasta' : item.kind === 'symlink' ? 'link' : 'arquivo'}
                  </span>
                  <span className="min-w-0 flex-1 truncate font-mono text-xs">
                    {safeDisplayName(item.path.normalize('NFC'))}
                    {item.unsafe_name && (
                      <span
                        title="nome contém caracteres invisíveis ou bytes inválidos"
                        aria-label="nome suspeito"
                        className="ml-2 rounded border border-cais-danger/50 px-1 text-[0.65rem] font-semibold text-cais-danger"
                      >
                        nome suspeito
                      </span>
                    )}
                  </span>
                  <span className="shrink-0 font-mono text-xs text-cais-ink/55">{formatSize(item.size)}</span>
                </button>

                {item.matches.length > 0 && (
                  <ul className="mt-1 space-y-0.5 pl-2">
                    {item.matches.map((match) => (
                      <li key={`${item.path}:${match.line}`}>
                        <button
                          type="button"
                          onClick={() => onOpen(item)}
                          className="cais-search-result flex w-full min-w-0 gap-2 rounded px-1 py-1 text-left hover:bg-cais-accent-soft/60"
                        >
                          <span className="w-10 shrink-0 text-right font-mono text-xs text-cais-ink/50">
                            {match.line}
                          </span>
                          <span className="min-w-0 flex-1 break-words text-xs">
                            <Highlighted text={match.text} query={query.trim()} />
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}

                {item.matches_truncated && (
                  <p className="pl-12 pt-1 text-xs text-cais-ink/55">
                    Mais ocorrências neste arquivo; refine o termo para ver as próximas.
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}

        {page?.next_cursor && (
          <div className="border-t border-cais-line pt-2">
            <button
              type="button"
              onClick={() => void runSearch(false, page.next_cursor)}
              disabled={loading}
              className="w-full rounded border border-cais-line px-3 py-2 text-sm font-medium disabled:opacity-50"
            >
              {loading ? 'Carregando…' : 'Carregar mais'}
            </button>
          </div>
        )}

        {truncation && (
          <p className="mt-2 rounded border border-cais-warn/50 bg-cais-warn-soft px-3 py-2 text-sm text-cais-warn-ink">
            {truncation}
          </p>
        )}

        {skipped && (
          <p className="mt-2 rounded border border-cais-line bg-cais-panel px-3 py-2 text-xs text-cais-ink/70">
            {skipped}
          </p>
        )}
      </div>

      {page && (
        <div className="flex flex-wrap gap-x-1 border-t border-cais-line px-3 py-1.5 font-mono text-[0.7rem] text-cais-ink/50">
          <span>{page.items.length} resultado(s)</span>
          <span>· {page.stats.entries} entrada(s)</span>
          <span>· {page.elapsed_ms} ms</span>
          {page.stats.skipped_binary > 0 ? (
            <span>· {page.stats.skipped_binary} binário(s) ignorado(s)</span>
          ) : null}
        </div>
      )}
    </section>
  )
}
