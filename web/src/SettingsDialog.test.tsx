import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { SettingsDialog } from './SettingsDialog'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('SettingsDialog', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('lista, adiciona, libera escrita e remove pastas permitidas', async () => {
    let roots = [
      { name: 'dados', path: '/srv/dados', read_only: true },
      { name: 'fotos', path: '/srv/fotos', read_only: false },
    ]
    const calls: { url: string; method: string; body?: unknown }[] = []
    const onChanged = vi.fn(async () => undefined)

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const method = init?.method ?? 'GET'
        if (url.endsWith('/api/auth/csrf')) {
          return json({ csrf_token: 'csrf' })
        }
        if (url.endsWith('/api/settings/roots') && method === 'GET') {
          return json({ roots })
        }
        if (url.endsWith('/api/settings/roots') && method === 'POST') {
          const body = JSON.parse(String(init?.body)) as {
            name?: string
            path: string
            read_only?: boolean
          }
          calls.push({ url, method, body })
          roots = [
            ...roots,
            { name: body.name || 'raiz', path: body.path, read_only: body.read_only ?? false },
          ]
          return json({ roots }, 201)
        }
        if (url.endsWith('/api/settings/roots/dados') && method === 'PUT') {
          const body = JSON.parse(String(init?.body)) as { read_only?: boolean }
          calls.push({ url, method, body })
          roots = roots.map((root) =>
            root.name === 'dados' ? { ...root, read_only: body.read_only ?? root.read_only } : root,
          )
          return json({ roots })
        }
        if (url.endsWith('/api/settings/roots/fotos') && method === 'DELETE') {
          calls.push({ url, method })
          roots = roots.filter((root) => root.name !== 'fotos')
          return new Response(null, { status: 204 })
        }
        return json({}, 404)
      }),
    )

    render(<SettingsDialog onClose={vi.fn()} onChanged={onChanged} />)

    const dialog = screen.getByRole('dialog', { name: 'Pastas permitidas' })
    expect(await within(dialog).findByText('/srv/dados')).toBeInTheDocument()
    expect(within(dialog).getByText('somente leitura')).toBeInTheDocument()

    fireEvent.change(within(dialog).getByLabelText('Caminho da pasta'), {
      target: { value: '/' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Adicionar pasta' }))
    expect(await within(dialog).findByText('/')).toBeInTheDocument()
    expect(calls[0]).toMatchObject({
      method: 'POST',
      body: { path: '/', read_only: false },
    })
    expect(onChanged).toHaveBeenCalled()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Permitir escrita' }))
    await waitFor(() =>
      expect(calls.some((call) => call.method === 'PUT' && call.url.includes('/dados'))).toBe(true),
    )
    expect(await within(dialog).queryByText('somente leitura')).not.toBeInTheDocument()

    const photoRow = within(dialog).getByText('/srv/fotos').closest('li')
    expect(photoRow).not.toBeNull()
    fireEvent.click(within(photoRow as HTMLElement).getByRole('button', { name: 'Remover' }))
    await waitFor(() => expect(within(dialog).queryByText('/srv/fotos')).not.toBeInTheDocument())
    expect(calls.some((call) => call.method === 'DELETE')).toBe(true)
  })

  it('mostra o erro do servidor quando a pasta não existe', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.endsWith('/api/auth/csrf')) {
          return json({ csrf_token: 'csrf' })
        }
        if (url.endsWith('/api/settings/roots') && (init?.method ?? 'GET') === 'GET') {
          return json({ roots: [] })
        }
        if (url.endsWith('/api/settings/roots') && init?.method === 'POST') {
          return json({ error: 'a pasta não existe ou não pode ser lida' }, 400)
        }
        return json({}, 404)
      }),
    )

    render(<SettingsDialog onClose={vi.fn()} onChanged={vi.fn()} />)
    const dialog = screen.getByRole('dialog', { name: 'Pastas permitidas' })
    await within(dialog).findByText(/Nenhuma pasta permitida/)

    fireEvent.change(within(dialog).getByLabelText('Caminho da pasta'), {
      target: { value: '/nao-existe' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Adicionar pasta' }))

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      'a pasta não existe ou não pode ser lida',
    )
  })
})
