import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { Entry } from './api'
import { VirtualList } from './VirtualList'

function hundredThousand(): Entry[] {
  return Array.from({ length: 100_000 }, (_, index) => ({
    name: `arquivo-${String(index).padStart(6, '0')}.txt`,
    kind: 'file' as const,
    size: index,
    modified_ms: 1,
    hidden: false,
  }))
}

describe('VirtualList', () => {
  it('abre 100 mil entradas montando só a janela visível', () => {
    const entries = hundredThousand()
    const started = performance.now()

    const { container } = render(
      <VirtualList
        entries={entries}
        selectedIndex={-1}
        label="Arquivos de teste"
        loadingMore={false}
        hasMore={false}
        empty={<p>vazio</p>}
        onSelect={() => undefined}
        onOpen={() => undefined}
        onNearEnd={() => undefined}
        onRename={() => undefined}
        onDelete={() => undefined}
      />,
    )

    const elapsed = performance.now() - started
    expect(container.querySelectorAll('[role="option"]').length).toBeLessThan(90)
    expect(container.querySelectorAll('*').length).toBeLessThan(500)
    expect(elapsed).toBeLessThan(400)

    const list = screen.getByRole('listbox', { name: 'Arquivos de teste' })
    list.scrollTop = 100_000 * 28 - 320
    fireEvent.scroll(list)

    expect(screen.getByRole('option', { name: /^arquivo-099999\.txt/ })).toBeInTheDocument()
    expect(container.querySelectorAll('[role="option"]').length).toBeLessThan(90)
  })

  it('usa linhas de 44 px em tela de toque', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('max-width'),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }))
    try {
      const entries: Entry[] = [
        { name: 'a.txt', kind: 'file', size: 1, modified_ms: 1, hidden: false },
      ]
      render(
        <VirtualList
          entries={entries}
          selectedIndex={-1}
          label="Arquivos de toque"
          loadingMore={false}
          hasMore={false}
          empty={<p>vazio</p>}
          onSelect={() => undefined}
          onOpen={() => undefined}
          onNearEnd={() => undefined}
          onRename={() => undefined}
          onDelete={() => undefined}
        />,
      )
      const option = screen.getByRole('option', { name: /^a\.txt/ })
      expect(option).toHaveStyle({ height: '44px' })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('navega por teclado, abre com Enter e chama renomear/apagar', () => {    const entries: Entry[] = [
      { name: 'a.txt', kind: 'file', size: 1, modified_ms: 1, hidden: false },
      { name: 'b.txt', kind: 'file', size: 2, modified_ms: 1, hidden: false },
    ]
    const onSelect = vi.fn()
    const onOpen = vi.fn()
    const onRename = vi.fn()
    const onDelete = vi.fn()

    render(
      <VirtualList
        entries={entries}
        selectedIndex={0}
        label="Arquivos"
        loadingMore={false}
        hasMore={false}
        empty={<p>vazio</p>}
        onSelect={onSelect}
        onOpen={onOpen}
        onNearEnd={() => undefined}
        onRename={onRename}
        onDelete={onDelete}
      />,
    )

    const list = screen.getByRole('listbox')
    fireEvent.keyDown(list, { key: 'ArrowDown' })
    expect(onSelect).toHaveBeenLastCalledWith(1)

    fireEvent.keyDown(list, { key: 'Enter' })
    expect(onOpen).toHaveBeenCalledWith(entries[0])

    fireEvent.keyDown(list, { key: 'F2' })
    expect(onRename).toHaveBeenCalledWith(entries[0])

    fireEvent.keyDown(list, { key: 'Delete' })
    expect(onDelete).toHaveBeenCalledWith(entries[0])
  })
})
