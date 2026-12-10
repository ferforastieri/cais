import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { TextContent } from './api'
import { Editor } from './Editor'
import { highlight } from './highlight'

const file: TextContent = {
  path: 'nota.ts',
  size: 28,
  hash: 'sha256:abc',
  encoding: 'utf-8',
  binary: false,
  editable: true,
  read_only: false,
  mime: 'text/typescript',
  content: 'const a = 1\nconst b = 2\n',
  start_line: 1,
  end_line: 2,
  total_lines: 2,
  truncated: false,
  warnings: [],
}

describe('Editor', () => {
  it('marca alteração não salva e libera o botão de salvar', () => {
    render(<Editor root="dados" file={file} onSaved={vi.fn()} onReload={vi.fn()} />)

    const save = screen.getByRole('button', { name: 'Salvar' })
    expect(save).toBeDisabled()

    fireEvent.change(screen.getByLabelText('Conteúdo do arquivo'), {
      target: { value: 'const a = 3\nconst b = 2\n' },
    })

    expect(screen.getByRole('status')).toHaveTextContent('Alterações não salvas')
    expect(save).toBeEnabled()
  })

  it('busca dentro do arquivo e informa a posição do resultado', () => {
    render(<Editor root="dados" file={file} onSaved={vi.fn()} onReload={vi.fn()} />)

    fireEvent.change(screen.getByLabelText('Buscar no arquivo'), {
      target: { value: 'const b' },
    })

    expect(screen.getByText('1 de 1')).toBeInTheDocument()
  })

  it('desabilita a edição quando a raiz é somente leitura', () => {
    render(
      <Editor
        root="dados"
        file={{ ...file, editable: false, read_only: true }}
        onSaved={vi.fn()}
        onReload={vi.fn()}
      />,
    )

    expect(screen.getByLabelText('Conteúdo do arquivo')).toHaveAttribute('readonly')
    expect(screen.getByText(/modo somente leitura/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Salvar' })).toBeDisabled()
  })

  it('não trava com comentário aberto patológico repetido', () => {
    const pathological = '/*a'.repeat(60_000)
    const started = performance.now()
    const nodes = highlight(pathological, 'text')
    const elapsed = performance.now() - started

    expect(nodes.length).toBeGreaterThan(0)
    expect(elapsed).toBeLessThan(2_000)
  })
})
