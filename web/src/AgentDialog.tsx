import { useEffect, useRef, useState } from 'react'

import {
  getAgentStatus,
  installAgentHarness,
  installAgentMcp,
  saveChatConfig,
  type AgentStatus,
} from './api'

type AgentDialogProps = {
  root: string
  rootName: string
  onClose: () => void
  onOpenChat: () => void
}

type Phase = 'loading' | 'idle' | 'connected'

const POLL_INTERVAL = 1000
const POLL_LIMIT = 300

function operationLabel(status: AgentStatus | null): string {
  if (status?.operation === 'mcp') {
    return 'Instalando MCP…'
  }
  return 'Instalando harness…'
}

export function AgentDialog({ root, rootName, onClose, onOpenChat }: AgentDialogProps) {
  const [status, setStatus] = useState<AgentStatus | null>(null)
  const [phase, setPhase] = useState<Phase>('loading')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const closeRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    let active = true
    getAgentStatus(root)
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
  }, [root])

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
    const next = await getAgentStatus(root)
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

  async function installHarness(): Promise<void> {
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
      setFailure(error instanceof Error ? error.message : 'falha ao instalar o harness')
    } finally {
      setBusy(false)
    }
  }

  async function installMcp(): Promise<void> {
    if (busy || !status?.harness_installed) {
      return
    }
    setBusy(true)
    setFailure(null)
    setStatus((current) => (current ? { ...current, phase: 'working', operation: 'mcp' } : current))
    try {
      await installAgentMcp(root)
      await watch()
    } catch (error) {
      setFailure(error instanceof Error ? error.message : 'falha ao instalar o MCP')
    } finally {
      setBusy(false)
    }
  }

  const working = busy || status?.phase === 'working'
  const connected = phase === 'connected'
  const installed = status?.harness_installed ?? false
  const running = status?.harness_running ?? false
  const mcpReady = Boolean(status?.mcp_installed && status.mcp_configured)
  const harnessWorking = working && status?.operation === 'harness'
  const mcpWorking = working && status?.operation === 'mcp'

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
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
              <rect x="3" y="4.2" width="18" height="15.6" rx="2" />
              <path d="m7 9 3 3-3 3M12.5 15H17" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </div>
          <div>
            <h2 id="ws-agent-title">Conectar agente</h2>
            <p>Um agente, um projeto. Sem URL, sem token.</p>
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
              <strong>Instalar o harness</strong>
              <p>
                O Cais baixa e inicia o harness neste servidor, sozinho, para o projeto{' '}
                <b>{rootName}</b>.
              </p>
            </div>
            {running ? (
              <span className="ws-agent-done">Instalado</span>
            ) : (
              <button
                type="button"
                className="ws-primary-btn"
                disabled={working || phase === 'loading'}
                onClick={() => void installHarness()}
              >
                {harnessWorking ? operationLabel(status) : installed ? 'Iniciar' : 'Instalar'}
              </button>
            )}
          </div>

          <div className={`ws-agent-step${mcpReady ? ' ws-done' : ''}`}>
            <span className="ws-step-num">2</span>
            <div className="ws-agent-step-body">
              <strong>Instalar o MCP</strong>
              <p>
                Dá ao agente acesso só aos arquivos deste projeto, com token próprio e auditoria.
              </p>
            </div>
            {mcpReady && !mcpWorking ? (
              <button
                type="button"
                className="ws-ghost-btn"
                disabled={working}
                onClick={() => void installMcp()}
              >
                Reinstalar
              </button>
            ) : (
              <button
                type="button"
                className="ws-ghost-btn"
                disabled={working || phase === 'loading' || !installed}
                onClick={() => void installMcp()}
              >
                {mcpWorking ? 'Instalando…' : 'Instalar MCP'}
              </button>
            )}
          </div>

          <div className={`ws-agent-step${connected ? ' ws-done' : ''}`}>
            <span className="ws-step-num">3</span>
            <div className="ws-agent-step-body">
              <strong>Conversar com o agente</strong>
              <p>
                Acesso somente a <b>{rootName}</b>. Você pode revogar quando quiser.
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
