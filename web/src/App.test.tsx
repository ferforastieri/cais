import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import App from './App'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('App', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('mostra o acesso quando ainda não há sessão', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.endsWith('/api/setup/status')) {
          return json({ needs_setup: false })
        }
        if (url.endsWith('/api/auth/session')) {
          return json({ error: 'sessão inválida', code: 'nao_autenticado' }, 401)
        }
        return json({}, 404)
      }),
    )

    render(<App />)

    expect(await screen.findByRole('heading', { level: 1, name: 'Cais' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Entrar' })).toBeInTheDocument()
    expect(screen.getByLabelText('Usuário')).toBeInTheDocument()
    expect(screen.getByLabelText('Senha')).toBeInTheDocument()
  })

  it('navega até um arquivo e abre o editor', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.endsWith('/api/setup/status')) {
          return json({ needs_setup: false })
        }
        if (url.endsWith('/api/auth/session')) {
          return json({ authenticated: true, user: { username: 'admin', role: 'admin' } })
        }
        if (url.endsWith('/api/roots')) {
          return json({ roots: [{ name: 'dados', read_only: false }] })
        }
        if (url.includes('/api/roots/dados/entries')) {
          return json({
            root: 'dados',
            read_only: false,
            path: '',
            sort: 'name',
            order: 'asc',
            entries: [
              {
                name: 'nota.txt',
                kind: 'file',
                size: 4,
                modified_ms: 1,
                hidden: false,
              },
            ],
            next_cursor: null,
          })
        }
        if (url.includes('/api/roots/dados/file')) {
          return json({
            path: 'nota.txt',
            size: 4,
            hash: 'sha256:abc',
            encoding: 'utf-8',
            binary: false,
            editable: true,
            read_only: false,
            mime: 'text/plain',
            content: 'abc\n',
            start_line: 1,
            end_line: 1,
            total_lines: 1,
            truncated: false,
            warnings: [],
          })
        }
        return json({}, 404)
      }),
    )

    render(<App />)

    const entry = await screen.findByRole('button', { name: /nota\.txt/ })
    fireEvent.click(entry)

    expect(await screen.findByLabelText('Conteúdo do arquivo')).toHaveValue('abc\n')
    expect(screen.getByRole('heading', { name: 'nota.txt' })).toBeInTheDocument()
  })

  it('pede a criação do administrador no primeiro acesso', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.endsWith('/api/setup/status')) {
          return json({ needs_setup: true })
        }
        return json({ error: 'sessão inválida', code: 'nao_autenticado' }, 401)
      }),
    )

    render(<App />)

    expect(await screen.findByText('Primeiro acesso')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Criar administrador' })).toBeInTheDocument()
  })
})
