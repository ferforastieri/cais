import { useEffect, useRef } from 'react'

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

type TabEvent = {
  key: string
  shiftKey: boolean
  preventDefault: () => void
}

export function focusableIn(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (node) => !node.hasAttribute('hidden') && node.getAttribute('aria-hidden') !== 'true',
  )
}

export function focusFirstIn(container: HTMLElement): void {
  const preferred = container.querySelector<HTMLElement>('[data-dialog-autofocus]')
  if (preferred && !preferred.hasAttribute('disabled')) {
    preferred.focus()
    return
  }
  const [first] = focusableIn(container)
  ;(first ?? container).focus()
}

export function trapTab(event: TabEvent, container: HTMLElement | null): void {
  if (event.key !== 'Tab' || !container) {
    return
  }

  const items = focusableIn(container)
  if (items.length === 0) {
    event.preventDefault()
    container.focus()
    return
  }

  const first = items[0]
  const last = items[items.length - 1]
  const active = document.activeElement

  if (event.shiftKey) {
    if (active === first || !container.contains(active)) {
      event.preventDefault()
      last.focus()
    }
  } else if (active === last || !container.contains(active)) {
    event.preventDefault()
    first.focus()
  }
}

/// Prende o foco no painel enquanto ele existe e devolve ao elemento que abriu.
export function useDialogFocus<T extends HTMLElement>() {
  const ref = useRef<T>(null)

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const node = ref.current
    if (node) {
      focusFirstIn(node)
    }
    return () => {
      if (previous?.isConnected) {
        previous.focus()
      }
    }
  }, [])

  return ref
}
