import { useCallback, useEffect, useState, type FormEvent } from 'react'

import {
  createMcpToken,
  formatSize,
  friendlyError,
  getJson,
  listMcpAudit,
  listMcpTokens,
  revokeMcpToken,
  type CreatedMcpToken,
  type McpAuditItem,
  type McpToken,
  type RootInfo,
} from './api'
import { DialogPanel } from './DialogPanel'

function formatMoment(milliseconds: number | null): string {
  if (!milliseconds) {
    return 'nunca'
  }
  return new Date(milliseconds).toLocaleString('pt-BR')
}

function splitGlobs(raw: string): string[] {
  return raw
    .split(/[,\n]+/)
    .map((item) => item.trim())
    .filter(Boolean)
}

function tokenState(token: McpToken): string {
  if (token.revoked_at_ms) {
    return 'revogado'
  }
  if (!token.active) {
    return 'expirado'
  }
  return 'ativo'
}

export function McpPanel({ onClose }: { onClose: () => void }) {
  const [roots, setRoots] = useState<RootInfo[]>([])
  const [tokens, setTokens] = useState<McpToken[]>([])
  const [audit, setAudit] = useState<McpAuditItem[]>([])
  const [loading, setLoading] = useState(true)
  const [failure, setFailure] = useState<string | null>(null)
  const [newToken, setNewToken] = useState<CreatedMcpToken | null>(null)
  const [copied, setCopied] = useState(false)
  const [revoking, setRevoking] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const [name, setName] = useState('')
  const [selectedRoots, setSelectedRoots] = useState<string[]>([])
  const [operations, setOperations] = useState<string[]>(['read', 'write'])
  const [globs, setGlobs] = useState('')
  const [expiresHours, setExpiresHours] = useState(24)
  const [maxKiB, setMaxKiB] = useState(1024)
  const [ratePerMinute, setRatePerMinute] = useState(60)

  const refresh = useCallback(async () => {
    try {
      const [tokenPayload, auditPayload] = await Promise.all([
        listMcpTokens(),
        listMcpAudit(20),
      ])
      setTokens(tokenPayload.tokens)
      setAudit(auditPayload.items)
      setFailure(null)
    } catch (error) {
      setFailure(friendlyError(error, 'não foi possível carregar os tokens MCP'))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    let active = true
    getJson<{ roots: RootInfo[] }>('/api/roots')
      .then((payload) => {
        if (!active) {
          return
        }
        setRoots(payload.roots)
        setSelectedRoots((current) =>
          current.length > 0 ? current : payload.roots.slice(0, 1).map((root) => root.name),
        )
      })
      .catch((error) => {
        if (active) {
          setFailure(friendlyError(error, 'não foi possível carregar as raízes'))
        }
      })

    Promise.all([listMcpTokens(), listMcpAudit(20)])
      .then(([tokenPayload, auditPayload]) => {
        if (!active) {
          return
        }
        setTokens(tokenPayload.tokens)
        setAudit(auditPayload.items)
        setFailure(null)
      })
      .catch((error) => {
        if (active) {
          setFailure(friendlyError(error, 'não foi possível carregar os tokens MCP'))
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

  function toggleRoot(root: string): void {
    setSelectedRoots((current) =>
      current.includes(root) ? current.filter((item) => item !== root) : [...current, root],
    )
  }

  function toggleOperation(operation: string): void {
    setOperations((current) =>
      current.includes(operation)
        ? current.filter((item) => item !== operation)
        : [...current, operation],
    )
  }

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    if (busy) {
      return
    }
    setBusy(true)
    setFailure(null)
    setNewToken(null)
    setCopied(false)

    try {
      const created = await createMcpToken({
        name: name.trim(),
        roots: selectedRoots,
        operations,
        denied_globs: splitGlobs(globs),
        expires_hours: Math.max(1, Math.round(expiresHours)),
        max_bytes: Math.max(1024, Math.round(maxKiB) * 1024),
        rate_per_minute: Math.max(1, Math.round(ratePerMinute)),
      })
      setNewToken(created)
      setName('')
      setGlobs('')
      await refresh()
    } catch (error) {
      setFailure(friendlyError(error, 'não foi possível criar o token'))
    } finally {
      setBusy(false)
    }
  }

  async function confirmRevoke(id: string): Promise<void> {
    setBusy(true)
    setFailure(null)
    try {
      await revokeMcpToken(id)
      setRevoking(null)
      await refresh()
    } catch (error) {
      setFailure(friendlyError(error, 'não foi possível revogar o token'))
    } finally {
      setBusy(false)
    }
  }

  async function copyToken(): Promise<void> {
    if (!newToken) {
      return
    }
    try {
      await navigator.clipboard.writeText(newToken.token)
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }

  return (
    <div
      className="cais-overlay"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose()
        }
      }}
    >
      <DialogPanel
        className="cais-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="Tokens MCP"
      >
        <header className="cais-drawer-head">
          <span className="cais-kicker">MCP</span>
          <span className="min-w-0 flex-1 truncate text-[11px] text-cais-muted">
            tokens de capacidade para agentes
          </span>
          <button type="button" className="cais-small-button" onClick={onClose}>
            Fechar
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto p-4 text-sm">
          {failure && (
            <p role="alert" className="cais-inline-error mb-3">
              {failure}
            </p>
          )}

          {newToken && (
            <section
              role="status"
              className="mb-4 border border-cais-accent bg-cais-accent-soft p-3 text-cais-ink"
            >
              <p className="font-semibold">Token criado. Copie agora: ele não será mostrado de novo.</p>
              <code className="mt-2 block break-all bg-cais-panel p-2 font-mono text-[12px]">
                {newToken.token}
              </code>
              <div className="mt-2 flex flex-wrap gap-2">
                <button type="button" className="cais-small-button" onClick={() => void copyToken()}>
                  {copied ? 'Copiado' : 'Copiar token'}
                </button>
                <button type="button" className="cais-small-button" onClick={() => setNewToken(null)}>
                  Já guardei
                </button>
              </div>
            </section>
          )}

          <section aria-labelledby="mcp-new-title" className="border border-cais-line p-3">
            <h3 id="mcp-new-title" className="font-semibold">
              Novo token
            </h3>
            <p className="mt-1 text-xs leading-relaxed text-cais-muted">
              O agente só vê as raízes e operações marcadas. Globs negados valem sobre o caminho
              relativo; <code className="font-mono">**/.env</code> bloqueia em qualquer pasta.
            </p>

            <form className="mt-3 space-y-3" onSubmit={(event) => void submit(event)}>
              <label className="flex flex-col gap-1 text-xs font-semibold">
                Nome
                <input
                  required
                  maxLength={64}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  className="h-9 border border-cais-line bg-cais-panel-2 px-2 font-normal"
                  placeholder="harness do escritório"
                />
              </label>

              <fieldset>
                <legend className="text-xs font-semibold">Raízes</legend>
                <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1">
                  {roots.map((root) => (
                    <label key={root.name} className="flex items-center gap-1.5 text-xs">
                      <input
                        type="checkbox"
                        checked={selectedRoots.includes(root.name)}
                        onChange={() => toggleRoot(root.name)}
                      />
                      {root.name}
                      {root.read_only ? ' (somente leitura)' : ''}
                    </label>
                  ))}
                  {roots.length === 0 && (
                    <span className="text-xs text-cais-muted">nenhuma raiz configurada</span>
                  )}
                </div>
              </fieldset>

              <fieldset>
                <legend className="text-xs font-semibold">Operações</legend>
                <div className="mt-1 flex gap-4">
                  <label className="flex items-center gap-1.5 text-xs">
                    <input
                      type="checkbox"
                      checked={operations.includes('read')}
                      onChange={() => toggleOperation('read')}
                    />
                    leitura
                  </label>
                  <label className="flex items-center gap-1.5 text-xs">
                    <input
                      type="checkbox"
                      checked={operations.includes('write')}
                      onChange={() => toggleOperation('write')}
                    />
                    escrita
                  </label>
                </div>
              </fieldset>

              <label className="flex flex-col gap-1 text-xs font-semibold">
                Globs negados
                <textarea
                  value={globs}
                  onChange={(event) => setGlobs(event.target.value)}
                  rows={2}
                  className="border border-cais-line bg-cais-panel-2 px-2 py-1 font-mono font-normal"
                  placeholder="**/.env, segredos/**, **/*.key"
                />
              </label>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <label className="flex flex-col gap-1 text-xs font-semibold">
                  Validade (horas)
                  <input
                    type="number"
                    min={1}
                    max={8760}
                    value={expiresHours}
                    onChange={(event) => setExpiresHours(Number(event.target.value))}
                    className="h-9 border border-cais-line bg-cais-panel-2 px-2 font-normal"
                  />
                </label>
                <label className="flex flex-col gap-1 text-xs font-semibold">
                  Limite (KiB)
                  <input
                    type="number"
                    min={1}
                    value={maxKiB}
                    onChange={(event) => setMaxKiB(Number(event.target.value))}
                    className="h-9 border border-cais-line bg-cais-panel-2 px-2 font-normal"
                  />
                </label>
                <label className="flex flex-col gap-1 text-xs font-semibold">
                  Chamadas/minuto
                  <input
                    type="number"
                    min={1}
                    max={600}
                    value={ratePerMinute}
                    onChange={(event) => setRatePerMinute(Number(event.target.value))}
                    className="h-9 border border-cais-line bg-cais-panel-2 px-2 font-normal"
                  />
                </label>
              </div>

              <button
                type="submit"
                disabled={busy || selectedRoots.length === 0 || operations.length === 0}
                className="h-9 bg-cais-accent px-3 text-sm font-semibold text-cais-accent-ink disabled:opacity-50"
              >
                {busy ? 'Aguarde…' : 'Criar token'}
              </button>
            </form>
          </section>

          <section aria-labelledby="mcp-tokens-title" className="mt-4">
            <div className="flex items-center justify-between gap-2">
              <h3 id="mcp-tokens-title" className="font-semibold">
                Tokens
              </h3>
              <button type="button" className="cais-small-button" onClick={() => void refresh()}>
                Atualizar
              </button>
            </div>

            {loading ? (
              <p className="mt-2 text-xs text-cais-muted">Carregando…</p>
            ) : tokens.length === 0 ? (
              <p className="mt-2 text-xs text-cais-muted">Nenhum token criado.</p>
            ) : (
              <ul className="mt-2 space-y-2">
                {tokens.map((token) => (
                  <li key={token.id} className="border border-cais-line bg-cais-panel-2 p-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <strong className="text-sm">{token.name}</strong>
                      <span className="cais-badge">{tokenState(token)}</span>
                      <span className="ml-auto font-mono text-[10px] text-cais-muted">
                        {token.operations.join('+')} · {formatSize(token.max_bytes)} ·{' '}
                        {token.rate_per_minute}/min
                      </span>
                    </div>
                    <p className="mt-1 text-[11px] text-cais-muted">
                      raízes: {token.roots.join(', ')}
                      {token.denied_globs.length > 0
                        ? ` · negados: ${token.denied_globs.join(', ')}`
                        : ''}
                    </p>
                    <p className="text-[11px] text-cais-muted">
                      expira: {formatMoment(token.expires_at_ms)} · último uso:{' '}
                      {formatMoment(token.last_used_ms)}
                    </p>
                    {token.active && (
                      <div className="mt-1 flex flex-wrap gap-2">
                        {revoking === token.id ? (
                          <>
                            <button
                              type="button"
                              className="cais-small-button"
                              disabled={busy}
                              onClick={() => void confirmRevoke(token.id)}
                            >
                              Confirmar revogação
                            </button>
                            <button
                              type="button"
                              className="cais-small-button"
                              onClick={() => setRevoking(null)}
                            >
                              Cancelar
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="cais-small-button"
                            onClick={() => setRevoking(token.id)}
                          >
                            Revogar
                          </button>
                        )}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section aria-labelledby="mcp-audit-title" className="mt-4">
            <h3 id="mcp-audit-title" className="font-semibold">
              Auditoria recente
            </h3>
            {audit.length === 0 ? (
              <p className="mt-2 text-xs text-cais-muted">Nenhuma chamada registrada.</p>
            ) : (
              <ol className="mt-2 space-y-1">
                {audit.map((item) => (
                  <li key={item.id} className="border-b border-cais-line py-1 text-[11px]">
                    <span className="font-mono">{item.tool}</span>{' '}
                    <span className="text-cais-muted">
                      {item.root_name}:{item.path || '/'}
                    </span>{' '}
                    <span
                      className={
                        item.result === 'ok'
                          ? 'text-cais-accent'
                          : 'text-cais-danger'
                      }
                    >
                      {item.result}
                      {item.error_code ? ` (${item.error_code})` : ''}
                    </span>{' '}
                    <span className="text-cais-muted">
                      {item.duration_ms} ms · {item.token_name} · {item.origin} ·{' '}
                      {formatMoment(item.created_at_ms)}
                    </span>
                  </li>
                ))}
              </ol>
            )}
          </section>
        </div>
      </DialogPanel>
    </div>
  )
}
