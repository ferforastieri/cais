import { useEffect, type FormEvent, type ReactNode } from 'react'

import { trapTab, useDialogFocus } from './focusTrap'

export function ActionDialog({
  title,
  description,
  confirmLabel,
  busy,
  error,
  danger,
  onConfirm,
  onClose,
  children,
}: {
  title: string
  description?: string
  confirmLabel: string
  busy?: boolean
  error?: string | null
  danger?: boolean
  onConfirm: () => void
  onClose: () => void
  children?: ReactNode
}) {
  const panel = useDialogFocus<HTMLDivElement>()

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape' && !busy) {
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [busy, onClose])

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault()
    if (!busy) {
      onConfirm()
    }
  }

  return (
    <div
      role="presentation"
      className="cais-safe-overlay fixed inset-0 z-50 grid place-items-center bg-cais-scrim/45 p-4"
    >
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby="action-title"
        tabIndex={-1}
        onKeyDown={(event) => trapTab(event, panel.current)}
        className="w-full max-w-lg rounded-lg border border-cais-line bg-cais-panel p-5"
      >
        <h2 id="action-title" className="text-lg font-semibold">
          {title}
        </h2>
        {description && <p className="mt-2 text-sm leading-relaxed text-cais-ink/75">{description}</p>}
        <form className="mt-4 space-y-3" onSubmit={submit}>
          {children}
          {error && (
            <p role="alert" className="rounded border border-cais-danger/50 bg-cais-danger-soft px-3 py-2 text-sm text-cais-danger-ink">
              {error}
            </p>
          )}
          <div className="flex flex-col gap-2 pt-2 sm:flex-row">
            <button
              type="submit"
              disabled={busy}
              className={`flex-1 rounded px-3 py-2 text-sm font-semibold disabled:opacity-50 ${
                danger ? 'bg-cais-danger text-cais-danger-on' : 'bg-cais-accent text-cais-accent-ink'
              }`}
            >
              {busy ? 'Aguarde…' : confirmLabel}
            </button>
            <button
              type="button"
              onClick={onClose}
              disabled={busy}
              className="flex-1 rounded border border-cais-line px-3 py-2 text-sm font-medium disabled:opacity-50"
            >
              Cancelar
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

export function PolicyField({
  value,
  onChange,
  allowOverwrite = true,
}: {
  value: 'refuse' | 'rename' | 'overwrite'
  onChange: (value: 'refuse' | 'rename' | 'overwrite') => void
  allowOverwrite?: boolean
}) {
  return (
    <label className="flex flex-col gap-1 text-sm font-semibold">
      Se o destino existir
      <select
        value={value}
        onChange={(event) => onChange(event.target.value as 'refuse' | 'rename' | 'overwrite')}
        className="rounded border border-cais-line bg-cais-panel px-3 py-2 font-normal"
      >
        <option value="refuse">recusar</option>
        <option value="rename">renomear automaticamente</option>
        {allowOverwrite && <option value="overwrite">sobrescrever (vai para a lixeira)</option>}
      </select>
    </label>
  )
}
