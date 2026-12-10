import { useEffect, useState } from 'react'

import {
  emptyTrash,
  formatSize,
  friendlyError,
  listTrash,
  restoreTrash,
  type OverwritePolicy,
  type TrashItem,
} from './api'
import { safeDisplayName } from './display'

function errorMessage(error: unknown): string {
  return friendlyError(error, 'falha inesperada')
}

function formatDate(milliseconds: number): string {
  return new Date(milliseconds).toLocaleString('pt-BR')
}

export function TrashPanel({
  onClose,
  onChanged,
}: {
  onClose: () => void
  onChanged: () => void
}) {
  const [items, setItems] = useState<TrashItem[]>([])
  const [policies, setPolicies] = useState<Record<string, OverwritePolicy>>({})
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [confirmEmpty, setConfirmEmpty] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    listTrash()
      .then((payload) => {
        if (active) {
          setItems(payload.items)
          setNextCursor(payload.next_cursor ?? null)
        }
      })
      .catch((error) => {
        if (active) {
          setFailure(errorMessage(error))
        }
      })
      .finally(() => {
        if (active) {
          setLoading(false)
        }
      })
    return () => {
      active = false
    }
  }, [])

  async function restore(item: TrashItem): Promise<void> {
    setBusy(item.id)
    setFailure(null)
    try {
      await restoreTrash(item.id, policies[item.id] ?? 'refuse')
      setItems((previous) => previous.filter((entry) => entry.id !== item.id))
      onChanged()
    } catch (error) {
      setFailure(errorMessage(error))
    } finally {
      setBusy(null)
    }
  }

  async function loadMore(): Promise<void> {
    if (!nextCursor || loadingMore) {
      return
    }
    setLoadingMore(true)
    setFailure(null)
    try {
      const payload = await listTrash(200, nextCursor)
      setItems((previous) => [...previous, ...payload.items])
      setNextCursor(payload.next_cursor ?? null)
    } catch (error) {
      setFailure(errorMessage(error))
    } finally {
      setLoadingMore(false)
    }
  }

  async function clear(): Promise<void> {
    setBusy('empty')
    setFailure(null)
    try {
      const result = await emptyTrash()
      const payload = await listTrash()
      setItems(payload.items)
      setNextCursor(payload.next_cursor ?? null)
      setConfirmEmpty(false)
      onChanged()
      if (result.failed > 0) {
        setFailure(`${result.removed} itens removidos; ${result.failed} falharam e serão tentados de novo`)
      }
    } catch (error) {
      setFailure(errorMessage(error))
    } finally {
      setBusy(null)
    }
  }

  return (
    <section aria-label="Lixeira" className="rounded-lg border border-cais-line bg-cais-panel p-4 sm:p-5">
      <header className="flex flex-wrap items-center gap-3 border-b border-cais-line pb-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-lg font-semibold">Lixeira</h2>
          <p className="text-sm text-cais-ink/65">
            Itens ficam recuperáveis até a data de expiração. Esvaziar apaga de verdade.
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="cais-trash-action inline-flex items-center rounded border border-cais-line px-3 py-2 text-sm font-medium"
        >
          Voltar aos arquivos
        </button>
        {confirmEmpty ? (
          <span className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void clear()}
              disabled={busy !== null}
              className="cais-trash-action inline-flex items-center rounded bg-cais-danger px-3 py-2 text-sm font-semibold text-cais-danger-on disabled:opacity-50"
            >
              {busy === 'empty' ? 'Esvaziando…' : 'Confirmar esvaziar'}
            </button>
            <button
              type="button"
              onClick={() => setConfirmEmpty(false)}
              className="cais-trash-action inline-flex items-center rounded border border-cais-line px-3 py-2 text-sm"
            >
              Cancelar
            </button>
          </span>
        ) : (
          <button
            type="button"
            onClick={() => setConfirmEmpty(true)}
            disabled={items.length === 0 || busy !== null}
            className="cais-trash-action inline-flex items-center rounded border border-cais-danger/50 px-3 py-2 text-sm font-medium text-cais-danger-ink disabled:opacity-45"
          >
            Esvaziar lixeira
          </button>
        )}
      </header>

      {failure && (
        <p role="alert" className="mt-3 rounded border border-cais-danger/50 bg-cais-danger-soft px-3 py-2 text-sm text-cais-danger-ink">
          {failure}
        </p>
      )}

      {loading ? (
        <p className="p-4 text-sm text-cais-ink/65">Carregando lixeira…</p>
      ) : items.length === 0 && !nextCursor ? (
        <p className="p-4 text-sm text-cais-ink/65">A lixeira está vazia.</p>
      ) : (
        <ul className="divide-y divide-cais-line/70">
          {items.map((item) => (
            <li key={item.id} className="flex flex-wrap items-center gap-3 py-3">
              <div className="min-w-0 flex-1">
                <p
                  className="truncate font-mono text-sm font-semibold"
                  title={`${safeDisplayName(item.root)}:${safeDisplayName(item.path)}`}
                >
                  {safeDisplayName(item.root)}:{safeDisplayName(item.path)}
                </p>
                <p className="text-xs text-cais-ink/65">
                  {item.kind === 'directory' ? 'pasta' : formatSize(item.size)} · apagado em{' '}
                  {formatDate(item.deleted_at_ms)} · expira em {formatDate(item.expires_at_ms)}
                </p>
              </div>
              <label className="flex items-center gap-1 text-xs font-semibold">
                Conflito
                <select
                  value={policies[item.id] ?? 'refuse'}
                  onChange={(event) =>
                    setPolicies((previous) => ({
                      ...previous,
                      [item.id]: event.target.value as OverwritePolicy,
                    }))
                  }
                  className="rounded border border-cais-line bg-cais-panel px-2 py-1 font-normal"
                >
                  <option value="refuse">recusar</option>
                  <option value="rename">renomear</option>
                  <option value="overwrite">sobrescrever</option>
                </select>
              </label>
              <button
                type="button"
                onClick={() => void restore(item)}
                disabled={busy !== null}
                className="cais-trash-action inline-flex items-center rounded bg-cais-accent px-3 py-2 text-sm font-semibold text-cais-accent-ink disabled:opacity-50"
              >
                {busy === item.id ? 'Restaurando…' : 'Restaurar'}
              </button>
            </li>
          ))}
        </ul>
      )}
      {nextCursor && !loading && (
        <div className="mt-3 flex justify-center">
          <button
            type="button"
            onClick={() => void loadMore()}
            disabled={loadingMore || busy !== null}
            className="cais-trash-action inline-flex items-center rounded border border-cais-line px-3 py-2 text-sm font-medium disabled:opacity-45"
          >
            {loadingMore ? 'Carregando…' : 'Carregar mais'}
          </button>
        </div>
      )}
    </section>
  )
}
