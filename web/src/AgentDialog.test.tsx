import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { AgentDialog } from './AgentDialog'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const baseStatus = {
  phase: 'idle',
  operation: null,
  message: null,
  updated_at_ms: 1,
  harness_url: 'http://127.0.0.1:4096',
  harness_installed: false,
  harness_running: false,
  configured: false,
  mcp_installed: false,
  mcp_configured: false,
}

describe('AgentDialog', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('inicia o agente com um botão, já com MCP integrado e sem comando ou URL', async () => {
    let installed = false
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/api/auth/csrf')) {
        return json({ csrf_token: 'csrf' })
      }
      if (url.includes('/api/agent/status')) {
        return json(
          installed
            ? {
                ...baseStatus,
                harness_installed: true,
                harness_running: true,
                configured: true,
                mcp_installed: true,
                mcp_configured: true,
              }
            : baseStatus,
        )
      }
      if (url.endsWith('/api/agent/harness/install') && init?.method === 'POST') {
        installed = true
        return json(
          {
            phase: 'working',
            operation: 'harness',
            message: null,
            updated_at_ms: 2,
          },
          202,
        )
      }
      return json({}, 404)
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<AgentDialog onClose={vi.fn()} onOpenChat={vi.fn()} />)

    const start = await screen.findByRole('button', { name: 'Iniciar' })
    expect(screen.queryByText(/Ver comando/)).not.toBeInTheDocument()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(screen.getByText(/junto do projeto/)).toBeInTheDocument()

    fireEvent.click(start)

    await waitFor(
      () => expect(screen.getByRole('button', { name: 'Abrir chat' })).toBeEnabled(),
      { timeout: 4000 },
    )
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/api/agent/harness/install'),
      expect.objectContaining({ method: 'POST' }),
    )
    expect(screen.getAllByText(/MCP integrado/).length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: 'Instalar MCP' })).not.toBeInTheDocument()
  })

  it('mostra o agente e o MCP integrado sem depender da pasta selecionada', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/api/agent/status')) {
          return json({
            ...baseStatus,
            harness_installed: true,
            harness_running: true,
            configured: true,
            mcp_installed: true,
            mcp_configured: true,
          })
        }
        return json({}, 404)
      }),
    )

    render(
      <AgentDialog root="dados" rootName="dados/sub" onClose={vi.fn()} onOpenChat={vi.fn()} />,
    )

    expect(await screen.findByRole('button', { name: 'Abrir chat' })).toBeEnabled()
    expect(screen.queryByText(/dados\/sub/)).not.toBeInTheDocument()
    expect(screen.queryByText(/Ver comando/)).not.toBeInTheDocument()
  })
})
