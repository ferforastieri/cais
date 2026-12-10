import { useEffect, useRef, useState, type KeyboardEvent } from 'react'

import { trapTab } from './focusTrap'

export type PaletteAction = {
  id: string
  label: string
  hint?: string
  keywords?: string
  disabled?: boolean
  run: () => void
}

export function CommandPalette({
  actions,
  onClose,
}: {
  actions: PaletteAction[]
  onClose: () => void
}) {
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const returnFocus = useRef<Element | null>(null)

  useEffect(() => {
    returnFocus.current = document.activeElement
    const frame = window.requestAnimationFrame(() => input.current?.focus())
    return () => {
      window.cancelAnimationFrame(frame)
      if (returnFocus.current instanceof HTMLElement) {
        returnFocus.current.focus()
      }
    }
  }, [])

  const needle = query.trim().toLocaleLowerCase()
  const filtered = actions.filter((action) => {
    if (!needle) {
      return true
    }
    return `${action.label} ${action.keywords ?? ''}`.toLocaleLowerCase().includes(needle)
  })
  const current = filtered[Math.min(active, Math.max(0, filtered.length - 1))]

  function move(delta: number): void {
    if (filtered.length === 0) {
      return
    }
    setActive((index) => (index + delta + filtered.length) % filtered.length)
  }

  function run(action: PaletteAction | undefined): void {
    if (!action || action.disabled) {
      return
    }
    onClose()
    action.run()
  }

  function keyDown(event: KeyboardEvent<HTMLDivElement>): void {
    trapTab(event, panel.current)
    if (event.defaultPrevented) {
      return
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault()
      onClose()
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      onClose()
      return
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      move(1)
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      move(-1)
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      run(current)
    }
  }

  return (
    <div
      className="cais-palette-overlay fixed inset-0 z-[70] flex items-start justify-center bg-cais-scrim/55 px-3 pt-[12vh] backdrop-blur-[2px]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose()
        }
      }}
    >
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label="Paleta de comandos"
        onKeyDown={keyDown}
        className="w-full max-w-xl overflow-hidden rounded-md border border-cais-line-strong bg-cais-panel shadow-2xl"
      >
        <div className="flex items-center gap-2 border-b border-cais-line px-3">
          <svg aria-hidden="true" viewBox="0 0 20 20" className="h-4 w-4 text-cais-muted" fill="none" stroke="currentColor" strokeWidth="1.7">
            <circle cx="8.5" cy="8.5" r="5" />
            <path d="m12.5 12.5 4 4" strokeLinecap="round" />
          </svg>
          <input
            ref={input}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value)
              setActive(0)
            }}
            role="combobox"
            aria-expanded="true"
            aria-controls="palette-actions"
            aria-autocomplete="list"
            aria-label="Buscar comando"
            placeholder="Buscar comando…"
            className="h-11 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-cais-muted"
          />
          <kbd className="hidden rounded border border-cais-line px-1.5 py-0.5 text-[10px] text-cais-muted sm:block">
            Esc
          </kbd>
        </div>
        <ul id="palette-actions" role="listbox" aria-label="Comandos" className="max-h-[min(24rem,60vh)] overflow-y-auto py-1">
          {filtered.length === 0 && (
            <li className="px-3 py-6 text-center text-sm text-cais-muted">Nenhum comando com esse termo.</li>
          )}
          {filtered.map((action, index) => (
            <li key={action.id} role="option" aria-selected={index === active}>
              <button
                type="button"
                tabIndex={-1}
                disabled={action.disabled}
                onMouseEnter={() => setActive(index)}
                onClick={() => run(action)}
                className={`cais-palette-action flex w-full items-center gap-3 px-3 py-2 text-left text-sm disabled:opacity-40 ${
                  index === active ? 'bg-cais-selected text-cais-ink' : 'text-cais-ink'
                }`}
              >
                <span className="min-w-0 flex-1 truncate">{action.label}</span>
                {action.hint && (
                  <span className="shrink-0 font-mono text-[10px] uppercase tracking-wide text-cais-muted">
                    {action.hint}
                  </span>
                )}
                {index === active && (
                  <span aria-hidden="true" className="font-mono text-[10px] text-cais-muted">
                    Enter
                  </span>
                )}
              </button>
            </li>
          ))}
        </ul>
        <footer className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-cais-line px-3 py-1.5 text-[10px] text-cais-muted">
          <span>↑ ↓ navegar</span>
          <span>Enter executar</span>
          <span className="ml-auto">Ctrl+K abre e fecha</span>
        </footer>
      </div>
    </div>
  )
}
