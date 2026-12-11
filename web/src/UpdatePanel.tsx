import type { UpdateStatus } from './api'
import { DialogPanel } from './DialogPanel'
import { formatMoment, updateStatusLabel } from './updateStatus'

export function UpdateButton({
  failure,
  onClick,
}: {
  failure: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="cais-topbar-button"
      aria-label={failure ? 'Atualizações, falha na última checagem' : 'Atualizações'}
      title="Atualizações do servidor"
    >
      <svg
        aria-hidden="true"
        viewBox="0 0 20 20"
        className="h-3.5 w-3.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
      >
        <path d="M10 3v9M6.5 8.5 10 12l3.5-3.5M4 15.5h12" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      {failure && <span className="cais-update-dot" aria-hidden="true" />}
      <span className="hidden sm:inline" aria-hidden="true">
        Atualizações
      </span>
    </button>
  )
}

export function UpdateAlert({
  failure,
  onOpen,
}: {
  failure: string | null
  onOpen: () => void
}) {
  if (!failure) {
    return null
  }

  return (
    <div role="alert" className="cais-update-alert">
      <p>
        <strong>Atualização automática:</strong> {failure}
      </p>
      <button type="button" className="cais-small-button" onClick={onOpen}>
        Detalhes
      </button>
    </div>
  )
}

export function UpdateDrawer({
  status,
  loaded,
  onClose,
  onRefresh,
}: {
  status: UpdateStatus | null
  loaded: boolean
  onClose: () => void
  onRefresh: () => void
}) {
  return (
    <div
      className="cais-overlay"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose()
        }
      }}
    >
      <DialogPanel
        className="cais-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="Atualizações do servidor"
      >
        <header className="cais-drawer-head">
          <span className="cais-kicker">Atualizações</span>
          <span className="min-w-0 flex-1 truncate text-[11px] text-cais-muted">
            assinada com Ed25519 e rollback
          </span>
          <button type="button" className="cais-small-button" onClick={onClose}>
            Fechar
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto p-4 text-sm">
          {!loaded ? (
            <p className="text-cais-muted">Lendo o estado da atualização…</p>
          ) : !status ? (
            <p role="alert" className="cais-inline-error">
              Não foi possível ler o estado. O timer de atualização pode não estar instalado;
              rode `cais doctor` no servidor.
            </p>
          ) : (
            <>
              <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-2">
                <dt className="font-semibold text-cais-muted">Versão atual</dt>
                <dd className="font-mono">{status.current_version}</dd>

                <dt className="font-semibold text-cais-muted">Situação</dt>
                <dd>{status.enabled ? updateStatusLabel(status.last_status) : 'desativada no config'}</dd>

                <dt className="font-semibold text-cais-muted">Versão disponível</dt>
                <dd className="font-mono">{status.available_version ?? 'n/d'}</dd>

                <dt className="font-semibold text-cais-muted">Última checagem</dt>
                <dd>{formatMoment(status.last_check_ms)}</dd>

                <dt className="font-semibold text-cais-muted">Última aplicação</dt>
                <dd>{formatMoment(status.last_apply_ms)}</dd>
              </dl>

              {status.last_error && (
                <p className="cais-inline-error mt-4">{status.last_error}</p>
              )}

              <p className="mt-4 text-xs leading-relaxed text-cais-muted">
                {status.interval_hours === 0
                  ? 'A checagem roda a cada 15 minutos e instala assim que encontra uma versão nova.'
                  : `A checagem roda a cada ${status.interval_hours} hora(s).`}{' '}
                {status.maintenance_window
                  ? `A aplicação acontece na janela ${status.maintenance_window}, no horário do servidor.`
                  : 'Não há horário fixo para aplicar.'}{' '}
                O download, a verificação da assinatura e a troca do binário são feitos por um
                processo root do systemd; esta tela só mostra o estado.
              </p>

              <button
                type="button"
                className="cais-small-button mt-4"
                onClick={onRefresh}
              >
                Atualizar estado
              </button>
            </>
          )}
        </div>
      </DialogPanel>
    </div>
  )
}
