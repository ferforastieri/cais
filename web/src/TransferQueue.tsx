import { useState } from 'react'

import type { OverwritePolicy } from './api'
import { safeDisplayName } from './display'

export type TransferTask = {
  id: string
  mode: 'copy' | 'move'
  name: string
  fromRoot: string
  fromPath: string
  toRoot: string
  toPath: string
  policy: OverwritePolicy
  status: 'queued' | 'running' | 'done' | 'error'
  error?: string
}

export function TransferQueue({
  tasks,
  onClearFinished,
  onRetry,
}: {
  tasks: TransferTask[]
  onClearFinished: () => void
  onRetry: (task: TransferTask) => void
}) {
  const [open, setOpen] = useState(true)
  const active = tasks.filter((task) => task.status === 'queued' || task.status === 'running').length
  const failed = tasks.filter((task) => task.status === 'error').length
  const finished = tasks.filter((task) => task.status === 'done' || task.status === 'error').length

  if (tasks.length === 0) {
    return null
  }

  return (
    <section aria-label="Fila de transferências" className="cais-dock-section">
      <header className="cais-dock-head">
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          className="flex min-w-0 items-center gap-2 text-left"
        >
          <span aria-hidden="true" className="font-mono text-[10px] text-cais-muted">
            {open ? '▾' : '▸'}
          </span>
          <span className="text-xs font-semibold">Transferências</span>
          <span className="cais-badge">
            {active > 0 ? `${active} em andamento` : 'parada'}
            {failed > 0 ? ` · ${failed} com erro` : ''}
          </span>
        </button>
        {finished > 0 && (
          <button type="button" onClick={onClearFinished} className="cais-small-button">
            Limpar concluídas
          </button>
        )}
      </header>
      {open && (
        <ul aria-live="polite" className="cais-dock-list">
          {tasks.map((task) => (
            <li key={task.id} data-transfer-task={task.id} className="cais-dock-row">
              <span className="w-14 shrink-0 font-mono text-[10px] uppercase text-cais-muted">
                {task.mode === 'copy' ? 'copiar' : 'mover'}
              </span>
              <span className="min-w-0 flex-1 truncate font-mono text-[11px]" title={`${safeDisplayName(task.fromPath)} → ${safeDisplayName(task.toPath)}`}>
                {safeDisplayName(task.fromRoot)}:{safeDisplayName(task.fromPath)}
                <span aria-hidden="true" className="mx-1 text-cais-muted">
                  →
                </span>
                {safeDisplayName(task.toRoot)}:{safeDisplayName(task.toPath)}
              </span>
              <span
                className={`w-24 shrink-0 truncate text-right text-[11px] ${
                  task.status === 'error' ? 'text-cais-danger' : 'text-cais-muted'
                }`}
                title={task.error}
              >
                {task.status === 'queued' && 'na fila'}
                {task.status === 'running' && 'transferindo…'}
                {task.status === 'done' && 'concluído'}
                {task.status === 'error' && (task.error ?? 'falhou')}
              </span>
              {task.status === 'error' && (
                <button type="button" className="cais-small-button" onClick={() => onRetry(task)}>
                  Tentar de novo
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
