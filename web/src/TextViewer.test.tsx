import { render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { TextContent } from './api'
import { TextViewer } from './TextViewer'

const file: TextContent = {
  path: 'grande.txt',
  size: 2 * 1024 * 1024,
  hash: null,
  encoding: 'utf-8',
  binary: false,
  editable: false,
  read_only: false,
  mime: 'text/plain',
  content: null,
  start_line: 1,
  end_line: 1,
  total_lines: 100_000,
  truncated: true,
  warnings: [],
}

describe('TextViewer', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('carrega só a janela visível de um arquivo com 100 mil linhas', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL) => {
      const content = Array.from({ length: 200 }, (_, index) => `linha ${index}`).join('\n')
      return new Response(
        JSON.stringify({ ...file, content: `${content}\n` }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })
    vi.stubGlobal('fetch', fetchMock)

    const started = performance.now()
    render(<TextViewer root="dados" file={file} />)
    const mounted = performance.now() - started

    expect(screen.getByText(/Arquivo grande/)).toBeInTheDocument()
    expect(document.querySelectorAll('[data-reader-line]').length).toBeLessThan(80)
    expect(mounted).toBeLessThan(2_000)

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    const requested = String(fetchMock.mock.calls[0][0])
    expect(requested).toContain('start_line=1')
    expect(requested).toContain('max_lines=200')
    await waitFor(() => expect(screen.getByText('linha 3')).toBeInTheDocument())
  })

  it('mostra o aviso de codificação de uma amostra Latin-1 acima do limite', async () => {
    const latin: TextContent = {
      ...file,
      path: 'latino-grande.txt',
      encoding: 'nao-utf8',
      total_lines: 2_500,
      warnings: [
        'codificação não reconhecida como UTF-8; caracteres inválidos aparecem como �',
        'edição desabilitada para codificação não UTF-8; converta o arquivo antes de editar',
        'trecho limitado pelo teto de bytes',
      ],
    }
    const fetchMock = vi.fn(async () => {
      return new Response(
        JSON.stringify({ ...latin, content: 'caf�\n' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<TextViewer root="dados" file={latin} />)

    expect(screen.getByText(/codificação não reconhecida como UTF-8/)).toBeInTheDocument()
    expect(
      screen.getByText(/edição desabilitada para codificação não UTF-8/),
    ).toBeInTheDocument()
    expect(screen.queryByText(/trecho limitado pelo teto de bytes/)).not.toBeInTheDocument()
    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
  })
})
