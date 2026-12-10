import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { SearchPanel } from './SearchPanel'
import { TRUNCATE_REASONS, parseTruncateReason, type SearchPage } from './api'

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function page(overrides: Partial<SearchPage> = {}): SearchPage {
  return {
    root: 'dados',
    mode: 'content',
    query: 'segredo',
    path: '',
    items: [
      {
        path: 'notas/segredo.txt',
        name: 'segredo.txt',
        display_name: 'segredo.txt',
        unsafe_name: false,
        kind: 'file',
        size: 12,
        modified_ms: 1,
        matches: [{ line: 3, text: 'um segredo <img src=x onerror=alert(1)>' }],
        matches_truncated: false,
      },
    ],
    next_cursor: null,
    truncated: false,
    reason: null,
    cancelled: false,
    elapsed_ms: 12,
    stats: {
      entries: 20,
      files_read: 3,
      skipped_binary: 1,
      files_capped: 0,
      skipped_ignored: 2,
      skipped_mounts: 0,
      skipped_symlinks: 0,
      skipped_depth: 0,
      skipped_errors: 0,
    },
    ...overrides,
  }
}

describe('SearchPanel', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('mostra estado vazio e busca conteúdo com trecho escapado', async () => {
    const onOpen = vi.fn()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/api/roots/dados/search')) {
          return json(page())
        }
        return json({}, 404)
      }),
    )

    render(<SearchPanel root="dados" path="" onClose={() => undefined} onOpen={onOpen} />)

    expect(screen.getByText('Digite para buscar.')).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Termo de busca'), { target: { value: 'segredo' } })

    expect(await screen.findByText('segredo')).toBeInTheDocument()
    expect(document.querySelector('img')).toBeNull()
    expect(screen.getByText('3')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /notas\/segredo\.txt/ }))
    expect(onOpen).toHaveBeenCalledWith(
      expect.objectContaining({ path: 'notas/segredo.txt', kind: 'file' }),
    )
  })

  it('explica quando a busca para antes do primeiro resultado', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes('/api/roots/dados/search')) {
          return json(
            page({
              items: [],
              truncated: true,
              reason: 'entradas',
              next_cursor: 'v1:616263',
            }),
          )
        }
        return json({}, 404)
      }),
    )

    render(<SearchPanel root="dados" path="" onClose={() => undefined} onOpen={() => undefined} />)
    fireEvent.change(screen.getByLabelText('Termo de busca'), { target: { value: 'segredo' } })

    expect(
      await screen.findByText('A busca parou antes do primeiro resultado.'),
    ).toBeInTheDocument()
    expect(screen.getByText(/entradas demais/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Carregar mais' })).toBeInTheDocument()
  })

  it('mostra tempo e Carregar mais quando a página vazia tem cursor', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes('/api/roots/dados/search')) {
          return json(
            page({
              items: [],
              truncated: true,
              reason: 'tempo',
              next_cursor: 'start',
            }),
          )
        }
        return json({}, 404)
      }),
    )

    render(<SearchPanel root="dados" path="" onClose={() => undefined} onOpen={() => undefined} />)
    fireEvent.change(screen.getByLabelText('Termo de busca'), { target: { value: 'segredo' } })

    expect(
      await screen.findByText('A busca passou do tempo máximo e devolveu o que encontrou até parar.'),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Carregar mais' })).toBeInTheDocument()
  })

  it('mostra nome NFD em NFC e marca o nome bruto diferente', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes('/api/roots/dados/search')) {
          return json(
            page({
              items: [
                {
                  path: 'notas/e\u0301.txt',
                  name: 'e\u0301.txt',
                  display_name: 'é.txt',
                  unsafe_name: true,
                  kind: 'file',
                  size: 3,
                  modified_ms: 1,
                  matches: [],
                  matches_truncated: false,
                },
              ],
            }),
          )
        }
        return json({}, 404)
      }),
    )

    render(<SearchPanel root="dados" path="" onClose={() => undefined} onOpen={() => undefined} />)
    fireEvent.change(screen.getByLabelText('Termo de busca'), { target: { value: 'segredo' } })

    expect(await screen.findByText('notas/é.txt')).toBeInTheDocument()
    expect(screen.getByLabelText('nome suspeito')).toBeInTheDocument()
  })

  it('mostra profundidade, arquivo grande e permissão no truncamento', async () => {
    const truncated = page({ items: [], truncated: true, reason: 'permissao', next_cursor: null })
    truncated.stats = {
      ...truncated.stats,
      skipped_permissions: 2,
      skipped_depth: 1,
      files_capped: 3,
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes('/api/roots/dados/search')) {
          return json(truncated)
        }
        return json({}, 404)
      }),
    )

    render(<SearchPanel root="dados" path="" onClose={() => undefined} onOpen={() => undefined} />)
    fireEvent.change(screen.getByLabelText('Termo de busca'), { target: { value: 'segredo' } })

    expect(await screen.findByText(/itens sem permissão/)).toBeInTheDocument()
    expect(screen.getByText(/profundidade máxima/)).toBeInTheDocument()
    expect(screen.getByText(/lidos só até o limite/)).toBeInTheDocument()
  })

  it('para a busca sem descartar os resultados parciais', async () => {
    let resolveSearch: ((response: Response) => void) | null = null
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/api/roots/dados/search')) {
          return new Promise<Response>((resolve) => {
            resolveSearch = resolve
          })
        }
        if (url.endsWith('/api/auth/csrf')) {
          return Promise.resolve(json({ csrf_token: 'csrf' }))
        }
        if (url.includes('/api/search/')) {
          resolveSearch?.(
            json(
              page({
                cancelled: true,
                reason: 'cancelada',
                truncated: true,
              }),
            ),
          )
          return Promise.resolve(json({}, 204))
        }
        return Promise.resolve(json({}, 404))
      }),
    )

    render(<SearchPanel root="dados" path="" onClose={() => undefined} onOpen={() => undefined} />)
    fireEvent.change(screen.getByLabelText('Termo de busca'), { target: { value: 'lento' } })

    await waitFor(() => expect(screen.getByRole('button', { name: 'Parar' })).toBeInTheDocument(), {
      timeout: 2_000,
    })
    fireEvent.click(screen.getByRole('button', { name: 'Parar' }))

    expect(
      await screen.findByText('notas/segredo.txt'),
    ).toBeInTheDocument()
    expect(screen.getByText(/Busca parada/)).toBeInTheDocument()
    expect(screen.queryByText('Nenhum resultado')).not.toBeInTheDocument()
  })

  it('mostra o motivo de arquivo grande e não o texto de tempo', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).includes('/api/roots/dados/search')) {
          return json(
            page({
              items: [],
              truncated: true,
              reason: 'arquivo_grande',
              next_cursor: null,
              stats: { ...page().stats, files_capped: 1 },
            }),
          )
        }
        return json({}, 404)
      }),
    )

    render(<SearchPanel root="dados" path="" onClose={() => undefined} onOpen={() => undefined} />)
    fireEvent.change(screen.getByLabelText('Termo de busca'), { target: { value: 'marca' } })

    expect(await screen.findByText(/arquivo maior que o limite de leitura/)).toBeInTheDocument()
    expect(screen.queryByText(/terminar dentro do tempo/)).not.toBeInTheDocument()
  })

  it('rejeita motivo de truncamento fora da lista do contrato', () => {
    expect(parseTruncateReason('arquivogrande')).toBeNull()
    expect(parseTruncateReason('ArquivoGrande')).toBeNull()
    for (const reason of TRUNCATE_REASONS) {
      expect(parseTruncateReason(reason)).toBe(reason)
    }
  })
})
