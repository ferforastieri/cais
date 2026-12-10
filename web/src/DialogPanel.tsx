import type { ComponentPropsWithoutRef } from 'react'

import { trapTab, useDialogFocus } from './focusTrap'

/// Painel modal com foco preso e devolvido ao fechar.
export function DialogPanel({
  children,
  onKeyDown,
  ...props
}: ComponentPropsWithoutRef<'div'>) {
  const ref = useDialogFocus<HTMLDivElement>()

  return (
    <div
      {...props}
      ref={ref}
      tabIndex={-1}
      onKeyDown={(event) => {
        trapTab(event, ref.current)
        onKeyDown?.(event)
      }}
    >
      {children}
    </div>
  )
}
