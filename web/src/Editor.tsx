import { useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import { ApiFailure, friendlyError, rawUrl, saveText, type SavedFile, type TextContent } from './api'
import { safeDisplayName } from './display'
import { highlightLines, languageFor, segmentClass, type HighlightSegment } from './highlight'

type EditorProps = {
  root: string
  file: TextContent
  initialDraft?: string | null
  onSaved: (saved: SavedFile) => void
  onReload: () => void
  onDirtyChange?: (dirty: boolean, value: string) => void
}

type Match = {
  start: number
  end: number
}

type Scroll = {
  top: number
  left: number
}

const LINE_HEIGHT = 24
const VIEWPORT_HEIGHT = 480
const PADDING = 16
const OVERSCAN = 8

function findMatches(value: string, query: string): Match[] {
  const needle = query.trim().toLowerCase()
  if (!needle) {
    return []
  }

  const lower = value.toLowerCase()
  const matches: Match[] = []
  let from = 0

  while (matches.length < 500) {
    const start = lower.indexOf(needle, from)
    if (start === -1) {
      break
    }
    matches.push({ start, end: start + needle.length })
    from = start + Math.max(needle.length, 1)
  }

  return matches
}

function renderSegments(segments: HighlightSegment[]): ReactNode[] {
  return segments.map((segment, index) =>
    segment.kind ? (
      <span key={index} className={segmentClass(segment.kind)}>
        {segment.text}
      </span>
    ) : (
      <span key={index}>{segment.text}</span>
    ),
  )
}

export function Editor({
  root,
  file,
  initialDraft,
  onSaved,
  onReload,
  onDirtyChange,
}: EditorProps) {
  const initial = initialDraft ?? file.content ?? ''
  const [value, setValue] = useState(initial)
  const [original, setOriginal] = useState(file.content ?? '')
  const [hash, setHash] = useState(file.hash ?? '')
  const [search, setSearch] = useState('')
  const [matchIndex, setMatchIndex] = useState(0)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [conflictHash, setConflictHash] = useState<string | null>(null)
  const [partialConflict, setPartialConflict] = useState(false)
  const [scroll, setScroll] = useState<Scroll>({ top: 0, left: 0 })
  const [hashCopied, setHashCopied] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)

  const language = languageFor(file.path)
  const dirty = value !== original
  const editable = file.editable && !file.truncated
  const matches = useMemo(() => findMatches(value, search), [value, search])
  const lines = useMemo(() => value.split('\n'), [value])
  const deferredValue = useDeferredValue(value)
  const highlighted = useMemo(
    () => highlightLines(deferredValue, language),
    [deferredValue, language],
  )

  const firstVisible = Math.max(
    0,
    Math.floor((scroll.top - PADDING) / LINE_HEIGHT) - OVERSCAN,
  )
  const visibleCount = Math.ceil(VIEWPORT_HEIGHT / LINE_HEIGHT) + OVERSCAN * 2
  const lastVisible = Math.min(lines.length, firstVisible + visibleCount)

  useEffect(() => {
    onDirtyChange?.(dirty, value)
  }, [dirty, value, onDirtyChange])

  function moveToMatch(nextIndex: number): void {
    if (matches.length === 0) {
      return
    }
    const wrapped = (nextIndex + matches.length) % matches.length
    setMatchIndex(wrapped)
    const current = matches[wrapped]
    const textarea = textareaRef.current
    if (textarea) {
      textarea.focus()
      textarea.setSelectionRange(current.start, current.end)
      const line = value.slice(0, current.start).split('\n').length
      textarea.scrollTop = Math.max(0, (line - 3) * LINE_HEIGHT)
      setScroll({ top: textarea.scrollTop, left: textarea.scrollLeft })
    }
  }

  async function save(allowPartial = false): Promise<void> {
    if (!editable || !dirty || saving) {
      return
    }

    setSaving(true)
    setError(null)
    setConflictHash(null)
    setPartialConflict(false)

    try {
      const saved = await saveText(root, file.path, hash, value, allowPartial)
      setHash(saved.hash)
      setOriginal(value)
      onSaved(saved)
    } catch (failure) {
      if (failure instanceof ApiFailure && failure.status === 409) {
        if (failure.code === 'conteudo_parcial') {
          setPartialConflict(true)
        } else {
          const current = failure.payload.current_hash
          setConflictHash(typeof current === 'string' ? current : null)
        }
      } else {
        setError(friendlyError(failure, 'falha ao salvar'))
      }
    } finally {
      setSaving(false)
    }
  }

  function discard(): void {
    setValue(original)
    setError(null)
    setConflictHash(null)
    setPartialConflict(false)
  }

  async function copyHash(): Promise<void> {
    if (!hash) {
      return
    }
    try {
      await navigator.clipboard.writeText(hash)
      setHashCopied(true)
      window.setTimeout(() => setHashCopied(false), 1500)
    } catch {
      setHashCopied(false)
    }
  }

  const shortHash = hash ? hash.slice(0, 12) : ''

  return (
    <section
      aria-label={`Editor de ${safeDisplayName(file.path)}`}
      className="flex min-h-0 flex-col gap-3"
      onKeyDown={(event) => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
          event.preventDefault()
          event.stopPropagation()
          searchRef.current?.focus()
        }
      }}
    >
      <header className="flex flex-wrap items-start gap-2">
        <div className="min-w-0 flex-1 basis-full sm:basis-auto">
          <h2 className="truncate font-mono text-sm font-semibold text-cais-ink">
            {safeDisplayName(file.path)}
          </h2>
          <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-cais-ink/65">
            <span className="truncate">
              {language} · {file.encoding} · {file.total_lines} linhas
            </span>
            {hash && (
              <span className="inline-flex min-w-0 items-center gap-1">
                <span className="truncate font-mono" title={hash}>
                  hash {shortHash}
                </span>
                <button
                  type="button"
                  onClick={() => void copyHash()}
                  className="cais-editor-action shrink-0 rounded border border-cais-line px-1.5 py-0.5 text-[10px] font-medium"
                  aria-label="Copiar hash completo"
                >
                  {hashCopied ? 'copiado' : 'copiar'}
                </button>
              </span>
            )}
          </div>
        </div>
        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
          {dirty && (
            <span
              role="status"
              className="rounded border border-cais-warn/60 bg-cais-warn-soft px-2 py-1 text-xs font-semibold text-cais-warn-ink"
            >
              Alterações não salvas
            </span>
          )}
          <a
            href={rawUrl(root, file.path)}
            download={file.path.split('/').pop() ?? file.path}
            className="cais-editor-action rounded border border-cais-line bg-cais-panel px-3 py-2 text-sm font-medium"
          >
            Baixar
          </a>
          <button
            type="button"
            onClick={discard}
            disabled={!dirty || saving}
            className="cais-editor-action rounded border border-cais-line bg-cais-panel px-3 py-2 text-sm font-medium disabled:opacity-45"
          >
            Descartar
          </button>
          <button
            type="button"
            onClick={() => void save()}
            disabled={!editable || !dirty || saving}
            className="cais-editor-action rounded bg-cais-accent px-4 py-2 text-sm font-semibold text-cais-accent-ink disabled:opacity-45"
          >
            {saving ? 'Salvando…' : 'Salvar'}
          </button>
        </div>
      </header>

      {!editable && (
        <p className="rounded border border-cais-line bg-cais-panel px-3 py-2 text-sm text-cais-ink/80">
          {file.read_only
            ? 'Esta raiz está em modo somente leitura; o editor está desabilitado.'
            : 'Este arquivo não pode ser editado nesta versão por codificação ou limite de tamanho. Veja os avisos abaixo.'}
        </p>
      )}

      {file.warnings.length > 0 && (
        <ul className="space-y-1 rounded border border-cais-warn/50 bg-cais-warn-soft px-3 py-2 text-sm text-cais-warn-ink">
          {file.warnings.map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
      )}

      <div className="flex flex-wrap items-end gap-3">
        <label className="flex min-w-64 flex-1 flex-col gap-1 text-xs font-semibold text-cais-ink/75">
          Buscar no arquivo
          <input
            ref={searchRef}
            type="search"
            value={search}
            onChange={(event) => {
              setSearch(event.target.value)
              setMatchIndex(0)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                moveToMatch(matchIndex + (event.shiftKey ? -1 : 1))
              }
            }}
            className="cais-editor-search rounded border border-cais-line bg-cais-panel px-3 py-2 font-normal text-cais-ink"
            placeholder="texto para localizar"
          />
        </label>
        <div className="flex items-center gap-2 pb-0.5 text-sm">
          <span aria-live="polite" className="font-mono text-xs text-cais-ink/70">
            {matches.length === 0 ? 'nenhum resultado' : `${matchIndex + 1} de ${matches.length}`}
          </span>
          <button
            type="button"
            onClick={() => moveToMatch(matchIndex - 1)}
            disabled={matches.length === 0}
            className="cais-editor-action rounded border border-cais-line px-2 py-1 text-xs disabled:opacity-45"
          >
            Anterior
          </button>
          <button
            type="button"
            onClick={() => moveToMatch(matchIndex + 1)}
            disabled={matches.length === 0}
            className="cais-editor-action rounded border border-cais-line px-2 py-1 text-xs disabled:opacity-45"
          >
            Próximo
          </button>
        </div>
      </div>

      {conflictHash && (
        <div className="rounded border border-cais-danger/50 bg-cais-danger-soft px-3 py-2 text-sm text-cais-danger-ink">
          <p className="font-semibold">O arquivo mudou fora do editor.</p>
          <p className="mt-1 break-all font-mono text-xs">hash atual: {conflictHash}</p>
          <button
            type="button"
            onClick={onReload}
            className="cais-editor-action mt-2 rounded border border-cais-danger/50 bg-cais-panel px-3 py-1 font-semibold"
          >
            Recarregar arquivo
          </button>
        </div>
      )}

      {partialConflict && (
        <div className="rounded border border-cais-warn/60 bg-cais-warn-soft px-3 py-2 text-sm text-cais-warn-ink">
          <p className="font-semibold">Este conteúdo é um trecho do arquivo, não o arquivo inteiro.</p>
          <p className="mt-1">
            Salvar agora apagaria o restante. Se a remoção de um bloco inteiro for intencional,
            confirme.
          </p>
          <button
            type="button"
            onClick={() => void save(true)}
            className="cais-editor-action mt-2 rounded border border-cais-warn/60 bg-cais-panel px-3 py-1 font-semibold"
          >
            Salvar mesmo assim
          </button>
        </div>
      )}

      {error && (
        <p role="alert" className="rounded border border-cais-danger/50 bg-cais-danger-soft px-3 py-2 text-sm text-cais-danger-ink">
          {error}
        </p>
      )}

      <div className="cais-editor-body relative overflow-hidden rounded border border-cais-line bg-cais-panel">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 overflow-hidden p-4 font-mono text-sm leading-6"
        >
          <div style={{ transform: `translate(${-scroll.left}px, ${-scroll.top}px)` }}>
            {lines.slice(firstVisible, lastVisible).map((line, offset) => {
              const index = firstVisible + offset
              const segments = highlighted[index]

              return (
                <div
                  key={index}
                  data-editor-line={index}
                  className="editor-highlight-line h-6 whitespace-pre"
                >
                  {segments ? renderSegments(segments) : line}
                </div>
              )
            })}
          </div>
        </div>
        <textarea
          ref={textareaRef}
          aria-label="Conteúdo do arquivo"
          value={value}
          readOnly={!editable}
          spellCheck={false}
          wrap="off"
          onChange={(event) => {
            setValue(event.target.value)
            setMatchIndex(0)
          }}
          onScroll={(event) => {
            setScroll({
              top: event.currentTarget.scrollTop,
              left: event.currentTarget.scrollLeft,
            })
          }}
          className="editor-input absolute inset-0 h-full w-full resize-none overflow-auto bg-transparent p-4 font-mono text-sm leading-6 whitespace-pre outline-none"
        />
      </div>
    </section>
  )
}
