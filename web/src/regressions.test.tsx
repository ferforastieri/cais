import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import App from './App'
import { TransferQueue } from './TransferQueue'
import { UploadQueue } from './UploadQueue'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function page(path: string, entries: Record<string, unknown>[], nextCursor: string | null = null) {
  return json({
    root: 'dados',
    read_only: false,
    path,
    sort: 'name',
    order: 'asc',
    entries: entries.map((entry) => ({
      kind: 'file',
      size: 4,
      modified_ms: 1,
      hidden: false,
      ...entry,
    })),
    next_cursor: nextCursor,
  })
}

function directory(name: string) {
  return { name, kind: 'directory', size: 0 }
}

function file(name: string) {
  return { name, kind: 'file', size: 4 }
}

function baseMocks(entries: Record<string, unknown>[]) {
  return vi.fn(async (input: RequestInfo | URL) => {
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
      const parsed = new URL(url, 'http://localhost')
      return page(parsed.searchParams.get('path') ?? '', entries)
    }
    return json({}, 404)
  })
}

describe('regressões do PR #24', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('reserva a altura da barra de seleção nos dois painéis antes do clique', async () => {
    vi.stubGlobal('fetch', baseMocks([file('nota.txt')]))

    const { container } = render(<App />)
    const origin = within(await screen.findByRole('region', { name: 'Painel Origem' }))
    expect(container.querySelectorAll('.cais-selection-slot')).toHaveLength(2)
    expect(screen.getAllByText('Selecione um item para copiar, mover ou renomear.')).toHaveLength(2)

    fireEvent.click(await origin.findByRole('option', { name: /^nota\.txt/ }))

    expect(container.querySelectorAll('.cais-selection-slot')).toHaveLength(2)
    expect(screen.getAllByText('Selecione um item para copiar, mover ou renomear.')).toHaveLength(1)
  })

  it('foca a busca ao abrir e devolve o foco ao fechar, com Tab preso no drawer', async () => {
    vi.stubGlobal('fetch', baseMocks([file('nota.txt')]))

    render(<App />)
    const trigger = await screen.findByRole('button', { name: 'Buscar' })
    const list = await screen.findByRole('listbox', { name: 'Arquivos do painel Origem' })

    trigger.focus()
    fireEvent.click(trigger)
    let input = await screen.findByLabelText('Termo de busca')
    await waitFor(() => expect(input).toHaveFocus())

    const drawer = screen.getByRole('dialog', { name: 'Buscar arquivos' })
    const focusables = Array.from(
      drawer.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    )
    const first = drawer.querySelector<HTMLElement>('.cais-drawer-head button')
    const last = focusables[focusables.length - 1]
    expect(first).not.toBeNull()
    last.focus()
    fireEvent.keyDown(last, { key: 'Tab' })
    expect(first).toHaveFocus()
    fireEvent.keyDown(first as HTMLElement, { key: 'Tab', shiftKey: true })
    expect(last).toHaveFocus()

    input.focus()
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Buscar arquivos' })).not.toBeInTheDocument(),
    )
    await waitFor(() => expect(trigger).toHaveFocus())

    trigger.focus()
    fireEvent.click(trigger)
    input = await screen.findByLabelText('Termo de busca')
    await waitFor(() => expect(input).toHaveFocus())
    const reopened = screen.getByRole('dialog', { name: 'Buscar arquivos' })
    fireEvent.click(within(reopened).getByRole('button', { name: 'Fechar' }))
    await waitFor(() => expect(trigger).toHaveFocus())

    list.focus()
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    const palette = await screen.findByRole('dialog', { name: 'Paleta de comandos' })
    fireEvent.click(within(palette).getByRole('button', { name: /Buscar arquivo/ }))
    input = await screen.findByLabelText('Termo de busca')
    await waitFor(() => expect(input).toHaveFocus())
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(list).toHaveFocus())
  })

  it('liga a câmera e o seletor de arquivos ao painel de origem', async () => {
    vi.stubGlobal('fetch', baseMocks([file('nota.txt')]))
    const { container } = render(<App />)
    const origin = within(await screen.findByRole('region', { name: 'Painel Origem' }))
    await origin.findByRole('option', { name: /^nota\.txt/ })

    const camera = container.querySelector<HTMLInputElement>('input[capture="environment"]')
    const picker = container.querySelector<HTMLInputElement>('input[type="file"][multiple]')
    expect(camera).not.toBeNull()
    expect(picker).not.toBeNull()
    // O gerenciador aceita o arquivo escolhido e deixa o servidor decidir o
    // tipo; a fila mostra a origem e o motivo de uma recusa.
    expect(camera).not.toHaveAttribute('accept')

    const cameraClick = vi.spyOn(camera as HTMLInputElement, 'click')
    fireEvent.click(screen.getByRole('button', { name: 'Tirar foto em Origem' }))
    expect(cameraClick).toHaveBeenCalled()

    const pickerClick = vi.spyOn(picker as HTMLInputElement, 'click')
    fireEvent.click(screen.getByRole('button', { name: 'Enviar para Origem' }))
    expect(pickerClick).toHaveBeenCalled()
  })

  it('confirma mover pela paleta, mostra origem/destino e adota o nome final da API', async () => {
    const moves: Record<string, unknown>[] = []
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
          return page('', [file('nota.txt')])
        }
        if (url.includes('/api/roots/dados/entries')) {
          return page('', [file('nota.txt')])
        }
        if (url.endsWith('/api/roots/dados/move') && init?.method === 'POST') {
          moves.push(JSON.parse(String(init.body)))
          return json({
            path: 'nota (1).txt',
            name: 'nota (1).txt',
            kind: 'file',
            size: 4,
            modified_ms: 1,
          })
        }
        return json({}, 404)
      }),
    )

    render(<App />)
    const origin = within(await screen.findByRole('region', { name: 'Painel Origem' }))
    const entry = await origin.findByRole('option', { name: /^nota\.txt/ })
    fireEvent.click(entry)

    fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
    fireEvent.click(screen.getByRole('button', { name: 'Mover seleção para o outro painel' }))

    const dialog = await screen.findByRole('dialog', { name: 'Mover item' })
    expect(
      within(dialog).getByText(
        'Mover nota.txt de dados:nota.txt para backup:nota.txt.',
      ),
    ).toBeInTheDocument()
    expect(within(dialog).getByRole('status')).toHaveTextContent(
      'O destino já tem um item com este nome',
    )
    expect(moves).toHaveLength(0)

    fireEvent.change(within(dialog).getByLabelText('Se o destino existir'), {
      target: { value: 'overwrite' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Mover' }))

    await waitFor(() => expect(moves).toHaveLength(1))
    expect(moves[0]).toEqual({
      path: 'nota.txt',
      target_root: 'backup',
      target_path: 'nota.txt',
      on_conflict: 'overwrite',
    })
    expect(await screen.findByTitle('nota.txt → nota (1).txt')).toBeInTheDocument()
    expect(await screen.findByText('concluído')).toBeInTheDocument()
  })

  it('fecha preview com Esc e protege rascunho antes de descartar', async () => {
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
          return page('', [file('doc.txt')])
        }
        if (url.includes('/api/roots/dados/file')) {
          return json({
            path: 'doc.txt',
            size: 4,
            hash: 'abcdef0123456789abcdef0123456789',
            encoding: 'utf-8',
            binary: false,
            editable: true,
            read_only: false,
            mime: 'text/plain',
            content: 'abc',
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
    const origin = within(await screen.findByRole('region', { name: 'Painel Origem' }))
    fireEvent.doubleClick(await origin.findByRole('option', { name: /^doc\.txt/ }))
    await screen.findByRole('dialog', { name: /Preview de doc\.txt/ })

    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: /Preview de doc\.txt/ })).not.toBeInTheDocument(),
    )

    fireEvent.doubleClick(await origin.findByRole('option', { name: /^doc\.txt/ }))
    const editor = await screen.findByLabelText('Conteúdo do arquivo')
    fireEvent.change(editor, { target: { value: 'alterado' } })

    fireEvent.keyDown(window, { key: 'Escape' })
    const prompt = await screen.findByRole('dialog', { name: 'Alterações não salvas' })
    expect(screen.getByRole('dialog', { name: /Preview de doc\.txt/ })).toBeInTheDocument()
    fireEvent.click(within(prompt).getByRole('button', { name: 'Continuar editando' }))

    fireEvent.keyDown(window, { key: 'Escape' })
    const again = await screen.findByRole('dialog', { name: 'Alterações não salvas' })
    fireEvent.click(within(again).getByRole('button', { name: 'Descartar e sair' }))
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: /Preview de doc\.txt/ })).not.toBeInTheDocument(),
    )
  })

  it('prende o foco no diálogo e devolve ao botão de origem', async () => {
    vi.stubGlobal('fetch', baseMocks([]))

    render(<App />)
    const origin = within(await screen.findByRole('region', { name: 'Painel Origem' }))
    const trigger = await origin.findByRole('button', { name: 'Nova pasta em Origem' })
    trigger.focus()
    fireEvent.click(trigger)

    const dialog = await screen.findByRole('dialog', { name: 'Nova pasta' })
    const input = within(dialog).getByLabelText('Nome da pasta')
    const cancel = within(dialog).getByRole('button', { name: 'Cancelar' })
    await waitFor(() => expect(input).toHaveFocus())

    cancel.focus()
    fireEvent.keyDown(cancel, { key: 'Tab' })
    expect(input).toHaveFocus()

    input.focus()
    fireEvent.keyDown(input, { key: 'Tab', shiftKey: true })
    expect(cancel).toHaveFocus()

    fireEvent.click(cancel)
    await waitFor(() => expect(trigger).toHaveFocus())
  })

  it('abre a linha certa ao dar duplo clique, com e sem seleção anterior', async () => {
    const requested: string[] = []
    const names = Array.from({ length: 30 }, (_, index) => `linha-${String(index).padStart(2, '0')}`)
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
          const parsed = new URL(url, 'http://localhost')
          const path = parsed.searchParams.get('path') ?? ''
          requested.push(path)
          if (path) {
            return page(path, [])
          }
          return page('', names.map(directory))
        }
        return json({}, 404)
      }),
    )

    render(<App />)
    const origin = within(await screen.findByRole('region', { name: 'Painel Origem' }))
    await origin.findByRole('option', { name: /^linha-00/ })

    async function openIndex(index: number, prior?: number) {
      const rows = await origin.findAllByRole('option', { name: /^linha-/ })
      if (prior !== undefined) {
        fireEvent.click(rows[prior])
      }
      fireEvent.doubleClick(rows[index])
      await waitFor(() => expect(requested).toContain(names[index]))
      fireEvent.click(origin.getByRole('button', { name: 'dados' }))
      await waitFor(() =>
        expect(origin.getAllByRole('option', { name: /^linha-/ }).length).toBe(30),
      )
    }

    await openIndex(0)
    await openIndex(15)
    await openIndex(29)
    await openIndex(0, 7)
    await openIndex(15, 2)
    await openIndex(29, 1)

    expect(requested).toContain('linha-00')
    expect(requested).toContain('linha-15')
    expect(requested).toContain('linha-29')
  })

  it('escapa bidi no rodapé da fila e nos tooltips de envio', () => {
    render(
      <>
        <TransferQueue
          tasks={[
            {
              id: '1',
              mode: 'move',
              name: '\u202Etxt.exe',
              fromRoot: 'dados',
              fromPath: '\u202Etxt.exe',
              toRoot: 'backup',
              toPath: 'ok.txt',
              policy: 'rename',
              status: 'done',
            },
          ]}
          onClearFinished={() => {}}
          onRetry={() => {}}
        />
        <UploadQueue
          tasks={[
            {
              id: '2',
              root: 'dados',
              path: 'pasta/a\uFFFD.txt',
              name: 'a\uFFFD.txt',
              size: 4,
              uploaded: 2,
              status: 'uploading',
            },
          ]}
          onClearFinished={() => {}}
        />
      </>,
    )

    expect(screen.getByText(/\\u\{202e\}txt\.exe/)).toBeInTheDocument()
    expect(screen.getByTitle(/\\u\{202e\}txt\.exe/)).toBeInTheDocument()
    expect(screen.getByTitle('pasta/a\uFFFD.txt')).toBeInTheDocument()
    expect(screen.getByText('pasta/a\uFFFD.txt')).toBeInTheDocument()
  })
})
