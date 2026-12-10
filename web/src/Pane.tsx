import type { ReactNode } from 'react'

import type { Entry, RootInfo } from './api'
import { rawUrl } from './api'
import { safeDisplayName } from './display'
import type { PaneController } from './usePane'
import { displayEntryName } from './entryMeta'
import { VirtualList } from './VirtualList'

type PaneId = 'left' | 'right'

type PaneProps = {
  id: PaneId
  label: string
  pane: PaneController
  roots: RootInfo[]
  active: boolean
  visible: boolean
  otherLabel: string
  otherWritable: boolean
  cameraAllowed: boolean
  onActivate: () => void
  onNavigate: (path: string) => void
  onRootChange: (root: string) => void
  onOpen: (entry: Entry) => void
  onNewFolder: () => void
  onUpload: () => void
  onCamera: () => void
  onSearch: () => void
  onRename: (entry: Entry) => void
  onDelete: (entry: Entry) => void
  onTransfer: (entry: Entry, mode: 'copy' | 'move') => void
}

function IconButton({
  label,
  onClick,
  disabled,
  children,
}: {
  label: string
  onClick: () => void
  disabled?: boolean
  children: ReactNode
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      disabled={disabled}
      className="cais-icon-button"
    >
      {children}
    </button>
  )
}

export function Pane({
  id,
  label,
  pane,
  roots,
  active,
  visible,
  otherLabel,
  otherWritable,
  cameraAllowed,
  onActivate,
  onNavigate,
  onRootChange,
  onOpen,
  onNewFolder,
  onUpload,
  onCamera,
  onSearch,
  onRename,
  onDelete,
  onTransfer,
}: PaneProps) {
  const currentRoot = roots.find((item) => item.name === pane.root)
  const readOnly = currentRoot?.read_only ?? false
  const selected = pane.selectedEntry
  const rootName = pane.root || 'raiz'

  return (
    <section
      id={`pane-${id}`}
      aria-label={`Painel ${label}`}
      data-pane={id}
      data-active={active ? 'true' : 'false'}
      onMouseDownCapture={onActivate}
      onFocusCapture={onActivate}
      className={`cais-pane ${visible ? 'flex' : 'hidden'} lg:flex`}
    >
      <header className="cais-pane-head">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span className="cais-kicker">{label}</span>
          <label className="sr-only" htmlFor={`root-${id}`}>
            Raiz do painel {label}
          </label>
          <select
            id={`root-${id}`}
            value={pane.root}
            onChange={(event) => onRootChange(event.target.value)}
            className="cais-root-select"
            title={`Raiz do painel ${label}`}
          >
            {roots.map((item) => (
              <option key={item.name} value={item.name}>
                {item.name}
                {item.read_only ? ' · somente leitura' : ''}
              </option>
            ))}
          </select>
          {readOnly && <span className="cais-badge">somente leitura</span>}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <IconButton label={`Nova pasta em ${label}`} onClick={onNewFolder} disabled={readOnly || !pane.root}>
            <svg aria-hidden="true" viewBox="0 0 20 20" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.7">
              <path d="M3 6.5h5l1.5 2H17v6.5H3z" strokeLinejoin="round" />
              <path d="M10 10v3.5M8.25 11.75h3.5" strokeLinecap="round" />
            </svg>
          </IconButton>
          <IconButton label={`Enviar para ${label}`} onClick={onUpload} disabled={readOnly || !pane.root}>
            <svg aria-hidden="true" viewBox="0 0 20 20" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.7">
              <path d="M10 13V3.5M6.5 7 10 3.5 13.5 7" strokeLinecap="round" strokeLinejoin="round" />
              <path d="M3.5 12.5v3h13v-3" strokeLinecap="round" />
            </svg>
          </IconButton>
          <IconButton
            label={cameraAllowed ? `Tirar foto em ${label}` : `Tirar foto em ${label} (exige HTTPS)`}
            onClick={onCamera}
            disabled={readOnly || !pane.root || !cameraAllowed}
          >
            <svg aria-hidden="true" viewBox="0 0 20 20" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.6">
              <path d="M3 6.5h3l1.2-1.8h5.6L14 6.5h3v9H3z" strokeLinejoin="round" />
              <circle cx="10" cy="11" r="3.1" />
            </svg>
          </IconButton>
          <IconButton label={`Atualizar ${label}`} onClick={pane.refresh}>
            <svg aria-hidden="true" viewBox="0 0 20 20" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.7">
              <path d="M16 10a6 6 0 1 1-1.7-4.2M16 3.8v3.4h-3.4" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </IconButton>
          <IconButton label={`Buscar em ${label}`} onClick={onSearch} disabled={!pane.root}>
            <svg aria-hidden="true" viewBox="0 0 20 20" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.7">
              <circle cx="8.5" cy="8.5" r="5" />
              <path d="m12.5 12.5 4 4" strokeLinecap="round" />
            </svg>
          </IconButton>
        </div>
      </header>

      <nav aria-label={`Caminho do painel ${label}`} className="cais-breadcrumb">
        <button type="button" onClick={() => onNavigate('')} className="cais-crumb shrink-0 font-semibold text-cais-accent">
          {rootName}
        </button>
        {pane.path
          .split('/')
          .filter(Boolean)
          .map((part, index, parts) => {
            const target = parts.slice(0, index + 1).join('/')
            return (
              <span key={target} className="flex min-w-0 items-center gap-1">
                <span aria-hidden="true" className="text-cais-muted/70">
                  /
                </span>
                <button
                  type="button"
                  onClick={() => onNavigate(target)}
                  className="cais-crumb min-w-0 truncate"
                  title={safeDisplayName(target)}
                >
                  {safeDisplayName(part)}
                </button>
              </span>
            )
          })}
        <span className="ml-auto shrink-0 font-mono text-[10px] text-cais-muted">
          {pane.entries.length > 0 ? `${pane.entries.length}${pane.page?.next_cursor ? '+' : ''} itens` : ''}
        </span>
      </nav>

      <div className="cais-selection-slot">
        {selected ? (
          <div className="cais-selection" role="region" aria-label={`Seleção do painel ${label}`}>
            <div className="cais-selection-summary min-w-0 flex-1">
              <p className="truncate font-mono text-[11px] font-semibold" title={safeDisplayName(selected.name)}>
                {displayEntryName(selected)}
              </p>
              <p className="text-[10px] text-cais-muted">
                {selected.kind === 'directory' ? 'pasta' : 'arquivo'} ·{' '}
                {pane.path ? `${safeDisplayName(pane.path)}/` : `${rootName}/`}
              </p>
            </div>
            <div className="cais-selection-actions flex shrink-0 items-center gap-1">
              <button type="button" className="cais-small-button" onClick={() => onOpen(selected)}>
                Abrir
              </button>
              {selected.kind !== 'directory' && (
                <a
                  href={rawUrl(pane.root, pane.path ? `${pane.path}/${selected.name}` : selected.name)}
                  download={selected.name}
                  className="cais-small-button"
                >
                  Baixar
                </a>
              )}
              <button
                type="button"
                className="cais-small-button"
                disabled={!otherWritable}
                onClick={() => onTransfer(selected, 'copy')}
                title={`Copiar para o painel ${otherLabel}`}
              >
                Copiar →
              </button>
              <button
                type="button"
                className="cais-small-button"
                disabled={!otherWritable || readOnly}
                onClick={() => onTransfer(selected, 'move')}
                title={`Mover para o painel ${otherLabel}`}
              >
                Mover →
              </button>
              <button type="button" className="cais-small-button" disabled={readOnly} onClick={() => onRename(selected)}>
                Renomear
              </button>
              <button
                type="button"
                className="cais-small-button cais-small-danger"
                disabled={readOnly}
                onClick={() => onDelete(selected)}
              >
                Apagar
              </button>
              <button type="button" className="cais-small-button" onClick={pane.clearSelection}>
                Fechar
              </button>
            </div>
          </div>
        ) : (
          <div className="cais-selection cais-selection-empty">
            {pane.selectionNotice ? (
              <span role="status" className="truncate text-[11px] text-cais-warn-ink">
                {pane.selectionNotice}
              </span>
            ) : (
              <span className="truncate text-[11px] text-cais-muted">
                Selecione um item para copiar, mover ou renomear.
              </span>
            )}
          </div>
        )}
      </div>

      {pane.failure && pane.page && (
        <p role="alert" className="cais-inline-error">
          {pane.failure.message}
        </p>
      )}

      {pane.loading ? (
        <div aria-busy="true" aria-label={`Carregando painel ${label}`} className="min-h-0 flex-1 overflow-hidden p-1">
          {Array.from({ length: 9 }, (_, index) => (
            <div key={index} className="cais-skeleton" style={{ width: `${92 - (index % 4) * 7}%` }} />
          ))}
          <p className="mt-2 px-2 text-[11px] text-cais-muted">Carregando diretório…</p>
        </div>
      ) : pane.failure && !pane.page ? (
        <PaneFailure pane={pane} label={label} onNavigate={onNavigate} />
      ) : (
        <VirtualList
          entries={pane.entries}
          selectedIndex={pane.selectedIndex}
          label={`Arquivos do painel ${label}`}
          loadingMore={pane.loadingMore}
          hasMore={Boolean(pane.page?.next_cursor)}
          onSelect={pane.select}
          onOpen={onOpen}
          onNearEnd={() => void pane.loadMore()}
          onRename={onRename}
          onDelete={onDelete}
          empty={
            <div className="cais-empty">
              <svg aria-hidden="true" viewBox="0 0 24 24" className="h-7 w-7 text-cais-muted" fill="none" stroke="currentColor" strokeWidth="1.4">
                <path d="M3 7.5h7l1.7 2H21v9H3z" strokeLinejoin="round" />
                <path d="M3 7.5v-2h6l1.7 2" strokeLinejoin="round" opacity=".55" />
              </svg>
              <p className="text-sm font-medium">Pasta vazia.</p>
              <p className="max-w-xs text-xs text-cais-muted">
                Envie um arquivo ou crie uma pasta para começar.
              </p>
            </div>
          }
        />
      )}

      <footer className="cais-pane-foot">
        <span className="truncate font-mono">{safeDisplayName(pane.path || `${rootName}/`)}</span>
        <span className="shrink-0">
          {pane.page?.next_cursor ? 'mais entradas ao rolar' : 'fim da pasta'}
        </span>
      </footer>
    </section>
  )
}

function PaneFailure({
  pane,
  label,
  onNavigate,
}: {
  pane: PaneController
  label: string
  onNavigate: (path: string) => void
}) {
  const failure = pane.failure
  if (!failure) {
    return null
  }

  const forbidden = failure.status === 403
  const missing = failure.status === 404

  return (
    <div role="alert" className="cais-empty">
      <svg aria-hidden="true" viewBox="0 0 24 24" className="h-7 w-7 text-cais-danger" fill="none" stroke="currentColor" strokeWidth="1.5">
        <path d="M12 3.5 21 20H3z" strokeLinejoin="round" />
        <path d="M12 9v5M12 17h.01" strokeLinecap="round" />
      </svg>
      <p className="text-sm font-semibold">
        {forbidden
          ? 'Sem permissão para abrir esta pasta.'
          : missing
            ? 'Esta pasta não existe mais.'
            : 'Não foi possível ler a pasta.'}
      </p>
      <p className="max-w-sm text-xs text-cais-muted">{failure.message}</p>
      <div className="flex flex-wrap justify-center gap-2">
        <button type="button" className="cais-small-button" onClick={pane.refresh}>
          Tentar de novo
        </button>
        <button type="button" className="cais-small-button" onClick={() => onNavigate('')}>
          Voltar à raiz
        </button>
      </div>
      <p className="sr-only">Painel {label}</p>
    </div>
  )
}
