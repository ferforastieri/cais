import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { TextContent } from './api'
import { Editor } from './Editor'
import { highlight, highlightLines } from './highlight'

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

  it('usa Ctrl+K para focar a busca do arquivo sem abrir a busca global', () => {
    render(<Editor root="dados" file={file} onSaved={vi.fn()} onReload={vi.fn()} />)

    const content = screen.getByLabelText('Conteúdo do arquivo')
    content.focus()
    fireEvent.keyDown(content, { key: 'k', ctrlKey: true })

    expect(screen.getByLabelText('Buscar no arquivo')).toHaveFocus()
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

  it('renderiza só as linhas visíveis de um arquivo com 20 mil linhas', () => {
    const content = Array.from({ length: 20_000 }, (_, index) => `linha ${index}`).join('\n')
    const largeFile: TextContent = {
      ...file,
      content,
      size: content.length,
      total_lines: 20_000,
      end_line: 20_000,
    }

    const started = performance.now()
    render(
      <Editor root="dados" file={largeFile} onSaved={vi.fn()} onReload={vi.fn()} />,
    )
    const mounted = performance.now() - started

    expect(document.querySelectorAll('[data-editor-line]').length).toBeLessThan(80)
    expect(mounted).toBeLessThan(3_000)

    const textarea = screen.getByLabelText('Conteúdo do arquivo')
    fireEvent.change(textarea, { target: { value: `${content}\nlinha nova` } })

    expect(document.querySelectorAll('[data-editor-line]').length).toBeLessThan(80)
  })

  it('mantém comentário de várias linhas destacado por linha', () => {
    const segments = highlightLines('/* abre\nfecha */ const a = 1', 'typescript')

    expect(segments[0].some((segment) => segment.kind === 'comment')).toBe(true)
    expect(segments[1].some((segment) => segment.kind === 'comment')).toBe(true)
    expect(segments[1].some((segment) => segment.kind === 'keyword')).toBe(true)
  })
})
