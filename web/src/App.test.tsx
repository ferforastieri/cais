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
          if (!url.includes('full=1')) {
            return json({
              path: 'nota.txt',
              size: 4,
              hash: null,
              encoding: 'utf-8',
              binary: false,
              editable: false,
              read_only: false,
              mime: 'text/plain',
              content: 'a',
              start_line: 1,
              end_line: 1,
              total_lines: 1,
              truncated: true,
              warnings: [],
            })
          }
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

  it('abre arquivo grande em leitura simples por janela', async () => {
    const windowContent = Array.from({ length: 200 }, (_, index) => `linha ${index}`).join('\n')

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
              { name: 'grande.txt', kind: 'file', size: 1048576, modified_ms: 1, hidden: false },
            ],
            next_cursor: null,
          })
        }
        if (url.includes('/api/roots/dados/file')) {
          if (url.includes('full=1')) {
            return json({ error: 'não deveria carregar o arquivo inteiro' }, 500)
          }
          if (url.includes('max_lines=1')) {
            return json({
              path: 'grande.txt',
              size: 1048576,
              hash: null,
              encoding: 'nao-utf8',
              binary: false,
              editable: false,
              read_only: false,
              mime: 'text/plain',
              content: 'l',
              start_line: 1,
              end_line: 1,
              total_lines: 100000,
              truncated: true,
              warnings: [
                'codificação não reconhecida como UTF-8; caracteres inválidos aparecem como �',
              ],
            })
          }
          return json({
            path: 'grande.txt',
            size: 1048576,
            hash: null,
            encoding: 'utf-8',
            binary: false,
            editable: false,
            read_only: false,
            mime: 'text/plain',
            content: `${windowContent}\n`,
            start_line: 1,
            end_line: 200,
            total_lines: 100000,
            truncated: true,
            warnings: [],
          })
        }
        return json({}, 404)
      }),
    )

    render(<App />)

    fireEvent.click(await screen.findByRole('button', { name: /grande\.txt/ }))

    expect(await screen.findByText(/Arquivo grande/)).toBeInTheDocument()
    expect(screen.getByText(/codificação não reconhecida como UTF-8/)).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Conteúdo do arquivo' })).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Conteúdo do arquivo' })).not.toBeInTheDocument()
    expect(document.querySelectorAll('[data-reader-line]').length).toBeLessThan(80)
  })

  it('pergunta antes de perder rascunho e o retoma ao voltar', async () => {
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
          const inFolder = url.includes('path=pasta')
          return json({
            root: 'dados',
            read_only: false,
            path: inFolder ? 'pasta' : '',
            sort: 'name',
            order: 'asc',
            entries: inFolder
              ? []
              : [
                  { name: 'nota.txt', kind: 'file', size: 4, modified_ms: 1, hidden: false },
                  { name: 'pasta', kind: 'directory', size: 0, modified_ms: 1, hidden: false },
                ],
            next_cursor: null,
          })
        }
        if (url.includes('/api/roots/dados/file')) {
          if (!url.includes('full=1')) {
            return json({
              path: 'nota.txt',
              size: 4,
              hash: null,
              encoding: 'utf-8',
              binary: false,
              editable: false,
              read_only: false,
              mime: 'text/plain',
              content: 'a',
              start_line: 1,
              end_line: 1,
              total_lines: 1,
              truncated: true,
              warnings: [],
            })
          }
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

    fireEvent.click(await screen.findByRole('button', { name: /nota\.txt/ }))
    const editor = await screen.findByLabelText('Conteúdo do arquivo')
    fireEvent.change(editor, { target: { value: 'rascunho\n' } })

    fireEvent.click(screen.getByRole('button', { name: /pasta/ }))
    expect(await screen.findByRole('dialog', { name: 'Alterações não salvas' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Manter rascunho e sair' }))

    expect(await screen.findByText('Pasta vazia.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'dados' }))
    fireEvent.click(await screen.findByRole('button', { name: /nota\.txt/ }))

    expect(await screen.findByLabelText('Conteúdo do arquivo')).toHaveValue('rascunho\n')
  })

  it('atualiza tamanho na lista depois de salvar', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.endsWith('/api/setup/status')) {
          return json({ needs_setup: false })
        }
        if (url.endsWith('/api/auth/session')) {
          return json({ authenticated: true, user: { username: 'admin', role: 'admin' } })
        }
        if (url.endsWith('/api/auth/csrf')) {
          return json({ csrf_token: 'token' })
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
              { name: 'nota.txt', kind: 'file', size: 4, modified_ms: 1, hidden: false },
            ],
            next_cursor: null,
          })
        }
        if (url.includes('/api/roots/dados/file') && init?.method === 'PUT') {
          return json({
            path: 'nota.txt',
            size: 10,
            hash: 'sha256:novo',
            total_lines: 2,
            modified_ms: 2,
          })
        }
        if (url.includes('/api/roots/dados/file')) {
          if (!url.includes('full=1')) {
            return json({
              path: 'nota.txt',
              size: 4,
              hash: null,
              encoding: 'utf-8',
              binary: false,
              editable: false,
              read_only: false,
              mime: 'text/plain',
              content: 'a',
              start_line: 1,
              end_line: 1,
              total_lines: 1,
              truncated: true,
              warnings: [],
            })
          }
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

    fireEvent.click(await screen.findByRole('button', { name: /nota\.txt/ }))
    const editor = await screen.findByLabelText('Conteúdo do arquivo')
    fireEvent.change(editor, { target: { value: 'abc\nmais\n' } })
    fireEvent.click(screen.getByRole('button', { name: 'Salvar' }))

    expect(await screen.findByText('10 B')).toBeInTheDocument()
    expect(screen.getByText(/2 linhas/)).toBeInTheDocument()
    expect(screen.getByText(/sha256:novo/)).toBeInTheDocument()
    expect(screen.queryByText('Alterações não salvas')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'dados' }))
    expect(await screen.findByText('Preview')).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

    fireEvent.click(await screen.findByRole('button', { name: /nota\.txt/ }))
    expect(await screen.findByLabelText('Conteúdo do arquivo')).toHaveValue('abc\n')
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
