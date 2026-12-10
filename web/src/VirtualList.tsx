import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode, type UIEvent } from 'react'

import { type Entry } from './api'
import { displayEntryName, entryAriaLabel, entryMeta } from './entryMeta'

const ENTRY_ROW_HEIGHT = 28
const OVERSCAN = 10

export function EntryIcon({ kind, className = '' }: { kind: Entry['kind']; className?: string }) {
  if (kind === 'directory') {
    return (
      <svg
        aria-hidden="true"
        viewBox="0 0 20 20"
        className={`h-4 w-4 shrink-0 text-cais-accent ${className}`}
        fill="currentColor"
      >
        <path d="M2 5.3c0-.7.6-1.3 1.3-1.3h4l1.6 2h7.8c.7 0 1.3.6 1.3 1.3v7.4c0 .7-.6 1.3-1.3 1.3H3.3c-.7 0-1.3-.6-1.3-1.3z" />
      </svg>
    )
  }

  if (kind === 'symlink') {
    return (
      <svg
        aria-hidden="true"
        viewBox="0 0 20 20"
        className={`h-4 w-4 shrink-0 text-cais-muted ${className}`}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
      >
        <path d="M8 12.5 12.5 8M7 6h7v7" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M4 4h4M4 4v12h12v-4" strokeLinecap="round" opacity=".55" />
      </svg>
    )
  }

  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 20 20"
      className={`h-4 w-4 shrink-0 text-cais-muted ${className}`}
      fill="currentColor"
    >
      <path d="M4.5 2.5h6.2L15 6.8v10.2c0 .3-.2.5-.5.5h-10a.5.5 0 0 1-.5-.5v-14c0-.3.2-.5.5-.5m6.3 1.3V6h2.3z" />
    </svg>
  )
}

type VirtualListProps = {
  entries: Entry[]
  selectedIndex: number
  label: string
  loadingMore: boolean
  hasMore: boolean
  empty: ReactNode
  onSelect: (index: number) => void
  onOpen: (entry: Entry) => void
  onNearEnd: () => void
  onRename: (entry: Entry) => void
  onDelete: (entry: Entry) => void
}

export function VirtualList({
  entries,
  selectedIndex,
  label,
  loadingMore,
  hasMore,
  empty,
  onSelect,
  onOpen,
  onNearEnd,
  onRename,
  onDelete,
}: VirtualListProps) {
  const container = useRef<HTMLDivElement>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(320)

  useEffect(() => {
    const node = container.current
    if (!node) {
      return
    }
    if (typeof ResizeObserver === 'undefined') {
      setViewportHeight(node.clientHeight || 320)
      return
    }
    const observer = new ResizeObserver(([entry]) => {
      if (entry) {
        setViewportHeight(entry.contentRect.height)
      }
    })
    observer.observe(node)
    setViewportHeight(node.clientHeight || 320)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (selectedIndex < 0 || !container.current) {
      return
    }
    const top = selectedIndex * ENTRY_ROW_HEIGHT
    const bottom = top + ENTRY_ROW_HEIGHT
    const node = container.current
    if (top < node.scrollTop) {
      node.scrollTop = top
    } else if (bottom > node.scrollTop + node.clientHeight) {
      node.scrollTop = bottom - node.clientHeight
    }
  }, [selectedIndex])

  if (entries.length === 0) {
    return <>{empty}</>
  }

  const totalHeight = entries.length * ENTRY_ROW_HEIGHT
  const first = Math.max(0, Math.floor(scrollTop / ENTRY_ROW_HEIGHT) - OVERSCAN)
  const visibleCount = Math.ceil(viewportHeight / ENTRY_ROW_HEIGHT) + OVERSCAN * 2
  const last = Math.min(entries.length, first + visibleCount)
  const visible = entries.slice(first, last)

  function scroll(event: UIEvent<HTMLDivElement>): void {
    const node = event.currentTarget
    setScrollTop(node.scrollTop)
    if (hasMore && node.scrollTop + node.clientHeight >= totalHeight - ENTRY_ROW_HEIGHT * 12) {
      onNearEnd()
    }
  }

  function keyDown(event: KeyboardEvent<HTMLDivElement>): void {
    const current = selectedIndex < 0 ? 0 : selectedIndex
    const page = Math.max(1, Math.floor(viewportHeight / ENTRY_ROW_HEIGHT) - 1)
    let next: number | null = null

    switch (event.key) {
      case 'ArrowDown':
        next = Math.min(entries.length - 1, current + 1)
        break
      case 'ArrowUp':
        next = Math.max(0, current - 1)
        break
      case 'PageDown':
        next = Math.min(entries.length - 1, current + page)
        break
      case 'PageUp':
        next = Math.max(0, current - page)
        break
      case 'Home':
        next = 0
        break
      case 'End':
        next = entries.length - 1
        break
      case 'Enter': {
        const entry = entries[selectedIndex]
        if (entry) {
          event.preventDefault()
          onOpen(entry)
        }
        return
      }
      case 'F2': {
        const entry = entries[selectedIndex]
        if (entry) {
          event.preventDefault()
          onRename(entry)
        }
        return
      }
      case 'Delete': {
        const entry = entries[selectedIndex]
        if (entry) {
          event.preventDefault()
          onDelete(entry)
        }
        return
      }
      default:
        return
    }

    event.preventDefault()
    if (next !== null) {
      onSelect(next)
    }
  }

  const selectedEntry = entries[selectedIndex]

  return (
    <div
      ref={container}
      role="listbox"
      aria-label={label}
      aria-activedescendant={
        selectedEntry ? `entry-${selectedIndex}` : undefined
      }
      tabIndex={0}
      onScroll={scroll}
      onKeyDown={keyDown}
      className="cais-list min-h-0 flex-1 overflow-y-auto outline-none"
    >
      <div style={{ height: totalHeight, position: 'relative' }}>
        {visible.map((entry, offset) => {
          const index = first + offset
          const active = index === selectedIndex
          return (
            <div
              key={`${entry.name}-${index}`}
              id={`entry-${index}`}
              role="option"
              aria-selected={active}
              aria-label={entryAriaLabel(entry)}
              title={displayEntryName(entry)}
              onClick={() => {
                onSelect(index)
                container.current?.focus()
              }}
              onDoubleClick={() => onOpen(entry)}
              style={{
                position: 'absolute',
                top: index * ENTRY_ROW_HEIGHT,
                left: 0,
                right: 0,
                height: ENTRY_ROW_HEIGHT,
              }}
              className={`cais-row ${active ? 'cais-row-selected' : ''}`}
            >
              <span className="flex w-4 shrink-0 justify-center">
                <EntryIcon kind={entry.kind} />
              </span>
              <span className="min-w-0 flex-1 truncate">
                {displayEntryName(entry)}
                {entry.unsafe_name && (
                  <span
                    title="nome contém caracteres invisíveis ou bytes inválidos"
                    aria-label="nome suspeito"
                    className="ml-1.5 rounded border border-cais-danger px-1 text-[10px] font-semibold text-cais-danger"
                  >
                    nome suspeito
                  </span>
                )}
              </span>
              {entry.hidden && <span className="shrink-0 text-[10px] text-cais-muted">oculto</span>}
              <span className="w-20 shrink-0 truncate text-right text-[11px] text-cais-muted">
                {entryMeta(entry)}
              </span>
              <time
                className="hidden w-28 shrink-0 text-right text-[11px] text-cais-muted sm:block"
                dateTime={entry.modified_ms ? new Date(entry.modified_ms).toISOString() : undefined}
              >
                {entry.modified_ms ? new Date(entry.modified_ms).toLocaleDateString('pt-BR') : ''}
              </time>
            </div>
          )
        })}
      </div>
      {loadingMore && (
        <p className="sticky bottom-0 border-t border-cais-line bg-cais-panel/95 px-2 py-1 text-[11px] text-cais-muted">
          Carregando mais entradas…
        </p>
      )}
    </div>
  )
}
