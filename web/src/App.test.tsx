import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import App from './App'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function originPane() {
  return within(screen.getByRole('region', { name: 'Arquivos' }))
}

async function openOriginEntry(name: RegExp) {
  const region = await screen.findByRole('region', { name: 'Arquivos' })
  const matches = await within(region).findAllByRole('option', { name })
  fireEvent.doubleClick(matches[0])
  return matches[0]
}

describe('App', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    window.localStorage.clear()
    delete document.documentElement.dataset.theme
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

  it('mostra falha da atualização automática no topo', async () => {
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
            entries: [],
            next_cursor: null,
          })
        }
        if (url.endsWith('/api/update/status')) {
          return json({
            enabled: true,
            interval_hours: 0,
            maintenance_window: '',
            current_version: '0.1.1',
            last_check_ms: 1,
            last_attempt_ms: 1,
            last_apply_ms: 0,
            last_error_ms: 1,
            last_status: 'assinatura_invalida',
            available_version: '0.2.0',
            last_error: 'a assinatura Ed25519 do manifesto não confere',
          })
        }
        return json({}, 404)
      }),
    )

    render(<App />)

    expect(await screen.findByRole('alert')).toHaveTextContent('assinatura')
    expect(
      screen.getByRole('button', { name: 'Atualizações, falha na última checagem' }),
    ).toBeInTheDocument()
  })

  it('marca nome com caractere bidi e mostra o escape seguro', async () => {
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
                name: '\u202Etxt.exe',
                display_name: '\\u{202e}txt.exe',
                unsafe_name: true,
                kind: 'file',
                size: 4,
                modified_ms: 1,
                hidden: false,
              },
            ],
            next_cursor: null,
          })
        }
        return json({}, 404)
      }),
    )

    render(<App />)

    expect(await screen.findAllByText('\\u{202e}txt.exe')).not.toHaveLength(0)
    expect(screen.getAllByLabelText('nome suspeito').length).toBeGreaterThan(0)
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

    await openOriginEntry(/^nota\.txt/)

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

    await openOriginEntry(/^grande\.txt/)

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

    await openOriginEntry(/^nota\.txt/)
    const editor = await screen.findByLabelText('Conteúdo do arquivo')
    fireEvent.change(editor, { target: { value: 'rascunho\n' } })

    await openOriginEntry(/^pasta/)
    expect(await screen.findByRole('dialog', { name: 'Alterações não salvas' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Manter rascunho e sair' }))

    expect(await originPane().findByText('Pasta vazia.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Raiz dados' }))
    await openOriginEntry(/^nota\.txt/)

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

    await openOriginEntry(/^nota\.txt/)
    const editor = await screen.findByLabelText('Conteúdo do arquivo')
    fireEvent.change(editor, { target: { value: 'abc\nmais\n' } })
    fireEvent.click(screen.getByRole('button', { name: 'Salvar' }))

    expect(await originPane().findByText('10 B')).toBeInTheDocument()
    expect(screen.getByText(/2 linhas/)).toBeInTheDocument()
    expect(screen.getByText(/sha256:novo/)).toBeInTheDocument()
    expect(screen.queryByText('Alterações não salvas')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Fechar prévia' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

    await openOriginEntry(/^nota\.txt/)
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

  it('cria pasta com política explícita e atualiza a lista', async () => {
    const posted: unknown[] = []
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
        if (url.endsWith('/api/roots/dados/directories') && init?.method === 'POST') {
          posted.push(JSON.parse(String(init.body)))
          return json({ path: 'docs', name: 'docs', kind: 'directory', size: 0, modified_ms: 1 })
        }
        if (url.includes('/api/roots/dados/entries')) {
          return json({
            root: 'dados',
            read_only: false,
            path: '',
            sort: 'name',
            order: 'asc',
            entries: [],
            next_cursor: null,
          })
        }
        return json({}, 404)
      }),
    )

    render(<App />)
    const newButton = await screen.findByRole('button', { name: 'Novo' })
    await waitFor(() => expect(newButton).toBeEnabled())
    fireEvent.click(newButton)
    fireEvent.click(await screen.findByRole('menuitem', { name: /Nova pasta/ }))
    fireEvent.change(screen.getByLabelText('Nome da pasta'), { target: { value: 'docs' } })
    fireEvent.click(screen.getByRole('button', { name: 'Criar pasta' }))

    await waitFor(() => expect(posted).toHaveLength(1))
    expect(posted[0]).toEqual({ path: 'docs', on_conflict: 'refuse' })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('lista a lixeira e restaura com política explícita', async () => {
    const restored: unknown[] = []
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
            entries: [],
            next_cursor: null,
          })
        }
        if (url.startsWith('/api/trash') && (!init?.method || init.method === 'GET')) {
          return json({
            items: [
              {
                id: 't1',
                root: 'dados',
                path: 'nota.txt',
                kind: 'file',
                size: 4,
                mode: 420,
                deleted_at_ms: 1_700_000_000_000,
                expires_at_ms: 1_800_000_000_000,
                deleted_by: 'admin',
              },
            ],
          })
        }
        if (url.endsWith('/api/trash/t1/restore') && init?.method === 'POST') {
          restored.push(JSON.parse(String(init.body)))
          return json({ path: 'nota.txt', name: 'nota.txt', kind: 'file', size: 4, modified_ms: 1 })
        }
        return json({}, 404)
      }),
    )

    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: 'Lixeira' }))

    expect(await screen.findByText('dados:nota.txt')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Restaurar' }))

    await waitFor(() => expect(restored).toHaveLength(1))
    expect(restored[0]).toEqual({ on_conflict: 'refuse' })
    expect(await screen.findByText('A lixeira está vazia.')).toBeInTheDocument()
  })

  it('carrega a próxima página da lixeira com cursor', async () => {
    let trashCalls = 0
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
            entries: [],
            next_cursor: null,
          })
        }
        if (url.startsWith('/api/trash') && (!init?.method || init.method === 'GET')) {
          trashCalls += 1
          if (trashCalls === 1) {
            return json({
              items: [
                {
                  id: 't1',
                  root: 'dados',
                  path: 'nota.txt',
                  kind: 'file',
                  size: 4,
                  mode: 420,
                  deleted_at_ms: 1_700_000_000_000,
                  expires_at_ms: 1_800_000_000_000,
                  deleted_by: 'admin',
                },
              ],
              next_cursor: '1700000000000:t1',
            })
          }
          return json({
            items: [
              {
                id: 't2',
                root: 'dados',
                path: 'outra.txt',
                kind: 'file',
                size: 5,
                mode: 420,
                deleted_at_ms: 1_600_000_000_000,
                expires_at_ms: 1_800_000_000_000,
                deleted_by: 'admin',
              },
            ],
            next_cursor: null,
          })
        }
        return json({}, 404)
      }),
    )

    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: 'Lixeira' }))
    expect(await screen.findByText('dados:nota.txt')).toBeInTheDocument()
    expect(screen.queryByText('dados:outra.txt')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Carregar mais' }))
    expect(await screen.findByText('dados:outra.txt')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Carregar mais' })).not.toBeInTheDocument()
  })

  it('envia arquivo em chunks, retoma após falha e mostra progresso', async () => {
    let patchAttempts = 0
    let uploaded = false
    const created: unknown[] = []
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
            entries: uploaded
              ? [{ name: 'novo.bin', kind: 'file', size: 9, modified_ms: 1, hidden: false }]
              : [],
            next_cursor: null,
          })
        }
        if (url.endsWith('/api/roots/dados/uploads') && init?.method === 'POST') {
          created.push(JSON.parse(String(init.body)))
          return json({
            upload_id: 'u1',
            root: 'dados',
            path: 'novo.bin',
            size: 9,
            offset: 0,
            expires_at_ms: 1_800_000_000_000,
          })
        }
        if (url.endsWith('/api/uploads/u1') && init?.method === 'PATCH') {
          patchAttempts += 1
          if (patchAttempts === 1) {
            return json({ error: 'queda simulada', code: 'erro_temporario' }, 500)
          }
          return json({
            upload_id: 'u1',
            root: 'dados',
            path: 'novo.bin',
            size: 9,
            offset: 9,
            expires_at_ms: 1_800_000_000_000,
          })
        }
        if (url.endsWith('/api/uploads/u1') && (!init?.method || init.method === 'GET')) {
          return json({
            upload_id: 'u1',
            root: 'dados',
            path: 'novo.bin',
            size: 9,
            offset: 0,
            expires_at_ms: 1_800_000_000_000,
          })
        }
        if (url.endsWith('/api/uploads/u1/complete') && init?.method === 'POST') {
          uploaded = true
          return json({ path: 'novo.bin', name: 'novo.bin', kind: 'file', size: 9, modified_ms: 1 })
        }
        return json({}, 404)
      }),
    )

    render(<App />)
    await screen.findByRole('button', { name: 'Enviar para Origem' })
    await originPane().findByText('Pasta vazia.')
    const input = document.querySelector('input[type="file"]') as HTMLInputElement | null
    expect(input).not.toBeNull()
    const file = new File(['123456789'], 'novo.bin', { type: 'application/octet-stream' })
    fireEvent.change(input!, { target: { files: [file] } })

    expect(await screen.findByText('concluído')).toBeInTheDocument()
    expect(await screen.findAllByRole('option', { name: /^novo\.bin/ })).not.toHaveLength(0)
    await waitFor(() => expect(patchAttempts).toBe(2))
    expect(created[0]).toEqual({
      path: 'novo.bin',
      size: 9,
      on_conflict: 'refuse',
      mtime_ms: file.lastModified,
    })
  })

  it('atualiza a lista quando a remoção aborta com 409', async () => {
    let deleteFailed = false
    let entryCalls = 0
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
          entryCalls += 1
          return json({
            root: 'dados',
            read_only: false,
            path: '',
            sort: 'name',
            order: 'asc',
            entries: deleteFailed
              ? []
              : [{ name: 'arvore3', kind: 'directory', size: 0, modified_ms: 1, hidden: false }],
            next_cursor: null,
          })
        }
        if (url.includes('/api/roots/dados/delete') && init?.method === 'DELETE') {
          deleteFailed = true
          return json(
            { error: 'remoção abortada: a árvore mudou durante a operação', code: 'remocao_abortada' },
            409,
          )
        }
        return json({}, 404)
      }),
    )

    render(<App />)
    const option = (await screen.findAllByRole('option', { name: /^arvore3/ }))[0]
    fireEvent.contextMenu(option)
    fireEvent.click(await screen.findByRole('menuitem', { name: /Apagar/ }))
    const dialog = await screen.findByRole('dialog', { name: 'Apagar item' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Apagar' }))

    expect(await within(dialog).findByText(/remoção abortada/)).toBeInTheDocument()
    await waitFor(() =>
      expect(screen.queryByRole('option', { name: /^arvore3/ })).not.toBeInTheDocument(),
    )
    expect(entryCalls).toBeGreaterThanOrEqual(2)
  })

  it('apaga pela lixeira com confirmação explícita', async () => {
    const deleted: string[] = []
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
        if (url.includes('/api/roots/dados/delete') && init?.method === 'DELETE') {
          deleted.push(url)
          return json({
            id: 't1',
            root: 'dados',
            path: 'nota.txt',
            kind: 'file',
            size: 4,
            mode: 420,
            deleted_at_ms: 1_700_000_000_000,
            expires_at_ms: 1_800_000_000_000,
            deleted_by: 'admin',
          })
        }
        return json({}, 404)
      }),
    )

    render(<App />)
    const option = (await screen.findAllByRole('option', { name: /^nota\.txt/ }))[0]
    fireEvent.contextMenu(option)
    fireEvent.click(await screen.findByRole('menuitem', { name: /Apagar/ }))
    const dialog = await screen.findByRole('dialog', { name: 'Apagar item' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Apagar' }))

    await waitFor(() => expect(deleted).toHaveLength(1))
    expect(deleted[0]).toContain('path=nota.txt')
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('abre a busca com Ctrl+K', async () => {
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
            entries: [],
            next_cursor: null,
          })
        }
        return json({}, 404)
      }),
    )

    render(<App />)
    expect(await screen.findByLabelText(/Buscar em/)).toBeInTheDocument()

    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })

    expect(await screen.findByRole('dialog', { name: 'Paleta de comandos' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Buscar arquivo/ }))

    expect(await screen.findByLabelText('Termo de busca')).toBeInTheDocument()
    expect(screen.getByText('Digite para buscar.')).toBeInTheDocument()

    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByLabelText('Termo de busca')).not.toBeInTheDocument())
  })

  it('copia para outra raiz pelo menu de contexto', async () => {
    const copied: unknown[] = []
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
          return json({
            roots: [
              { name: 'dados', read_only: false },
              { name: 'backup', read_only: false },
            ],
          })
        }
        if (url.includes('/api/roots/backup/entries')) {
          return json({
            root: 'backup',
            read_only: false,
            path: '',
            sort: 'name',
            order: 'asc',
            entries: [],
            next_cursor: null,
          })
        }
        if (url.includes('/api/roots/dados/entries')) {
          return json({
            root: 'dados',
            read_only: false,
            path: '',
            sort: 'name',
            order: 'asc',
            entries: [{ name: 'nota.txt', kind: 'file', size: 4, modified_ms: 1, hidden: false }],
            next_cursor: null,
          })
        }
        if (url.endsWith('/api/roots/dados/copy') && init?.method === 'POST') {
          copied.push(JSON.parse(String(init.body)))
          return json({ path: 'nota.txt', name: 'nota.txt', kind: 'file', size: 4, modified_ms: 1 })
        }
        return json({}, 404)
      }),
    )

    render(<App />)
    const option = await screen.findByRole('option', { name: /^nota\.txt/ })
    fireEvent.click(option)
    fireEvent.contextMenu(option)
    fireEvent.click(await screen.findByRole('menuitem', { name: /Copiar para/ }))

    const dialog = await screen.findByRole('dialog', { name: 'Copiar item' })
    fireEvent.change(within(dialog).getByLabelText('Raiz de destino'), {
      target: { value: 'backup' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Copiar' }))

    await waitFor(() => expect(copied).toHaveLength(1))
    expect(copied[0]).toEqual({
      path: 'nota.txt',
      target_root: 'backup',
      target_path: 'nota.txt',
      on_conflict: 'refuse',
    })
    expect(await screen.findByText('Item copiado.')).toBeInTheDocument()
  })

  it('filtra por tipo e alterna o tema pela conta', async () => {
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
              { name: 'foto.jpg', kind: 'file', size: 4, modified_ms: 1, hidden: false },
              { name: 'nota.txt', kind: 'file', size: 4, modified_ms: 1, hidden: false },
            ],
            next_cursor: null,
          })
        }
        return json({}, 404)
      }),
    )

    render(<App />)

    const tabs = await screen.findAllByRole('tab')
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true')
    fireEvent.click(screen.getByRole('tab', { name: /Imagens/ }))
    expect(await screen.findByText('foto.jpg')).toBeInTheDocument()
    expect(screen.queryByText('nota.txt')).not.toBeInTheDocument()

    fireEvent.click(await screen.findByRole('button', { name: /Conta de/ }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Usar tema escuro' }))
    expect(document.documentElement.dataset.theme).toBe('dark')
    fireEvent.click(screen.getByRole('button', { name: /Conta de/ }))
    expect(await screen.findByRole('menuitem', { name: 'Usar tema claro' })).toBeInTheDocument()
  })

  it('usa o favicon como logo e abre as pastas permitidas pelos Ajustes', async () => {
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
        if (url.endsWith('/api/settings/roots')) {
          return json({ roots: [{ name: 'dados', path: '/srv/dados', read_only: false }] })
        }
        if (url.includes('/api/roots/dados/entries')) {
          return json({
            root: 'dados',
            read_only: false,
            path: '',
            sort: 'name',
            order: 'asc',
            entries: [],
            next_cursor: null,
          })
        }
        return json({}, 404)
      }),
    )

    render(<App />)

    const logo = await screen.findByRole('img', { name: 'Cais' })
    expect(logo).toHaveAttribute('src', '/favicon.svg')
    fireEvent.click(screen.getByRole('button', { name: 'Ajustes' }))
    const dialog = await screen.findByRole('dialog', { name: 'Pastas permitidas' })
    expect(await within(dialog).findByText('/srv/dados')).toBeInTheDocument()
  })
})
