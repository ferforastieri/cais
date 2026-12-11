import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import App from './App'
import { PWA_RECONNECT_EVENT } from './pwa'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function file(name: string) {
  return { name, kind: 'file', size: 4, modified_ms: 1, hidden: false }
}

function directoryPage(entries: Record<string, unknown>[]) {
  return json({
    root: 'dados',
    read_only: false,
    path: '',
    sort: 'name',
    order: 'asc',
    entries,
    next_cursor: null,
  })
}

function textFile() {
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

describe('reconexão do PWA', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('refaz a leitura sem perder a seleção do painel', async () => {
    let entriesCalls = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.endsWith('/api/setup/status')) return json({ needs_setup: false })
        if (url.endsWith('/api/auth/session')) {
          return json({ authenticated: true, user: { username: 'admin', role: 'admin' } })
        }
        if (url.endsWith('/api/roots')) return json({ roots: [{ name: 'dados', read_only: false }] })
        if (url.includes('/api/roots/dados/entries')) {
          entriesCalls += 1
          return directoryPage(
            entriesCalls === 1
              ? [file('a.txt'), file('b.txt')]
              : [file('a.txt'), file('b.txt'), file('c.txt')],
          )
        }
        return json({}, 404)
      }),
    )

    render(<App />)
    const origin = within(await screen.findByRole('region', { name: 'Arquivos' }))
    fireEvent.click(await origin.findByRole('option', { name: /^b\.txt/ }))
    expect(await origin.findByRole('option', { name: /^b\.txt/ })).toHaveAttribute(
      'aria-selected',
      'true',
    )

    window.dispatchEvent(new Event(PWA_RECONNECT_EVENT))

    await waitFor(() => expect(entriesCalls).toBe(2))
    await waitFor(() =>
      expect(
        within(screen.getByRole('region', { name: 'Arquivos' })).getByRole('option', {
          name: /^c\.txt/,
        }),
      ).toBeInTheDocument(),
    )
    expect(
      within(screen.getByRole('region', { name: 'Arquivos' })).getByRole('option', {
        name: /^b\.txt/,
      }),
    ).toHaveAttribute('aria-selected', 'true')
  })

  it('mantém o rascunho aberto no editor durante a reconexão', async () => {
    let entriesCalls = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.endsWith('/api/setup/status')) return json({ needs_setup: false })
        if (url.endsWith('/api/auth/session')) {
          return json({ authenticated: true, user: { username: 'admin', role: 'admin' } })
        }
        if (url.endsWith('/api/roots')) return json({ roots: [{ name: 'dados', read_only: false }] })
        if (url.includes('/api/roots/dados/entries')) {
          entriesCalls += 1
          return directoryPage([file('nota.txt')])
        }
        if (url.includes('/api/roots/dados/file')) return textFile()
        return json({}, 404)
      }),
    )

    render(<App />)
    const origin = within(await screen.findByRole('region', { name: 'Arquivos' }))
    fireEvent.doubleClick(await origin.findByRole('option', { name: /^nota\.txt/ }))

    const editor = await screen.findByLabelText('Conteúdo do arquivo')
    fireEvent.change(editor, { target: { value: 'rascunho local\n' } })

    window.dispatchEvent(new Event(PWA_RECONNECT_EVENT))

    await waitFor(() => expect(entriesCalls).toBe(2))
    expect(screen.getByLabelText('Conteúdo do arquivo')).toHaveValue('rascunho local\n')
  })
})
