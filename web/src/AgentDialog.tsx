import { useEffect, useRef, useState } from 'react'

import {
  getAgentStatus,
  installAgentHarness,
  saveChatConfig,
  type AgentStatus,
} from './api'

type AgentDialogProps = {
  /** Mantidos por compatibilidade; a instalação do agente é do servidor. */
  root?: string
  rootName?: string
  onClose: () => void
  onOpenChat: () => void
}

type Phase = 'loading' | 'idle' | 'connected'

const POLL_INTERVAL = 1000
const POLL_LIMIT = 300

function operationLabel(status: AgentStatus | null): string {
  if (status?.operation === 'mcp') {
    return 'Configurando MCP…'
  }
  return status?.harness_installed ? 'Iniciando…' : 'Instalando…'
}

export function AgentDialog({ onClose, onOpenChat }: AgentDialogProps) {
  const [status, setStatus] = useState<AgentStatus | null>(null)
  const [phase, setPhase] = useState<Phase>('loading')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const closeRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    let active = true
    getAgentStatus()
      .then(async (next) => {
        if (!active) {
          return
        }
        setStatus(next)
        if (!next.harness_running) {
          setPhase('idle')
          return
        }
        if (!next.configured) {
          try {
            await saveChatConfig(next.harness_url)
          } catch (error) {
            if (active) {
              setFailure(error instanceof Error ? error.message : 'falha ao conectar o harness')
            }
            setPhase('idle')
            return
          }
        }
        if (active) {
          setPhase('connected')
        }
      })
      .catch(() => {
        if (active) {
          setPhase('idle')
        }
      })
    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    closeRef.current?.focus()
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  async function refresh(): Promise<AgentStatus> {
    const next = await getAgentStatus()
    setStatus(next)
    return next
  }

  async function watch(): Promise<void> {
    for (let attempt = 0; attempt < POLL_LIMIT; attempt += 1) {
      await new Promise((resolve) => window.setTimeout(resolve, POLL_INTERVAL))
      const next = await refresh()
      if (next.phase !== 'working') {
        if (next.phase === 'error') {
          setFailure(next.message ?? 'a instalação falhou')
          return
        }
        if (next.harness_running) {
          if (!next.configured) {
            await saveChatConfig(next.harness_url)
          }
          setPhase('connected')
        }
        return
      }
    }
    setFailure('a instalação está demorando mais que o esperado; confira o log do harness')
  }

  async function startAgent(): Promise<void> {
    if (busy) {
      return
    }
    setBusy(true)
    setFailure(null)
    setStatus((current) => (current ? { ...current, phase: 'working', operation: 'harness' } : current))
    try {
      await installAgentHarness()
      await watch()
    } catch (error) {
      setFailure(error instanceof Error ? error.message : 'falha ao iniciar o agente')
    } finally {
      setBusy(false)
    }
  }

  const working = busy || status?.phase === 'working'
  const connected = phase === 'connected'
  const running = status?.harness_running ?? false
  const mcpReady = Boolean(status?.mcp_installed && status.mcp_configured)

  return (
    <div
      className="ws-scrim ws-open"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose()
        }
      }}
    >
      <section
        className="ws-agent-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="ws-agent-title"
      >
        <header className="ws-agent-head">
          <div className="ws-agent-mark" aria-hidden="true">
            <img src="/favicon.svg" alt="" />
          </div>
          <div>
            <h2 id="ws-agent-title">Conectar agente</h2>
            <p>Instalado junto do Cais, com MCP integrado. Sem URL, sem token.</p>
          </div>
          <button
            ref={closeRef}
            type="button"
            className="ws-icon-btn"
            aria-label="Fechar"
            onClick={onClose}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
              <path d="m6 6 12 12M18 6 6 18" strokeLinecap="round" />
            </svg>
          </button>
        </header>

        <div className="ws-agent-steps">
          <div className={`ws-agent-step${running ? ' ws-done' : ''}`}>
            <span className="ws-step-num">1</span>
            <div className="ws-agent-step-body">
              <strong>Agente com MCP integrado</strong>
              <p>
                O Cais instala e inicia o agente no servidor, junto do projeto, já com o MCP do
                Cais configurado para as pastas permitidas. Nada é instalado nas pastas abertas.
              </p>
              {mcpReady && (
                <p className="ws-agent-note ws-agent-note-inline">MCP integrado e pronto.</p>
              )}
            </div>
            {running ? (
              <span className="ws-agent-done">{mcpReady ? 'MCP integrado' : 'Em execução'}</span>
            ) : (
              <button
                type="button"
                className="ws-primary-btn"
                disabled={working || phase === 'loading'}
                onClick={() => void startAgent()}
              >
                {working ? operationLabel(status) : 'Iniciar'}
              </button>
            )}
          </div>

          <div className={`ws-agent-step${connected ? ' ws-done' : ''}`}>
            <span className="ws-step-num">2</span>
            <div className="ws-agent-step-body">
              <strong>Conversar com o agente</strong>
              <p>
                O chat abre na pasta atual e usa o MCP do Cais para ler, mover e apagar com
                auditoria.
              </p>
            </div>
            <button
              type="button"
              className="ws-primary-btn"
              disabled={!connected || working}
              onClick={onOpenChat}
            >
              Abrir chat
            </button>
          </div>

          {failure && (
            <p role="alert" className="ws-agent-error">
              {failure}
            </p>
          )}
          {!failure && status?.phase === 'idle' && status.message && (
            <p role="status" className="ws-agent-note">
              {status.message}
            </p>
          )}
        </div>

        <div className="ws-agent-foot">
          <span className={`ws-status-dot${connected ? ' ws-connected' : ''}`} />
          <span>
            {connected
              ? `Conectado em ${status?.harness_url ?? '127.0.0.1:4096'}`
              : working
                ? operationLabel(status)
                : 'Nenhum agente conectado'}
          </span>
          <a href="https://opencode.ai/docs/server/" target="_blank" rel="noreferrer noopener">
            Como funciona
          </a>
        </div>
      </section>
    </div>
  )
}
