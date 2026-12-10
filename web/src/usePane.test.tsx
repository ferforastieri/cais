import { useEffect } from 'react'
import { act, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { usePane, type PaneController } from './usePane'

let pane: PaneController

function Harness() {
  const current = usePane([{ name: 'dados', read_only: false }], 0)
  useEffect(() => {
    pane = current
  })
  return <div data-testid="count">{current.entries.length}</div>
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function page(path: string, entries: { name: string }[], nextCursor: string | null) {
  return {
    root: 'dados',
    read_only: false,
    path,
    sort: 'name',
    order: 'asc',
    entries: entries.map(({ name }) => ({
      name,
      kind: 'file',
      size: 1,
      modified_ms: 1,
      hidden: false,
    })),
    next_cursor: nextCursor,
  }
}

function deferred() {
  let resolve!: (response: Response) => void
  const promise = new Promise<Response>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('usePane', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('pagina 2.000 itens no painel padrão sem pedir a raiz vazia', async () => {
    const urls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        urls.push(url)
        if (url.endsWith('/api/roots')) {
          return json({ roots: [{ name: 'dados', read_only: false }] })
        }
        const parsed = new URL(url, 'http://localhost')
        const cursor = parsed.searchParams.get('cursor')
        const current = cursor ? Number(cursor.slice(1)) : 0
        const entries = Array.from({ length: 500 }, (_, index) => ({
          name: `item-${String(current * 500 + index).padStart(4, '0')}.txt`,
        }))
        return json(page('', entries, current < 3 ? `c${current + 1}` : null))
      }),
    )

    render(<Harness />)
    await waitFor(() => expect(pane.entries).toHaveLength(500))

    for (const expected of [1000, 1500, 2000]) {
      await act(async () => {
        await pane.loadMore()
      })
      expect(pane.entries).toHaveLength(expected)
    }

    expect(new Set(pane.entries.map((entry) => entry.name)).size).toBe(2000)
    const calls = urls.filter((url) => url.includes('/api/roots/'))
    expect(calls.every((url) => url.includes('/api/roots/dados/entries'))).toBe(true)
    expect(calls.some((url) => url.includes('/api/roots//entries'))).toBe(false)
  })

  it('descarta a resposta de loadMore quando a pasta muda antes dela chegar', async () => {
    const stale = deferred()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.endsWith('/api/roots')) {
          return json({ roots: [{ name: 'dados', read_only: false }] })
        }
        const parsed = new URL(url, 'http://localhost')
        const path = parsed.searchParams.get('path') ?? ''
        const cursor = parsed.searchParams.get('cursor')
        if (path === 'muitos') {
          return json(
            page(
              'muitos',
              Array.from({ length: 20 }, (_, index) => ({ name: `novo-${index}.txt` })),
              null,
            ),
          )
        }
        if (cursor === 'antigo') {
          return stale.promise
        }
        return json(page('', [{ name: 'muitos' }], 'antigo'))
      }),
    )

    render(<Harness />)
    await waitFor(() => expect(pane.entries).toHaveLength(1))

    let oldLoad = Promise.resolve()
    act(() => {
      oldLoad = pane.loadMore()
    })
    await waitFor(() => expect(pane.loadingMore).toBe(true))

    act(() => {
      pane.navigate('muitos')
    })
    await waitFor(() => expect(pane.path).toBe('muitos'))
    await waitFor(() => expect(pane.entries).toHaveLength(20))

    await act(async () => {
      stale.resolve(
        json(
          page(
            '',
            Array.from({ length: 500 }, (_, index) => ({ name: `antigo-${index}.txt` })),
            null,
          ),
        ),
      )
      await oldLoad
    })

    expect(pane.entries).toHaveLength(20)
    expect(pane.entries.some((entry) => entry.name.startsWith('antigo-'))).toBe(false)
    expect(pane.entries[0].name).toBe('novo-0.txt')
  })
})
