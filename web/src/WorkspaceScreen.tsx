import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react'

import {
  entriesUrl,
  getJson,
  mediaKind,
  formatSize,
  rawUrl,
  type DirectoryPage,
  type Entry,
  type RootInfo,
} from './api'
import { displayEntryName, entryAriaLabel } from './entryMeta'
import { isTextLike } from './fileKinds'
import { safeDisplayName } from './display'
import type { PaneController } from './usePane'

type SortField = 'name' | 'modified' | 'size'
type Filter = 'all' | 'image' | 'doc' | 'video'
type ViewMode = 'list' | 'grid'

type Dragged = { entry: Entry; path: string }

export type WorkspaceScreenProps = {
  roots: RootInfo[]
  pane: PaneController
  rootReadOnly: boolean
  theme: 'light' | 'dark'
  username: string
  updateFailure: boolean
  onOpenUpdate: () => void
  onNavigate: (path: string) => void
  onRootChange: (root: string) => void
  onOpen: (entry: Entry) => void
  onPreview: (entry: Entry) => void
  onNewFolder: () => void
  onNewText: () => void
  onUpload: () => void
  onCamera: () => void
  onSearch: () => void
  onTrash: () => void
  onAgent: () => void
  onSettings: () => void
  onToggleTheme: () => void
  onLogout: () => void
  onRename: (entry: Entry) => void
  onDelete: (entry: Entry) => void
  onCopyTo: (entry: Entry) => void
  onMoveTo: (entry: Entry) => void
  onDropMove: (dragged: Dragged, targetRoot: string, targetPath: string) => void
  cameraAllowed: boolean
  onRefresh: () => void
  onPalette: () => void
  onInstall: () => void
  treeVersion: number
  rootsReady: boolean
  children?: ReactNode
}

export function WorkspaceScreen(props: WorkspaceScreenProps) {
  const {
    roots,
    pane,
    rootReadOnly,
    theme,
    username,
    updateFailure,
    onOpenUpdate,
    onNavigate,
    onRootChange,
    onOpen,
    onPreview,
    onNewFolder,
    onNewText,
    onUpload,
    onCamera,
    onSearch,
    onTrash,
    onAgent,
    onSettings,
    onToggleTheme,
    onLogout,
    onRename,
    onDelete,
    onCopyTo,
    onMoveTo,
    onDropMove,
    cameraAllowed,
    onRefresh,
    onPalette,
    onInstall,
    treeVersion,
    rootsReady,
    children,
  } = props

  const [filter, setFilter] = useState<Filter>('all')
  const [sort, setSort] = useState<SortField>('name')
  const [asc, setAsc] = useState(true)
  const [view, setView] = useState<ViewMode>('list')
  const [treeOpen, setTreeOpen] = useState(
    () => typeof window === 'undefined' || window.innerWidth > 900,
  )
  const [treeFilter, setTreeFilter] = useState('')
  const [context, setContext] = useState<{ entry: Entry; x: number; y: number } | null>(null)
  const [newMenu, setNewMenu] = useState<{ x: number; y: number } | null>(null)
  const [sortMenu, setSortMenu] = useState<{ x: number; y: number } | null>(null)
  const [avatarMenu, setAvatarMenu] = useState(false)
  const [toast, setToast] = useState<string | null>(null)
  const [dragging, setDragging] = useState<Dragged | null>(null)
  const [dropTarget, setDropTarget] = useState<string | null>(null)

  const listRef = useRef<HTMLDivElement>(null)
  const toastTimer = useRef<number | null>(null)
  const newButton = useRef<HTMLButtonElement>(null)

  const showToast = useCallback((text: string) => {
    setToast(text)
    if (toastTimer.current) {
      window.clearTimeout(toastTimer.current)
    }
    toastTimer.current = window.setTimeout(() => setToast(null), 2400)
  }, [])

  useEffect(() => {
    return () => {
      if (toastTimer.current) {
        window.clearTimeout(toastTimer.current)
      }
    }
  }, [])

  useEffect(() => {
    if (!context && !newMenu && !sortMenu && !avatarMenu) {
      return
    }
    function close(event: MouseEvent): void {
      const target = event.target
      if (target instanceof HTMLElement && target.closest('.ws-menu, .ws-new-menu, .ws-ctx-menu, .ws-avatar-menu, [data-menu-anchor]')) {
        return
      }
      setContext(null)
      setNewMenu(null)
      setSortMenu(null)
      setAvatarMenu(false)
    }
    function onKey(event: KeyboardEvent): void {
      if (event.key === 'Escape') {
        setContext(null)
        setNewMenu(null)
        setSortMenu(null)
        setAvatarMenu(false)
      }
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', onKey)
    }
  }, [avatarMenu, context, newMenu, sortMenu])

  const counts = useMemo(() => {
    const result = { all: pane.entries.length, image: 0, doc: 0, video: 0 }
    for (const entry of pane.entries) {
      const kind = mediaKind('', entry.name)
      if (kind === 'image') {
        result.image += 1
      } else if (kind === 'video' || kind === 'audio') {
        result.video += 1
      } else {
        result.doc += 1
      }
    }
    return result
  }, [pane.entries])

  const visible = useMemo(() => {
    const filtered = pane.entries.filter((entry) => {
      if (filter === 'all') {
        return true
      }
      const kind = mediaKind('', entry.name)
      if (filter === 'image') {
        return kind === 'image'
      }
      if (filter === 'video') {
        return kind === 'video' || kind === 'audio'
      }
      return kind !== 'image' && kind !== 'video' && kind !== 'audio'
    })

    const direction = asc ? 1 : -1
    return [...filtered].sort((left, right) => {
      if (left.kind === 'directory' && right.kind !== 'directory') {
        return -1
      }
      if (right.kind === 'directory' && left.kind !== 'directory') {
        return 1
      }
      if (sort === 'modified') {
        return ((left.modified_ms || 0) - (right.modified_ms || 0)) * direction
      }
      if (sort === 'size') {
        return (left.size - right.size) * direction
      }
      return displayEntryName(left).localeCompare(displayEntryName(right), 'pt-BR') * direction
    })
  }, [asc, filter, pane.entries, sort])

  const selectedName = pane.selectedEntry?.name ?? null
  const visibleSelected = selectedName
    ? visible.findIndex((entry) => entry.name === selectedName)
    : -1

  function selectEntry(entry: Entry): void {
    const index = pane.entries.findIndex((item) => item.name === entry.name)
    if (index >= 0) {
      pane.select(index)
    }
  }

  function openContext(entry: Entry, x: number, y: number): void {
    selectEntry(entry)
    const width = 252
    const height = entry.kind === 'directory' ? 268 : 330
    setContext({
      entry,
      x: Math.max(8, Math.min(x, window.innerWidth - width - 8)),
      y: Math.max(8, Math.min(y, window.innerHeight - height - 8)),
    })
    setNewMenu(null)
    setSortMenu(null)
    setAvatarMenu(false)
  }

  function contextAtSelected(): void {
    const entry = pane.selectedEntry
    if (!entry) {
      return
    }
    const row = listRef.current?.querySelector<HTMLElement>(`[data-entry="${CSS.escape(entry.name)}"]`)
    const rect = row?.getBoundingClientRect()
    openContext(entry, rect ? rect.left + 40 : 120, rect ? rect.top + rect.height : 160)
  }

  function onListKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    const selected = visibleSelected
    const current = selected < 0 ? 0 : selected
    let next: number | null = null

    switch (event.key) {
      case 'ArrowDown':
        next = Math.min(visible.length - 1, current + 1)
        break
      case 'ArrowUp':
        next = Math.max(0, current - 1)
        break
      case 'Home':
        next = 0
        break
      case 'End':
        next = visible.length - 1
        break
      case 'Enter': {
        const entry = visible[selected]
        if (entry) {
          event.preventDefault()
          onOpen(entry)
        }
        return
      }
      case ' ': {
        const entry = visible[selected]
        if (entry) {
          event.preventDefault()
          onPreview(entry)
        }
        return
      }
      case 'F2': {
        const entry = visible[selected]
        if (entry && !rootReadOnly) {
          event.preventDefault()
          onRename(entry)
        }
        return
      }
      case 'Delete': {
        const entry = visible[selected]
        if (entry && !rootReadOnly) {
          event.preventDefault()
          onDelete(entry)
        }
        return
      }
      case 'ContextMenu': {
        event.preventDefault()
        contextAtSelected()
        return
      }
      case 'F10':
        if (event.shiftKey) {
          event.preventDefault()
          contextAtSelected()
        }
        return
      default:
        return
    }

    event.preventDefault()
    if (next !== null && visible[next]) {
      selectEntry(visible[next])
      listRef.current?.focus()
    }
  }

  const folderName = pane.path ? pane.path.split('/').filter(Boolean).pop() ?? pane.root : pane.root
  const pathLabel = pane.path ? `${pane.root}/${pane.path}` : pane.root
  const totalSize = pane.entries.reduce(
    (sum, entry) => (entry.kind === 'directory' ? sum : sum + entry.size),
    0,
  )
  const readOnly = rootReadOnly

  function openNewMenu(): void {
    const rect = newButton.current?.getBoundingClientRect()
    setNewMenu({
      x: Math.max(8, Math.min((rect?.right ?? 320) - 196, window.innerWidth - 204)),
      y: Math.min((rect?.bottom ?? 56) + 6, window.innerHeight - 180),
    })
  }

  function openSortMenu(event: React.MouseEvent<HTMLButtonElement>): void {
    const rect = event.currentTarget.getBoundingClientRect()
    setSortMenu({
      x: Math.max(8, Math.min(rect.left, window.innerWidth - 190)),
      y: rect.bottom + 6,
    })
  }

  function chooseSort(field: SortField): void {
    if (field === sort) {
      setAsc((value) => !value)
    } else {
      setSort(field)
      setAsc(field === 'name')
    }
    setSortMenu(null)
  }

  const sortLabel = sort === 'name' ? 'Nome' : sort === 'modified' ? 'Modificado' : 'Tamanho'

  if (rootsReady && roots.length === 0) {
    return (
      <div className="ws">
        <div className="ws-app ws-no-tree">
          <aside className="ws-rail" aria-label="Navegação">
            <div className="ws-logo" aria-label="Cais">
              <img src="/favicon.svg" alt="Cais" />
            </div>
            <div className="ws-rail-bottom">
              <button
                type="button"
                className="ws-rail-btn"
                data-tip="Ajustes"
                aria-label="Ajustes"
                onClick={onSettings}
              >
                <Icon name="settings" />
              </button>
            </div>
          </aside>
          <main className="ws-main">
            <div className="ws-empty ws-empty-roots">
              <Icon name="folder" />
              <strong>Nenhuma pasta permitida.</strong>
              <p>Abra os ajustes e adicione as pastas que o Cais pode acessar.</p>
              <button type="button" className="ws-primary-btn" onClick={onSettings}>
                Configurar pastas
              </button>
            </div>
          </main>
        </div>
        {children}
      </div>
    )
  }

  return (
    <div className="ws">
      <div
        className={`ws-app${treeOpen ? '' : ' ws-no-tree'}${view === 'grid' ? ' ws-grid-view' : ''}${treeOpen ? ' ws-tree-open' : ''}`}
      >
        <aside className="ws-rail" aria-label="Navegação">
          <div className="ws-logo" aria-label="Cais">
            <img src="/favicon.svg" alt="Cais" />
          </div>
          <nav className="ws-rail-nav">
            <button
              type="button"
              className="ws-rail-btn ws-is-active"
              data-tip="Arquivos"
              aria-label="Arquivos"
              onClick={() => pane.navigate('')}
            >
              <Icon name="folder" />
            </button>
            <button
              type="button"
              className="ws-rail-btn"
              data-tip="Recentes"
              aria-label="Recentes"
              onClick={() => {
                setSort('modified')
                setAsc(false)
              }}
            >
              <Icon name="clock" />
            </button>
            <button
              type="button"
              className="ws-rail-btn"
              data-tip="Lixeira"
              aria-label="Lixeira"
              onClick={onTrash}
            >
              <Icon name="trash" />
            </button>
          </nav>
          <div className="ws-rail-bottom">
            <div className="ws-rail-sep" />
            <button
              type="button"
              className="ws-rail-btn"
              data-tip="Conectar agente"
              aria-label="Conectar agente"
              onClick={onAgent}
            >
              <Icon name="terminal" />
              <span className="ws-mini-dot" />
            </button>
            <button
              type="button"
              className="ws-rail-btn"
              data-tip="Ajustes"
              aria-label="Ajustes"
              onClick={onSettings}
            >
              <Icon name="settings" />
            </button>
            <div className="ws-tide-gauge" aria-hidden="true">
              <i />
              <i />
              <i />
            </div>
            <button
              type="button"
              className="ws-avatar"
              aria-label={`Conta de ${username}`}
              onClick={() => setAvatarMenu((value) => !value)}
              data-menu-anchor
            >
              {initials(username)}
            </button>
          </div>
        </aside>

        {treeOpen && (
          <FileTree
            roots={roots}
            currentRoot={pane.root}
            currentPath={pane.path}
            filter={treeFilter}
            onFilter={setTreeFilter}
            onNavigate={(root, path) => {
              if (window.innerWidth <= 900) {
                setTreeOpen(false)
              }
              if (root !== pane.root) {
                onRootChange(root)
                return
              }
              onNavigate(path)
            }}
            onClose={() => setTreeOpen(false)}
            onTrash={onTrash}
            version={treeVersion}
            dropTarget={dropTarget}
            onDropTarget={setDropTarget}
            onDrop={(targetRoot, targetPath) => {
              if (dragging) {
                onDropMove(dragging, targetRoot, targetPath)
                setDragging(null)
                setDropTarget(null)
                showToast(`Movendo ${displayEntryName(dragging.entry)}…`)
              }
            }}
          />
        )}

        <main className="ws-main">
          <header className="ws-topbar">
            <nav className="ws-crumbs" aria-label="Caminho">
              <button type="button" onClick={() => onNavigate('')} title="Raiz">
                Arquivos
              </button>
              <Icon name="chevron" />
              {pane.path
                ? [
                    <button
                      key="root"
                      type="button"
                      onClick={() => onNavigate('')}
                      title={pane.root}
                      aria-label={`Raiz ${pane.root}`}
                    >
                      {pane.root || 'raiz'}
                    </button>,
                    ...pane.path
                      .split('/')
                      .filter(Boolean)
                      .slice(0, -1)
                      .map((part, index, parts) => {
                        const target = parts.slice(0, index + 1).join('/')
                        return (
                          <span key={target} className="ws-crumb-part">
                            <Icon name="chevron" />
                            <button type="button" onClick={() => onNavigate(target)}>
                              {safeDisplayName(part)}
                            </button>
                          </span>
                        )
                      }),
                  ]
                : []}
              {pane.path ? <Icon name="chevron" /> : null}
              <strong>{safeDisplayName(folderName)}</strong>
            </nav>

            <label className="ws-top-search">
              <Icon name="search" />
              <input
                placeholder={`Buscar em ${safeDisplayName(folderName)}`}
                aria-label={`Buscar em ${safeDisplayName(folderName)}`}
                readOnly
                onClick={onSearch}
              />
              <kbd>/</kbd>
            </label>

            <div className="ws-top-actions">
              <button
                type="button"
                className="ws-ghost-btn"
                onClick={onAgent}
                title="Conectar agente"
              >
                <Icon name="terminal" />
                <i className="ws-status-dot" />
                <span>Agente</span>
              </button>

              <button
                ref={newButton}
                type="button"
                className="ws-ghost-btn ws-new-btn"
                aria-haspopup="menu"
                aria-expanded={newMenu !== null}
                onClick={openNewMenu}
                data-menu-anchor
                disabled={!pane.root || readOnly}
              >
                <Icon name="plus" />
                <span>Novo</span>
                <Icon name="chevron" className="ws-chev" />
              </button>

              <button
                type="button"
                className="ws-icon-btn"
                aria-label={treeOpen ? 'Ocultar meus arquivos' : 'Mostrar meus arquivos'}
                aria-pressed={treeOpen}
                title={treeOpen ? 'Ocultar meus arquivos' : 'Mostrar meus arquivos'}
                onClick={() => setTreeOpen((value) => !value)}
              >
                <Icon name="panel" />
              </button>

              {updateFailure && (
                <button
                  type="button"
                  className="ws-icon-btn ws-update-warn"
                  aria-label="Atualizações, falha na última checagem"
                  title="Falha na atualização automática"
                  onClick={onOpenUpdate}
                >
                  <Icon name="alert" />
                </button>
              )}

              <button
                type="button"
                className="ws-primary-btn"
                aria-label="Enviar para Origem"
                onClick={onUpload}
                disabled={!pane.root || readOnly}
              >
                <Icon name="upload" />
                <span>Enviar</span>
              </button>
            </div>
          </header>

          <section className="ws-content" aria-label="Arquivos">
            <div className="ws-hero">
              <div>
                <h1>{safeDisplayName(folderName)}</h1>
                <p>
                  <b>
                    {pane.entries.length} {pane.entries.length === 1 ? 'item' : 'itens'}
                  </b>{' '}
                  · {formatSize(totalSize)}
                  {readOnly ? ' · somente leitura' : ''}
                </p>
              </div>
              <div className="ws-hero-tools">
                <button type="button" className="ws-sort-btn" onClick={openSortMenu} data-menu-anchor>
                  {sortLabel}
                  <Icon name="chevron" />
                </button>
                <div className="ws-view-toggle" role="group" aria-label="Visualização">
                  <button
                    type="button"
                    className={view === 'list' ? 'ws-on' : ''}
                    aria-label="Lista"
                    aria-pressed={view === 'list'}
                    onClick={() => setView('list')}
                  >
                    <Icon name="list" />
                  </button>
                  <button
                    type="button"
                    className={view === 'grid' ? 'ws-on' : ''}
                    aria-label="Grade"
                    aria-pressed={view === 'grid'}
                    onClick={() => setView('grid')}
                  >
                    <Icon name="grid" />
                  </button>
                </div>
              </div>
            </div>

            <div className="ws-tabs" role="tablist" aria-label="Filtros">
              {(
                [
                  ['all', 'Todos', counts.all],
                  ['image', 'Imagens', counts.image],
                  ['doc', 'Documentos', counts.doc],
                  ['video', 'Vídeos', counts.video],
                ] as [Filter, string, number][]
              ).map(([value, label, count]) => (
                <button
                  key={value}
                  type="button"
                  role="tab"
                  aria-selected={filter === value}
                  className={`ws-tab${filter === value ? ' ws-on' : ''}`}
                  onClick={() => setFilter(value)}
                >
                  {label} <span>{count}</span>
                </button>
              ))}
              <span className="ws-tabs-right">Arraste um arquivo para mover</span>
            </div>

            {pane.failure && pane.page && (
              <p role="alert" className="ws-inline-error">
                {pane.failure.message}
              </p>
            )}

            {pane.loading ? (
              <div aria-busy="true" aria-label="Carregando arquivos" className="ws-table">
                {Array.from({ length: 7 }, (_, index) => (
                  <div key={index} className="ws-skeleton" />
                ))}
              </div>
            ) : pane.failure && !pane.page ? (
              <div role="alert" className="ws-error">
                <Icon name="alert" />
                <strong>Não foi possível ler a pasta.</strong>
                <p>{pane.failure.message}</p>
                <div className="ws-error-actions">
                  <button type="button" className="ws-ghost-btn" onClick={onRefresh}>
                    Tentar de novo
                  </button>
                  <button
                    type="button"
                    className="ws-ghost-btn"
                    onClick={() => onNavigate('')}
                  >
                    Voltar à raiz
                  </button>
                </div>
              </div>
            ) : visible.length === 0 ? (
              <div className="ws-empty">
                <Icon name="folder" />
                <strong>
                  {pane.entries.length === 0 ? 'Pasta vazia.' : 'Nada neste filtro.'}
                </strong>
                <p>
                  {pane.entries.length === 0
                    ? 'Envie um arquivo ou crie uma pasta para começar.'
                    : 'Troque o filtro para ver os outros arquivos.'}
                </p>
              </div>
            ) : view === 'grid' ? (
              <div
                className="ws-grid"
                role="listbox"
                aria-label="Arquivos"
                aria-activedescendant={
                  visibleSelected >= 0 ? `ws-card-${visibleSelected}` : undefined
                }
                tabIndex={0}
                onKeyDown={onListKeyDown}
                ref={listRef}
              >
                {visible.map((entry, index) => {
                  const active = index === visibleSelected
                  const kind = mediaKind('', entry.name)
                  return (
                    <div
                      key={entry.name}
                      id={`ws-card-${index}`}
                      role="option"
                      aria-selected={active}
                      aria-label={entryAriaLabel(entry)}
                      tabIndex={-1}
                      draggable={entry.kind !== 'directory'}
                      className={`ws-card${active ? ' ws-selected' : ''}`}
                      onClick={() => selectEntry(entry)}
                      onDoubleClick={() => onOpen(entry)}
                      onContextMenu={(event) => {
                        event.preventDefault()
                        openContext(entry, event.clientX, event.clientY)
                      }}
                      onDragStart={() => setDragging({ entry, path: pane.path })}
                      onDragEnd={() => setDragging(null)}
                    >
                      <div className={`ws-thumb ${thumbClass(entry)}`}>
                        {kind === 'image' ? (
                          <img src={rawUrl(pane.root, joinPath(pane.path, entry.name))} alt="" loading="lazy" />
                        ) : entry.kind === 'directory' ? (
                          <Icon name="folder" />
                        ) : (
                          <TypeIcon name={entry.name} />
                        )}
                      </div>
                      <div className="ws-file-name">
                        <strong>{displayEntryName(entry)}</strong>
                        <small>
                          {entry.kind === 'directory' ? 'Pasta' : kindLabel(entry.name)} ·{' '}
                          {entry.kind === 'directory' ? '—' : formatSize(entry.size)}
                        </small>
                      </div>
                      <span className="ws-card-meta">
                        {entry.modified_ms ? new Date(entry.modified_ms).toLocaleDateString('pt-BR') : '—'}
                      </span>
                    </div>
                  )
                })}
              </div>
            ) : (
              <div className="ws-table">
                <div className="ws-table-head" aria-hidden="true">
                  <span>Nome</span>
                  <span>Modificado</span>
                  <span>Tamanho</span>
                  <span />
                </div>
                <div
                  className="ws-rows"
                  role="listbox"
                  aria-label="Arquivos do painel Origem"
                  aria-activedescendant={
                    visibleSelected >= 0 ? `ws-entry-${visibleSelected}` : undefined
                  }
                  tabIndex={0}
                  onKeyDown={onListKeyDown}
                  ref={listRef}
                >
                  {visible.map((entry, index) => {
                    const active = index === visibleSelected
                    const kind = mediaKind('', entry.name)
                    return (
                      <div
                        key={entry.name}
                        id={`ws-entry-${index}`}
                        role="option"
                        aria-selected={active}
                        aria-label={entryAriaLabel(entry)}
                        title={displayEntryName(entry)}
                        tabIndex={-1}
                        draggable={entry.kind !== 'directory'}
                        data-entry={entry.name}
                        className={`ws-row${active ? ' ws-selected' : ''}`}
                        onClick={() => selectEntry(entry)}
                        onDoubleClick={() => onOpen(entry)}
                        onContextMenu={(event) => {
                          event.preventDefault()
                          openContext(entry, event.clientX, event.clientY)
                        }}
                        onDragStart={() => setDragging({ entry, path: pane.path })}
                        onDragEnd={() => setDragging(null)}
                      >
                        <div className="ws-file-cell">
                          <div className={`ws-thumb ${thumbClass(entry)}`}>
                            {kind === 'image' ? (
                              <img
                                src={rawUrl(pane.root, joinPath(pane.path, entry.name))}
                                alt=""
                                loading="lazy"
                              />
                            ) : entry.kind === 'directory' ? (
                              <Icon name="folder" />
                            ) : (
                              <TypeIcon name={entry.name} />
                            )}
                          </div>
                          <div className="ws-file-name">
                            <strong>
                              {displayEntryName(entry)}
                              {entry.unsafe_name && (
                                <span
                                  title="nome contém caracteres invisíveis ou bytes inválidos"
                                  aria-label="nome suspeito"
                                  className="ws-suspect"
                                >
                                  nome suspeito
                                </span>
                              )}
                              {entry.hidden && <span className="ws-suspect">oculto</span>}
                            </strong>
                            <small>
                              {entry.kind === 'directory'
                                ? 'Pasta'
                                : `${kindLabel(entry.name)} · ${formatSize(entry.size)}`}
                              {entry.kind === 'file' && isTextLike(entry.name) ? (
                                <em> · editável</em>
                              ) : null}
                            </small>
                          </div>
                        </div>
                        <span className="ws-modified">
                          {entry.modified_ms
                            ? new Date(entry.modified_ms).toLocaleString('pt-BR', {
                                day: '2-digit',
                                month: 'short',
                                hour: '2-digit',
                                minute: '2-digit',
                              })
                            : '—'}
                        </span>
                        <span className="ws-size">
                          {entry.kind === 'directory' ? '—' : formatSize(entry.size)}
                        </span>
                        <button
                          type="button"
                          className="ws-row-more"
                          aria-label={`Opções de ${displayEntryName(entry)}`}
                          onClick={(event) => {
                            event.stopPropagation()
                            const rect = event.currentTarget.getBoundingClientRect()
                            openContext(entry, rect.left, rect.bottom + 4)
                          }}
                        >
                          <Icon name="more" />
                        </button>
                      </div>
                    )
                  })}
                  {pane.page?.next_cursor && (
                    <button
                      type="button"
                      className="ws-load-more"
                      onClick={() => void pane.loadMore()}
                      disabled={pane.loadingMore}
                    >
                      {pane.loadingMore ? 'Carregando…' : 'Carregar mais'}
                    </button>
                  )}
                </div>
              </div>
            )}
          </section>

          <footer className="ws-statusbar">
            <span className="ws-status-online">
              <i /> {typeof window !== 'undefined' ? window.location.host : 'cais'}
            </span>
            <span className="ws-status-path">
              {pathLabel ? `${pane.root === 'dados' ? '~/' : ''}${pathLabel}` : '—'}
            </span>
            <span className="ws-status-spacer" />
            <span className="ws-hide-mobile">
              {visible.length} {visible.length === 1 ? 'item' : 'itens'}
            </span>
            <span className="ws-status-sep" />
            <span className="ws-hide-mobile">
              {selectedName ? '1 selecionado' : 'nada selecionado'}
            </span>
          </footer>
        </main>
      </div>

      {newMenu && (
        <div
          className="ws-new-menu"
          role="menu"
          aria-label="Criar novo"
          style={{ left: newMenu.x, top: newMenu.y }}
        >
          <button
            type="button"
            role="menuitem"
            className="ws-ctx-item"
            onClick={() => {
              setNewMenu(null)
              onNewFolder()
            }}
          >
            <Icon name="folder" />
            Nova pasta
          </button>
          <button
            type="button"
            role="menuitem"
            className="ws-ctx-item"
            onClick={() => {
              setNewMenu(null)
              onNewText()
            }}
          >
            <Icon name="text" />
            Novo texto <kbd>N</kbd>
          </button>
          <button
            type="button"
            role="menuitem"
            className="ws-ctx-item"
            disabled={!cameraAllowed}
            onClick={() => {
              setNewMenu(null)
              onCamera()
            }}
          >
            <Icon name="camera" />
            Tirar foto
          </button>
          <button
            type="button"
            role="menuitem"
            className="ws-ctx-item"
            onClick={() => {
              setNewMenu(null)
              onUpload()
            }}
          >
            <Icon name="upload" />
            Enviar arquivo
          </button>
        </div>
      )}

      {sortMenu && (
        <div
          className="ws-new-menu"
          role="menu"
          aria-label="Ordenar por"
          style={{ left: sortMenu.x, top: sortMenu.y }}
        >
          {(['name', 'modified', 'size'] as SortField[]).map((field) => (
            <button
              key={field}
              type="button"
              role="menuitem"
              className="ws-ctx-item"
              onClick={() => chooseSort(field)}
            >
              {field === 'name' ? 'Nome' : field === 'modified' ? 'Modificado' : 'Tamanho'}
              {sort === field && (
                <kbd>{asc ? 'crescente' : 'decrescente'}</kbd>
              )}
            </button>
          ))}
        </div>
      )}

      {context && (
        <div
          className="ws-ctx-menu"
          role="menu"
          aria-label="Opções do arquivo"
          style={{ left: context.x, top: context.y }}
        >
          <div className="ws-ctx-file">
            <div className={`ws-thumb ${thumbClass(context.entry)}`}>
              {context.entry.kind === 'directory' ? (
                <Icon name="folder" />
              ) : (
                <TypeIcon name={context.entry.name} />
              )}
            </div>
            <div>
              <strong>{displayEntryName(context.entry)}</strong>
              <small>
                {context.entry.kind === 'directory'
                  ? 'Pasta'
                  : `${formatSize(context.entry.size)} · ${kindLabel(context.entry.name)}`}
              </small>
            </div>
          </div>
          <div className="ws-ctx-sep" />
          {context.entry.kind === 'directory' ? (
            <MenuItem icon="folder-open" label="Abrir" hint="Enter" onClick={() => { setContext(null); onOpen(context.entry) }} />
          ) : (
            <MenuItem icon="eye" label="Visualizar" hint="Espaço" onClick={() => { setContext(null); onPreview(context.entry) }} />
          )}
          {context.entry.kind === 'file' && isTextLike(context.entry.name) && (
            <MenuItem icon="edit" label="Editar texto" hint="E" onClick={() => { setContext(null); onPreview(context.entry) }} />
          )}
          {context.entry.kind !== 'directory' && (
            <a
              className="ws-ctx-item"
              href={rawUrl(pane.root, joinPath(pane.path, context.entry.name))}
              download={context.entry.name}
              onClick={() => setContext(null)}
            >
              <Icon name="download" /> Baixar
            </a>
          )}
          <MenuItem
            icon="edit"
            label="Renomear"
            hint="F2"
            disabled={readOnly}
            onClick={() => { setContext(null); onRename(context.entry) }}
          />
          <MenuItem
            icon="move"
            label="Mover para…"
            disabled={readOnly}
            onClick={() => { setContext(null); onMoveTo(context.entry) }}
          />
          <MenuItem
            icon="copy"
            label="Copiar para…"
            disabled={readOnly}
            onClick={() => { setContext(null); onCopyTo(context.entry) }}
          />
          <div className="ws-ctx-sep" />
          <MenuItem
            icon="trash"
            label="Apagar"
            hint="⌫"
            danger
            disabled={readOnly}
            onClick={() => { setContext(null); onDelete(context.entry) }}
          />
          <div className="ws-ctx-foot">Botão direito em qualquer arquivo</div>
        </div>
      )}

      {avatarMenu && (
        <div className="ws-avatar-menu" role="menu" aria-label="Conta">
          <div className="ws-avatar-head">
            <strong>{username}</strong>
            <small>{roots.length} raízes · {theme === 'dark' ? 'tema escuro' : 'tema claro'}</small>
          </div>
          <button
            type="button"
            role="menuitem"
            className="ws-ctx-item"
            onClick={() => {
              setAvatarMenu(false)
              onSettings()
            }}
          >
            <Icon name="folder" />
            Pastas permitidas
          </button>
          <button
            type="button"
            role="menuitem"
            className="ws-ctx-item"
            onClick={() => {
              setAvatarMenu(false)
              onToggleTheme()
            }}
          >
            <Icon name="settings" />
            {theme === 'dark' ? 'Usar tema claro' : 'Usar tema escuro'}
          </button>
          <button
            type="button"
            role="menuitem"
            className="ws-ctx-item"
            onClick={() => {
              setAvatarMenu(false)
              onPalette()
            }}
          >
            <Icon name="list" />
            Comandos <kbd>Ctrl K</kbd>
          </button>
          <button
            type="button"
            role="menuitem"
            className="ws-ctx-item"
            onClick={() => {
              setAvatarMenu(false)
              onInstall()
            }}
          >
            <Icon name="download" />
            Instalar o app
          </button>
          <div className="ws-ctx-sep" />
          <button
            type="button"
            role="menuitem"
            className="ws-ctx-item"
            onClick={() => {
              setAvatarMenu(false)
              onLogout()
            }}
          >
            <Icon name="logout" />
            Sair
          </button>
        </div>
      )}

      {toast && (
        <div className="ws-toast ws-show" role="status">
          <Icon name="check" />
          <span>{toast}</span>
        </div>
      )}

      {children}
    </div>
  )
}

function MenuItem({
  icon,
  label,
  hint,
  danger,
  disabled,
  onClick,
}: {
  icon: IconName
  label: string
  hint?: string
  danger?: boolean
  disabled?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      role="menuitem"
      className={`ws-ctx-item${danger ? ' ws-danger' : ''}`}
      disabled={disabled}
      onClick={onClick}
    >
      <Icon name={icon} /> {label}
      {hint && <kbd>{hint}</kbd>}
    </button>
  )
}

function joinPath(base: string, name: string): string {
  return base ? `${base}/${name}` : name
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/)
  if (parts.length === 0 || !parts[0]) {
    return '?'
  }
  const first = parts[0][0] ?? ''
  const last = parts.length > 1 ? (parts[parts.length - 1][0] ?? '') : ''
  return (first + last).toUpperCase()
}

function kindLabel(name: string): string {
  switch (mediaKind('', name)) {
    case 'image':
      return 'Imagem'
    case 'video':
      return 'Vídeo'
    case 'audio':
      return 'Áudio'
    case 'pdf':
      return 'PDF'
    default:
      if (/\.(xlsx?|ods|csv)$/i.test(name)) return 'Planilha'
      if (/\.svg$/i.test(name)) return 'Vetor'
      return isTextLike(name) ? 'Texto' : 'Arquivo'
  }
}

function thumbClass(entry: Entry): string {
  if (entry.kind === 'directory') return 'ws-folder'
  const name = entry.name
  if (/\.(xlsx?|ods|csv)$/i.test(name)) return 'ws-sheet'
  if (/\.svg$/i.test(name)) return 'ws-vector'
  switch (mediaKind('', name)) {
    case 'pdf':
      return 'ws-pdf'
    case 'image':
    case 'video':
    case 'audio':
      return ''
    default:
      return isTextLike(name) ? 'ws-text' : ''
  }
}

function TypeIcon({ name }: { name: string }) {
  const kind = mediaKind('', name)
  if (kind === 'video') {
    return (
      <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M8 5.5v13l10-6.5z" />
      </svg>
    )
  }
  if (kind === 'image') {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
        <rect x="3.5" y="5" width="17" height="14" rx="1.5" />
        <circle cx="9" cy="10" r="1.6" />
        <path d="m5 17 4.5-4 3 2.5 2.5-2 4 3.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    )
  }
  if (kind === 'pdf') {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
        <path d="M6 3.5h7l5 5v12H6z" strokeLinejoin="round" />
        <path d="M13 3.5v5h5M9 13h6M9 16h6" strokeLinecap="round" />
      </svg>
    )
  }
  if (/\.(xlsx?|ods|csv)$/i.test(name)) {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
        <rect x="4.5" y="3.8" width="15" height="16.4" rx="1" />
        <path d="M4.5 9h15M4.5 14.5h15M10 3.8v16.4M15 3.8v16.4" />
      </svg>
    )
  }
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
      <path d="M6 3.5h7l5 5v12H6z" strokeLinejoin="round" />
      <path d="M13 3.5v5h5M9 12h6M9 15h6M9 18h4" strokeLinecap="round" />
    </svg>
  )
}

type IconName =
  | 'folder'
  | 'folder-open'
  | 'search'
  | 'clock'
  | 'trash'
  | 'settings'
  | 'terminal'
  | 'upload'
  | 'plus'
  | 'chevron'
  | 'more'
  | 'grid'
  | 'list'
  | 'eye'
  | 'download'
  | 'edit'
  | 'move'
  | 'copy'
  | 'x'
  | 'play'
  | 'text'
  | 'check'
  | 'panel'
  | 'alert'
  | 'camera'
  | 'logout'

function Icon({ name, className = '' }: { name: IconName; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
      {ICON_PATHS[name]}
    </svg>
  )
}

const ICON_PATHS: Record<IconName, ReactNode> = {
  folder: (
    <>
      <path d="M3.5 7.5h6l1.7 2h9.3v8.5h-17z" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
      <path d="M3.5 7.5V5.8h5.8l1.7 1.7" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" opacity=".55" />
    </>
  ),
  'folder-open': (
    <>
      <path d="M3.5 8.5h6l1.7 2h9.3v6.8h-17z" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
      <path d="M4.8 8.5 3.5 17.3h15.4l2.1-6.8" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
    </>
  ),
  search: (
    <>
      <circle cx="10.5" cy="10.5" r="5.6" fill="none" stroke="currentColor" strokeWidth="1.7" />
      <path d="m15 15 4.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="8.2" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <path d="M12 7.5V12l3 1.7" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </>
  ),
  trash: (
    <>
      <path d="M4 6.5h16M9 6.5V4.2h6v2.3M6.5 6.5l.8 13h9.4l.8-13" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M10 10v6M14 10v6" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" opacity=".6" />
    </>
  ),
  settings: (
    <>
      <circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <path d="M19.2 13.2a7.7 7.7 0 0 0 0-2.4l2-1.4-2-3.4-2.3 1a8 8 0 0 0-2-1.2L14.6 3h-5.2l-.3 2.8a8 8 0 0 0-2 1.2l-2.3-1-2 3.4 2 1.4a7.7 7.7 0 0 0 0 2.4l-2 1.4 2 3.4 2.3-1a8 8 0 0 0 2 1.2l.3 2.8h5.2l.3-2.8a8 8 0 0 0 2-1.2l2.3 1 2-3.4z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
    </>
  ),
  terminal: (
    <>
      <rect x="3" y="4.2" width="18" height="15.6" rx="2" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <path d="m7 9 3 3-3 3M12.5 15H17" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </>
  ),
  upload: (
    <path d="M12 15V4M8 7.8 12 4l4 3.8M4 14.5v4.8h16v-4.8" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
  ),
  plus: <path d="M12 5v14M5 12h14" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />,
  chevron: (
    <path d="m9 5 7 7-7 7" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
  ),
  more: (
    <>
      <circle cx="5.5" cy="12" r="1.2" fill="currentColor" />
      <circle cx="12" cy="12" r="1.2" fill="currentColor" />
      <circle cx="18.5" cy="12" r="1.2" fill="currentColor" />
    </>
  ),
  grid: (
    <>
      <rect x="4" y="4" width="6" height="6" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <rect x="14" y="4" width="6" height="6" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <rect x="4" y="14" width="6" height="6" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <rect x="14" y="14" width="6" height="6" fill="none" stroke="currentColor" strokeWidth="1.6" />
    </>
  ),
  list: <path d="M4 6.5h16M4 12h16M4 17.5h16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />,
  eye: (
    <>
      <path d="M2.8 12S6.2 5.8 12 5.8 21.2 12 21.2 12 17.8 18.2 12 18.2 2.8 12 2.8 12Z" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <circle cx="12" cy="12" r="2.6" fill="none" stroke="currentColor" strokeWidth="1.6" />
    </>
  ),
  download: (
    <path d="M12 4v11M8 11.2 12 15l4-3.8M4 15.5v4h16v-4" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
  ),
  edit: (
    <path d="m14.5 5.5 4 4M4.5 19.5l1-4.2L16.8 4a1.8 1.8 0 0 1 2.5 0l.7.7a1.8 1.8 0 0 1 0 2.5L8.7 18.5z" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
  ),
  move: <path d="M4 12h16M14 6l6 6-6 6" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />,
  copy: (
    <>
      <rect x="8" y="8" width="11" height="11" rx="1.4" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <path d="M16 8V5.8A1.8 1.8 0 0 0 14.2 4H5.8A1.8 1.8 0 0 0 4 5.8v8.4A1.8 1.8 0 0 0 5.8 16H8" fill="none" stroke="currentColor" strokeWidth="1.6" />
    </>
  ),
  x: <path d="m6 6 12 12M18 6 6 18" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />,
  play: <path d="M8 5.5v13l10-6.5z" fill="currentColor" />,
  text: (
    <>
      <path d="M6 3.5h7l5 5v12H6z" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
      <path d="M13 3.5v5h5M9 12h6M9 15h6M9 18h4" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </>
  ),
  check: <path d="m5 12.5 4.2 4.2L19 7" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />,
  panel: (
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <path d="M15 4.5v15" fill="none" stroke="currentColor" strokeWidth="1.6" />
    </>
  ),
  alert: (
    <>
      <path d="M12 3.5 21 20H3z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
      <path d="M12 9v5M12 17h.01" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </>
  ),
  camera: (
    <>
      <path d="M3 7h3l1.2-1.8h5.6L14 7h3v9H3z" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
      <circle cx="10" cy="11.5" r="3.1" fill="none" stroke="currentColor" strokeWidth="1.6" />
    </>
  ),
  logout: (
    <path d="M8 3.5H4.5v13H8M12 6.5 15.5 10 12 13.5M8.5 10h7" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
  ),
}

type FileTreeProps = {
  roots: RootInfo[]
  currentRoot: string
  currentPath: string
  filter: string
  onFilter: (value: string) => void
  onNavigate: (root: string, path: string) => void
  onClose: () => void
  onTrash: () => void
  dropTarget: string | null
  onDropTarget: (key: string | null) => void
  onDrop: (root: string, path: string) => void
  version: number
}

function FileTree({
  roots,
  currentRoot,
  currentPath,
  filter,
  onFilter,
  onNavigate,
  onClose,
  onTrash,
  dropTarget,
  onDropTarget,
  onDrop,
  version,
}: FileTreeProps) {
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [children, setChildren] = useState<Map<string, Entry[]>>(new Map())
  const [loading, setLoading] = useState<Set<string>>(new Set())
  const [seenVersion, setSeenVersion] = useState(version)
  const expandedRoots = useRef('')

  // Uma mutação na pasta (criar, mover, apagar) invalida o cache da árvore.
  if (seenVersion !== version) {
    setSeenVersion(version)
    setChildren(new Map())
  }

  const load = useCallback(
    async (root: string, path: string) => {
      const key = `${root}:${path}`
      if (loading.has(key) || children.has(key)) {
        return
      }
      setLoading((previous) => new Set(previous).add(key))
      try {
        const page = await getJson<DirectoryPage>(entriesUrl(root, path))
        const directories = page.entries.filter((entry) => entry.kind === 'directory')
        setChildren((previous) => new Map(previous).set(key, directories))
      } catch {
        setChildren((previous) => new Map(previous).set(key, []))
      } finally {
        setLoading((previous) => {
          const next = new Set(previous)
          next.delete(key)
          return next
        })
      }
    },
    [children, loading],
  )

  const currentKeys = useMemo(() => {
    const keys = new Set<string>()
    if (!currentRoot) {
      return keys
    }
    const parts = currentPath.split('/').filter(Boolean)
    for (let index = 0; index <= parts.length; index += 1) {
      keys.add(`${currentRoot}:${parts.slice(0, index).join('/')}`)
    }
    return keys
  }, [currentPath, currentRoot])

  // Todas as raízes entram abertas para mostrar de imediato o que está
  // acessível; o usuário ainda pode recolher cada uma.
  useEffect(() => {
    const signature = roots.map((root) => root.name).join('\0')
    if (!signature || expandedRoots.current === signature) {
      return
    }
    expandedRoots.current = signature
    // eslint-disable-next-line react/set-state-in-effect -- abrir as raízes é uma preferência de tela
    setExpanded((previous) => {
      const next = new Set(previous)
      for (const root of roots) {
        next.add(`${root.name}:`)
      }
      return next
    })
    for (const root of roots) {
      if (root.name !== currentRoot) {
        // eslint-disable-next-line react/set-state-in-effect -- carregar a árvore é uma leitura externa
        void load(root.name, '')
      }
    }
  }, [currentRoot, load, roots])

  // A pasta atual fica aberta para o usuário achar o lugar de soltar.
  useEffect(() => {
    if (!currentRoot) {
      return
    }
    const parts = currentPath.split('/').filter(Boolean)
    for (let index = 0; index <= parts.length; index += 1) {
      // eslint-disable-next-line react/set-state-in-effect -- carregar a árvore é uma leitura externa
      void load(currentRoot, parts.slice(0, index).join('/'))
    }
  }, [currentPath, currentRoot, load])

  function toggle(root: string, path: string): void {
    const key = `${root}:${path}`
    setExpanded((previous) => {
      const next = new Set(previous)
      if (next.has(key)) {
        next.delete(key)
      } else {
        next.add(key)
        void load(root, path)
      }
      return next
    })
  }

  function matches(name: string): boolean {
    const needle = filter.trim().toLowerCase()
    return !needle || name.toLowerCase().includes(needle)
  }

  function renderRow(
    root: string,
    path: string,
    name: string,
    depth: number,
    options: { hasChildren: boolean; current: boolean },
  ) {
    const key = `${root}:${path}`
    const open = expanded.has(key) || currentKeys.has(key)
    const isDrop = dropTarget === key
    const childrenList = children.get(key)
    return (
      <div key={key}>
        <div
          className={`ws-tree-row${options.current ? ' ws-current' : ''}${isDrop ? ' ws-dragover' : ''}`}
          style={{ paddingLeft: 8 + depth * 18 }}
          role="treeitem"
          aria-expanded={options.hasChildren ? open : undefined}
          aria-selected={options.current}
          tabIndex={0}
          onClick={() => onNavigate(root, path)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              onNavigate(root, path)
            }
          }}
          onDragOver={(event) => {
            event.preventDefault()
            event.dataTransfer.dropEffect = 'move'
            onDropTarget(key)
          }}
          onDragLeave={() => {
            if (dropTarget === key) {
              onDropTarget(null)
            }
          }}
          onDrop={(event) => {
            event.preventDefault()
            onDrop(root, path)
          }}
        >
          <button
            type="button"
            className={`ws-tree-chev${open ? ' ws-open' : ''}`}
            aria-label={open ? `Recolher ${name}` : `Expandir ${name}`}
            tabIndex={-1}
            onClick={(event) => {
              event.stopPropagation()
              toggle(root, path)
            }}
          >
            {options.hasChildren ? <Icon name="chevron" /> : null}
          </button>
          <span className="ws-tree-icon">
            <Icon name={open ? 'folder-open' : 'folder'} />
          </span>
          <span className="ws-tree-name">{safeDisplayName(name)}</span>
          <span className="ws-drop-label">soltar</span>
        </div>
        {open &&
          childrenList?.map((child) =>
            renderRow(root, joinPath(path, child.name), child.name, depth + 1, {
              hasChildren: true,
              current: currentRoot === root && currentPath === joinPath(path, child.name),
            }),
          )}
      </div>
    )
  }

  return (
    <aside className="ws-tree" aria-label="Meus arquivos">
      <header className="ws-tree-head">
        <div>
          <h2>Meus arquivos</h2>
          <p>Servidor pessoal · {roots.length} {roots.length === 1 ? 'raiz' : 'raízes'}</p>
        </div>
        <button
          type="button"
          className="ws-icon-btn"
          title="Ocultar painel"
          aria-label="Ocultar painel"
          onClick={onClose}
        >
          <Icon name="panel" />
        </button>
      </header>
      <label className="ws-tree-search">
        <Icon name="search" />
        <input
          placeholder="Filtrar pastas"
          aria-label="Filtrar pastas"
          value={filter}
          onChange={(event) => onFilter(event.target.value)}
        />
        <kbd>/</kbd>
      </label>
      <nav className="ws-tree-nav" role="tree" aria-label="Pastas">
        {roots.map((root) => {
          if (!matches(root.name) && filter.trim()) {
            return null
          }
          return renderRow(root.name, '', root.name, 0, {
            hasChildren: true,
            current: currentRoot === root.name && currentPath === '',
          }) as ReactNode
        })}
        <div className="ws-tree-sep" />
        <div className="ws-tree-label">Acesso rápido</div>
        <button type="button" className="ws-tree-row" aria-label="Abrir lixeira" onClick={onTrash}>
          <span className="ws-tree-chev" />
          <span className="ws-tree-icon">
            <Icon name="trash" />
          </span>
          <span className="ws-tree-name">Lixeira</span>
        </button>
      </nav>
      <div className="ws-tree-bottom">
        <div className="ws-drop-hint">
          <Icon name="move" />
          <p>
            <strong>Arraste para mover</strong>
            Solte um arquivo sobre uma pasta.
          </p>
        </div>
      </div>
    </aside>
  )
}
