import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { McpPanel } from './McpPanel'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const token = {
  id: 'tok-1',
  name: 'harness',
  roots: ['dados'],
  operations: ['read', 'write'],
  denied_globs: ['**/.env'],
  max_bytes: 1024,
  rate_per_minute: 60,
  created_at_ms: 1,
  expires_at_ms: 1_900_000_000_000,
  last_used_ms: null,
  revoked_at_ms: null,
  active: true,
}

describe('McpPanel', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('lista tokens e confirma a revogação em dois passos', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/api/roots')) {
        return json({ roots: [{ name: 'dados', read_only: false }] })
      }
      if (url.endsWith('/api/mcp/tokens') && (init?.method ?? 'GET') === 'GET') {
        return json({ tokens: [token] })
      }
      if (url.includes('/api/mcp/audit')) {
        return json({
          items: [
            {
              id: 1,
              token_id: 'tok-1',
              token_name: 'harness',
              tool: 'fs_read',
              root_name: 'dados',
              path: 'nota.txt',
              size_bytes: 4,
              result: 'ok',
              error_code: null,
              duration_ms: 3,
              origin: 'http',
              created_at_ms: 1_900_000_000_000,
            },
          ],
        })
      }
      if (url.endsWith('/api/mcp/tokens/tok-1') && init?.method === 'DELETE') {
        return new Response(null, { status: 204 })
      }
      if (url.endsWith('/api/auth/csrf')) {
        return json({ csrf_token: 'csrf' })
      }
      return json({}, 404)
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<McpPanel onClose={vi.fn()} />)

    expect(await screen.findByText('harness')).toBeInTheDocument()
    expect(screen.getByText('fs_read')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Revogar' }))
    expect(screen.getByRole('button', { name: 'Confirmar revogação' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Confirmar revogação' }))

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/mcp/tokens/tok-1',
        expect.objectContaining({ method: 'DELETE' }),
      )
    })
  })

  it('mostra o token novo uma única vez na resposta de criação', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/api/roots')) {
        return json({ roots: [{ name: 'dados', read_only: false }] })
      }
      if (url.endsWith('/api/mcp/tokens') && (init?.method ?? 'GET') === 'GET') {
        return json({ tokens: [] })
      }
      if (url.endsWith('/api/mcp/tokens') && init?.method === 'POST') {
        return json({ token: 'cais_mcp_valor-unico', info: token }, 201)
      }
      if (url.includes('/api/mcp/audit')) {
        return json({ items: [] })
      }
      if (url.endsWith('/api/auth/csrf')) {
        return json({ csrf_token: 'csrf' })
      }
      return json({}, 404)
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<McpPanel onClose={vi.fn()} />)

    await screen.findByRole('checkbox', { name: /dados/ })
    fireEvent.change(screen.getByLabelText('Nome'), { target: { value: 'editor' } })
    fireEvent.click(screen.getByRole('button', { name: 'Criar token' }))

    expect(await screen.findByText('cais_mcp_valor-unico')).toBeInTheDocument()
    expect(screen.getByText(/não será mostrado de novo/)).toBeInTheDocument()
  })
})
