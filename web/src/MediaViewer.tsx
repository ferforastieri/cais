import { useCallback, useEffect, useRef, useState } from 'react'

import {
  formatSize,
  mediaKind,
  rawUrl,
  type Entry,
  type SavedFile,
  type TextContent,
} from './api'
import { Editor } from './Editor'
import { displayEntryName } from './entryMeta'
import { isTextLike } from './fileKinds'
import { isLargeText } from './limits'
import { TextViewer } from './TextViewer'

export type ViewerItem = {
  entry: Entry
  path: string
}

type MediaViewerProps = {
  root: string
  path: string
  entry: Entry
  file: TextContent | null
  opening: boolean
  failure: string | null
  draft: string | null
  editorKey: number
  siblings: ViewerItem[]
  onSelect: (item: ViewerItem) => void
  onClose: () => void
  onSaved: (saved: SavedFile) => void
  onReload: () => void
  onDirtyChange: (dirty: boolean, value: string) => void
}

function kindLabel(name: string): string {
  const kind = mediaKind('', name)
  switch (kind) {
    case 'image':
      return 'Imagem'
    case 'video':
      return 'Vídeo'
    case 'audio':
      return 'Áudio'
    case 'pdf':
      return 'PDF'
    default:
      return isTextLike(name) ? 'Texto' : 'Arquivo'
  }
}

function typeLabel(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toUpperCase() : kindLabel(name)
}

function modifiedLabel(ms: number | null | undefined): string {
  if (!ms) {
    return '—'
  }
  return new Date(ms).toLocaleString('pt-BR', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

export function MediaViewer({
  root,
  path,
  entry,
  file,
  opening,
  failure,
  draft,
  editorKey,
  siblings,
  onSelect,
  onClose,
  onSaved,
  onReload,
  onDirtyChange,
}: MediaViewerProps) {
  const kind = mediaKind('', entry.name)
  const closeRef = useRef<HTMLButtonElement>(null)
  const [dimensions, setDimensions] = useState<{ path: string; value: string } | null>(null)
  const [duration, setDuration] = useState<{ path: string; value: string } | null>(null)
  const [pages, setPages] = useState<{ path: string; value: number } | null>(null)

  const index = siblings.findIndex((item) => item.path === path)
  const previous = index > 0 ? siblings[index - 1] : null
  const next = index >= 0 && index < siblings.length - 1 ? siblings[index + 1] : null
  const handlePages = useCallback((value: number) => setPages({ path, value }), [path])
  const dimensionsValue = dimensions?.path === path ? dimensions.value : null
  const durationValue = duration?.path === path ? duration.value : null
  const pagesValue = pages?.path === path ? pages.value : null

  useEffect(() => {
    closeRef.current?.focus()
    function onKeyDown(event: KeyboardEvent): void {
      const target = event.target
      if (
        target instanceof HTMLElement &&
        target.closest('input, textarea, select, [contenteditable="true"]')
      ) {
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
        return
      }
      if (event.key === 'ArrowLeft' && previous) {
        event.preventDefault()
        onSelect(previous)
      }
      if (event.key === 'ArrowRight' && next) {
        event.preventDefault()
        onSelect(next)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [next, onClose, onSelect, previous])

  const source = rawUrl(root, path)
  const editable = file?.editable && !file.truncated && !file.binary

  return (
    <div
      className="ws-scrim ws-open"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose()
        }
      }}
    >
      <section
        className={`ws-viewer${kind === 'other' && isTextLike(entry.name) ? ' ws-viewer-text' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby="ws-viewer-name"
      >
        <header className="ws-viewer-head">
          <div className={`ws-thumb ${thumbClass(entry.name)}`}>
            {kind === 'image' ? (
              <img src={source} alt="" />
            ) : (
              <TypeIcon name={entry.name} />
            )}
          </div>
          <div className="ws-viewer-title">
            <strong id="ws-viewer-name">{displayEntryName(entry)}</strong>
            <small>
              {kindLabel(entry.name)} · {formatSize(entry.size)}
              {dimensionsValue ? ` · ${dimensionsValue}` : ''}
              {pagesValue ? ` · ${pagesValue} ${pagesValue === 1 ? 'página' : 'páginas'}` : ''}
              {durationValue ? ` · ${durationValue}` : ''}
            </small>
          </div>
          <div className="ws-viewer-actions">
            <a href={source} download={entry.name} className="ws-ghost-btn">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
                <path d="M12 4v11M8 11.2 12 15l4-3.8M4 15.5v4h16v-4" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              <span>Baixar</span>
            </a>
            <button
              ref={closeRef}
              type="button"
              className="ws-icon-btn"
              aria-label="Fechar prévia"
              onClick={onClose}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7">
                <path d="m6 6 12 12M18 6 6 18" strokeLinecap="round" />
              </svg>
            </button>
          </div>
        </header>

        <div className="ws-viewer-body">
          <div className={`ws-viewer-stage${kind === 'video' ? ' ws-stage-dark' : ''}`}>
            {previous && (
              <button
                type="button"
                className="ws-v-nav ws-prev"
                aria-label="Arquivo anterior"
                onClick={() => onSelect(previous)}
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                  <path d="M14.5 5 7.5 12l7 7" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </button>
            )}
            {next && (
              <button
                type="button"
                className="ws-v-nav ws-next"
                aria-label="Próximo arquivo"
                onClick={() => onSelect(next)}
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                  <path d="m9.5 5 7 7-7 7" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </button>
            )}

            {failure && (
              <div role="alert" className="ws-notice">
                <strong>Não foi possível abrir este arquivo.</strong>
                {failure}
                <p>
                  <a href={source} download={entry.name}>
                    Baixar o original
                  </a>
                </p>
              </div>
            )}

            {!failure && kind === 'image' && (
              <img
                className="ws-image"
                src={source}
                alt={displayEntryName(entry)}
                onLoad={(event) =>
                  setDimensions({
                    path,
                    value: `${event.currentTarget.naturalWidth} × ${event.currentTarget.naturalHeight}`,
                  })
                }
              />
            )}

            {!failure && kind === 'video' && (
              <video
                src={source}
                controls
                preload="metadata"
                onLoadedMetadata={(event) => {
                  const seconds = Math.round(event.currentTarget.duration)
                  setDuration({
                    path,
                    value: `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`,
                  })
                }}
              >
                Seu navegador não reproduz este vídeo.{' '}
                <a href={source} download={entry.name}>
                  Baixe o arquivo
                </a>
                .
              </video>
            )}

            {!failure && kind === 'audio' && <audio src={source} controls preload="metadata" />}

            {!failure && kind === 'pdf' && (
              <PdfView key={source} url={source} onPages={handlePages} />
            )}

            {!failure && kind === 'other' && (
              <>
                {opening ? (
                  <p className="ws-viewer-missing">Carregando arquivo…</p>
                ) : file ? (
                  file.binary ? (
                    <div className="ws-notice">
                      <strong>Arquivo binário</strong>
                      O conteúdo não é exibido como texto para não mostrar lixo na tela.
                      <p>
                        <a href={source} download={entry.name}>
                          Baixar o original
                        </a>
                      </p>
                    </div>
                  ) : editable ? (
                    <div className="ws-editor-wrap">
                      <Editor
                        key={`${root}:${file.path}:${editorKey}`}
                        root={root}
                        file={file}
                        initialDraft={draft}
                        onSaved={onSaved}
                        onReload={onReload}
                        onDirtyChange={onDirtyChange}
                      />
                    </div>
                  ) : isLargeText(file) ? (
                    <div className="ws-editor-wrap">
                      <TextViewer key={`${root}:${file.path}`} root={root} file={file} />
                    </div>
                  ) : (
                    <div className="ws-editor-wrap">
                      <Editor
                        key={`${root}:${file.path}:${editorKey}`}
                        root={root}
                        file={file}
                        initialDraft={draft}
                        onSaved={onSaved}
                        onReload={onReload}
                        onDirtyChange={onDirtyChange}
                      />
                    </div>
                  )
                ) : (
                  <p className="ws-viewer-missing">Selecione um arquivo para ver o conteúdo.</p>
                )}
              </>
            )}
          </div>

          <aside className="ws-viewer-meta">
            <h3>Informações</h3>
            <dl>
              <dt>Tipo</dt>
              <dd>{typeLabel(entry.name)}</dd>
              <dt>Tamanho</dt>
              <dd>{formatSize(entry.size)}</dd>
              {kind === 'image' && dimensionsValue && (
                <>
                  <dt>Dimensões</dt>
                  <dd>{dimensionsValue}</dd>
                </>
              )}
              {kind === 'pdf' && pagesValue !== null && (
                <>
                  <dt>Páginas</dt>
                  <dd>{pagesValue}</dd>
                </>
              )}
              {kind === 'video' && durationValue && (
                <>
                  <dt>Duração</dt>
                  <dd>{durationValue}</dd>
                </>
              )}
              <dt>Modificado</dt>
              <dd>{modifiedLabel(entry.modified_ms)}</dd>
              <dt>Caminho</dt>
              <dd title={path}>{path}</dd>
            </dl>
            <div className="ws-meta-tags">
              <span>{kindLabel(entry.name).toLowerCase()}</span>
              {entry.hidden && <span>oculto</span>}
              {editable && <span>editável</span>}
            </div>
            <div className="ws-meta-note">
              <strong>Nesta pasta</strong>
              Use as setas para navegar. O arquivo original não é alterado ao visualizar.
            </div>
          </aside>
        </div>

        <footer className="ws-viewer-strip">
          {siblings.slice(0, 12).map((item) => {
            const itemKind = mediaKind('', item.entry.name)
            const active = item.path === path
            return (
              <button
                type="button"
                key={item.path}
                className={`ws-v-thumb ${thumbClass(item.entry.name)}${active ? ' ws-on' : ''}`}
                onClick={() => onSelect(item)}
                aria-label={`Ver ${displayEntryName(item.entry)}`}
                title={displayEntryName(item.entry)}
              >
                {itemKind === 'image' ? (
                  <img src={rawUrl(root, item.path)} alt="" />
                ) : itemKind === 'video' ? (
                  <>
                    <TypeIcon name={item.entry.name} />
                    <span className="ws-play-badge">
                      <svg viewBox="0 0 24 24">
                        <path d="M8 5.5v13l10-6.5z" fill="currentColor" />
                      </svg>
                    </span>
                  </>
                ) : (
                  <span className="ws-type-cover">{typeLabel(item.entry.name)}</span>
                )}
              </button>
            )
          })}
          <span className="ws-strip-count">
            {index >= 0 ? index + 1 : 1} de {siblings.length || 1}
          </span>
        </footer>
      </section>
    </div>
  )
}

function thumbClass(name: string): string {
  const kind = mediaKind('', name)
  if (kind === 'pdf') return 'ws-pdf'
  if (kind === 'image') return ''
  if (kind === 'video' || kind === 'audio') return ''
  if (isTextLike(name)) return 'ws-text'
  return ''
}

function TypeIcon({ name }: { name: string }) {
  const kind = mediaKind('', name)
  if (kind === 'pdf') {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
        <path d="M6 3.5h7l5 5v12H6z" strokeLinejoin="round" />
        <path d="M13 3.5v5h5M9 13h6M9 16h6" strokeLinecap="round" />
      </svg>
    )
  }
  if (kind === 'video') {
    return (
      <svg viewBox="0 0 24 24" fill="currentColor">
        <path d="M8 5.5v13l10-6.5z" />
      </svg>
    )
  }
  if (kind === 'audio') {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
        <path d="M5 10v4h3l4 3V7l-4 3zM15 9.5a4 4 0 0 1 0 5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    )
  }
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">
      <path d="M6 3.5h7l5 5v12H6z" strokeLinejoin="round" />
      <path d="M13 3.5v5h5M9 12h6M9 15h6M9 18h4" strokeLinecap="round" />
    </svg>
  )
}

type PdfDocument = {
  numPages: number
  getPage: (page: number) => Promise<{
    getViewport: (options: { scale: number }) => { width: number; height: number }
    render: (options: {
      canvasContext: CanvasRenderingContext2D
      viewport: { width: number; height: number }
    }) => { promise: Promise<void> }
  }>
}

type PdfTask = {
  promise: Promise<unknown>
  destroy: () => Promise<void>
}

function PdfView({ url, onPages }: { url: string; onPages: (pages: number) => void }) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const docRef = useRef<PdfDocument | null>(null)
  const taskRef = useRef<PdfTask | null>(null)
  const [page, setPage] = useState(1)
  const [pages, setPages] = useState(0)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let active = true
    async function load(): Promise<void> {
      try {
        const pdfjs = await import('pdfjs-dist')
        const worker = await import('pdfjs-dist/build/pdf.worker.min.mjs?url')
        pdfjs.GlobalWorkerOptions.workerSrc = (worker as { default: string }).default
        const task = pdfjs.getDocument({ url, withCredentials: true }) as unknown as PdfTask
        taskRef.current = task
        const loaded = (await task.promise) as PdfDocument
        if (!active) {
          return
        }
        docRef.current = loaded
        setPages(loaded.numPages)
        onPages(loaded.numPages)
      } catch {
        if (active) {
          setError('Não foi possível renderizar este PDF no navegador.')
        }
      }
    }
    void load()
    return () => {
      active = false
      docRef.current = null
      const task = taskRef.current
      taskRef.current = null
      if (task) {
        void task.destroy().catch(() => undefined)
      }
    }
  }, [onPages, url])

  useEffect(() => {
    let active = true
    async function render(): Promise<void> {
      const pdf = docRef.current
      const canvas = canvasRef.current
      if (!pdf || !canvas) {
        return
      }
      try {
        const pdfPage = await pdf.getPage(page)
        if (!active) {
          return
        }
        const base = pdfPage.getViewport({ scale: 1 })
        const stage = canvas.closest<HTMLElement>('.ws-pdf-scroll')
        const available = Math.max(320, stage?.clientWidth ?? 900) - 72
        const scale = Math.min(1.6, Math.max(0.5, available / base.width))
        const viewport = pdfPage.getViewport({ scale })
        const ratio = window.devicePixelRatio || 1
        canvas.width = Math.floor(viewport.width * ratio)
        canvas.height = Math.floor(viewport.height * ratio)
        canvas.style.width = `${Math.floor(viewport.width)}px`
        canvas.style.height = `${Math.floor(viewport.height)}px`
        const context = canvas.getContext('2d')
        if (!context) {
          return
        }
        context.setTransform(ratio, 0, 0, ratio, 0, 0)
        await pdfPage.render({ canvasContext: context, viewport }).promise
      } catch {
        if (active) {
          setError('Não foi possível renderizar esta página.')
        }
      }
    }
    void render()
    return () => {
      active = false
    }
  }, [page, pages])

  if (error) {
    return (
      <div className="ws-notice">
        <strong>PDF sem prévia</strong>
        {error}
        <p>
          <a href={url} download>
            Baixar o PDF
          </a>
        </p>
      </div>
    )
  }

  return (
    <div className="ws-pdf-scroll">
      <div className="ws-pdf-page">
        <canvas ref={canvasRef} aria-label={`Página ${page} do PDF`} />
      </div>
      {pages > 1 && (
        <div className="ws-pdf-bar">
          <button type="button" disabled={page <= 1} onClick={() => setPage((value) => value - 1)}>
            Anterior
          </button>
          <span>
            {page} / {pages}
          </span>
          <button
            type="button"
            disabled={page >= pages}
            onClick={() => setPage((value) => value + 1)}
          >
            Próxima
          </button>
        </div>
      )}
    </div>
  )
}
