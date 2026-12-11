import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ChatPanel, PermissionCard } from './ChatPanel'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const session = {
  id: 'local-1',
  root: 'dados',
  path: '',
  title: 'dados',
  active: false,
  last_seq: 2,
}

describe('ChatPanel', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('mostra streaming e cartão de permissão', async () => {
    let sent = false
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/api/auth/csrf')) {
        return json({ csrf_token: 'csrf' })
      }
      if (url.endsWith('/api/chat/config') && (init?.method ?? 'GET') === 'GET') {
        return json({
          harness_url: 'http://127.0.0.1:4099',
          last_error: null,
          updated_at_ms: 1,
        })
      }
      if (url.includes('/api/chat/session?') && (init?.method ?? 'GET') === 'GET') {
        if (!sent) {
          return json({ session: null, messages: [], has_more: false })
        }
        return json({
          session,
          has_more: false,
          messages: [
            { id: 1, session_id: 'local-1', role: 'user', content: 'leia', created_at_ms: 1 },
            {
              id: 2,
              session_id: 'local-1',
              role: 'assistant',
              content: 'Olá',
              created_at_ms: 2,
            },
            {
              id: 3,
              session_id: 'local-1',
              role: 'permission',
              content: JSON.stringify({
                event: 'permission',
                request_id: 'per_1',
                action: 'write',
                resources: ['a.txt'],
              }),
              created_at_ms: 3,
            },
          ],
        })
      }
      if (url.endsWith('/api/chat/session') && init?.method === 'POST') {
        return json({ session, messages: [], has_more: false })
      }
      if (url.endsWith('/api/chat/send') && init?.method === 'POST') {
        sent = true
        return new Response(
          'data: {"event":"delta","text":"Olá"}\n\ndata: {"event":"permission","request_id":"per_1","action":"write","resources":["a.txt"]}\n\ndata: {"event":"done"}\n\n',
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        )
      }
      return json({}, 404)
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<ChatPanel root="dados" path="" onClose={vi.fn()} />)

    await screen.findByLabelText('Mensagem para o harness')
    fireEvent.change(screen.getByLabelText('Mensagem para o harness'), {
      target: { value: 'leia a nota' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Enviar' }))

    expect(await screen.findByText('Olá')).toBeInTheDocument()
    expect(screen.getByText('Permissão pedida: write')).toBeInTheDocument()
  })

  it('mostra permissão pendente do histórico quando o turno está ativo', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.endsWith('/api/chat/config')) {
          return json({
            harness_url: 'http://127.0.0.1:4099',
            last_error: null,
            updated_at_ms: 1,
          })
        }
        if (url.includes('/api/chat/session?')) {
          return json({
            session: { ...session, active: true },
            has_more: false,
            messages: [
              {
                id: 3,
                session_id: 'local-1',
                role: 'permission',
                content: JSON.stringify({
                  event: 'permission',
                  request_id: 'per_1',
                  action: 'write',
                  resources: ['a.txt'],
                  metadata: { command: 'rm -rf build' },
                  source: 'tool:shell',
                }),
                created_at_ms: 3,
              },
            ],
          })
        }
        return json({}, 404)
      }),
    )

    render(<ChatPanel root="dados" path="" onClose={vi.fn()} />)

    expect(await screen.findByText('Permissão pedida: write')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Aprovar' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Recusar' })).toBeInTheDocument()
    expect(screen.getAllByText(/rm -rf build/).length).toBeGreaterThan(0)
    expect(screen.getAllByText(/tool:shell/).length).toBeGreaterThan(0)
    expect(screen.getByText(/harness externo/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Parar' })).toBeInTheDocument()
  })

  it('recusa uma permissão no cartão', async () => {
    const onAnswer = vi.fn(async () => undefined)
    render(
      <PermissionCard
        value={{ request_id: 'per_1', action: 'write', resources: ['a.txt'] }}
        onAnswer={onAnswer}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Recusar' }))
    await waitFor(() => {
      expect(onAnswer).toHaveBeenCalledWith('per_1', 'reject', undefined)
    })
  })

  it('libera o painel quando o turno termina depois da resposta da permissão', async () => {
    let replied = false
    let polls = 0
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/api/auth/csrf')) {
        return json({ csrf_token: 'csrf' })
      }
      if (url.endsWith('/api/chat/config')) {
        return json({
          harness_url: 'http://127.0.0.1:4099',
          last_error: replied ? null : 'connection refused',
          updated_at_ms: 1,
        })
      }
      if (url.includes('/api/chat/session?')) {
        polls += 1
        const active = !replied || polls < 2
        return json({
          session: { ...session, active },
          has_more: false,
          messages: active
            ? [
                {
                  id: 3,
                  session_id: 'local-1',
                  role: 'permission',
                  content: JSON.stringify({
                    event: 'permission',
                    request_id: 'per_1',
                    action: 'write',
                    resources: ['a.txt'],
                  }),
                  created_at_ms: 3,
                },
              ]
            : [],
        })
      }
      if (url.includes('/permissions/per_1') && init?.method === 'POST') {
        await new Promise((done) => setTimeout(done, 30))
        replied = true
        return new Response(null, { status: 204 })
      }
      return json({}, 404)
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<ChatPanel root="dados" path="" onClose={vi.fn()} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Recusar' }))
    fireEvent.change(screen.getByLabelText('Mensagem para o harness'), {
      target: { value: 'próxima' },
    })
    await waitFor(
      () => expect(screen.getByRole('button', { name: 'Enviar' })).toBeEnabled(),
      { timeout: 5000 },
    )
    expect(screen.queryByRole('button', { name: 'Parar' })).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('só concede sempre depois de confirmar o escopo', async () => {
    const onAnswer = vi.fn(async () => undefined)
    render(
      <PermissionCard
        value={{ request_id: 'per_1', action: 'write', resources: ['a.txt'] }}
        onAnswer={onAnswer}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Sempre' }))
    expect(onAnswer).not.toHaveBeenCalled()
    expect(screen.getByRole('alertdialog', { name: 'Confirmar permissão sempre' })).toBeInTheDocument()
    expect(screen.getByText(/todas as próximas vezes nesta sessão|sem pedir permissão de novo/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Confirmar sempre' }))
    await waitFor(() => {
      expect(onAnswer).toHaveBeenCalledWith('per_1', 'always', undefined)
    })
  })

  it('mantém resources string, payload bruto, request id e truncamento visíveis', () => {
    render(
      <PermissionCard
        value={{
          request_id: 'per_9',
          action: 'write',
          resources: 'important.txt',
          metadata: { command: 'rm -rf build' },
          source: 'tool:shell',
          raw: '{"id":"per_9","action":"write","resources":"important.txt"}',
          truncated: true,
          truncated_fields: ['metadata'],
        }}
        onAnswer={vi.fn(async () => undefined)}
      />,
    )

    expect(screen.getByText('important.txt')).toBeInTheDocument()
    expect(screen.getByText(/request: per_9/)).toBeInTheDocument()
    expect(screen.getByText(/"resources":"important.txt"/)).toBeInTheDocument()
    expect(screen.getByText(/Payload truncado pelo servidor/)).toBeInTheDocument()
    expect(screen.getByText(/metadata/)).toBeInTheDocument()
  })

  it('mostra o último erro quando o harness está fora', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.endsWith('/api/chat/config')) {
          return json({
            harness_url: 'http://127.0.0.1:4099',
            last_error: 'connection refused',
            updated_at_ms: 1,
          })
        }
        if (url.includes('/api/chat/session?')) {
          return json({ session: null, messages: [], has_more: false })
        }
        return json({}, 404)
      }),
    )

    render(<ChatPanel root="dados" path="" onClose={vi.fn()} />)

    expect(await screen.findByRole('alert')).toHaveTextContent('Harness indisponível')
    expect(screen.getByRole('alert')).toHaveTextContent('connection refused')
  })
})
