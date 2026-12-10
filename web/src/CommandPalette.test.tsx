import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { CommandPalette, type PaletteAction } from './CommandPalette'

function actions(run: (id: string) => void): PaletteAction[] {
  return [
    { id: 'path', label: 'Abrir caminho…', keywords: 'pasta', run: () => run('path') },
    { id: 'theme', label: 'Alternar tema', keywords: 'cor', run: () => run('theme') },
    { id: 'trash', label: 'Abrir lixeira', keywords: 'apagados', run: () => run('trash') },
  ]
}

describe('CommandPalette', () => {
  it('foca o campo, filtra e executa com Enter', async () => {
    const run = vi.fn()
    const onClose = vi.fn()
    render(<CommandPalette actions={actions(run)} onClose={onClose} />)

    const input = screen.getByLabelText('Buscar comando')
    await waitFor(() => expect(input).toHaveFocus())

    fireEvent.change(input, { target: { value: 'tema' } })
    expect(screen.getByRole('option', { name: /Alternar tema/ })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: /Abrir lixeira/ })).not.toBeInTheDocument()

    fireEvent.keyDown(input, { key: 'Enter' })
    expect(run).toHaveBeenCalledWith('theme')
    expect(onClose).toHaveBeenCalled()
  })

  it('navega com as setas e fecha com Escape', () => {
    const run = vi.fn()
    const onClose = vi.fn()
    render(<CommandPalette actions={actions(run)} onClose={onClose} />)

    fireEvent.keyDown(screen.getByLabelText('Buscar comando'), { key: 'ArrowDown' })
    fireEvent.keyDown(screen.getByLabelText('Buscar comando'), { key: 'Enter' })
    expect(run).toHaveBeenCalledWith('theme')

    fireEvent.keyDown(screen.getByLabelText('Buscar comando'), { key: 'Escape' })
    expect(onClose).toHaveBeenCalled()
  })
})
