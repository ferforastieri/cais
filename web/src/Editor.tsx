import { useMemo, useRef, useState } from 'react'

import { ApiFailure, saveText, type SavedFile, type TextContent } from './api'
import { highlight, languageFor } from './highlight'

type EditorProps = {
  root: string
  file: TextContent
  onSaved: (saved: SavedFile) => void
  onReload: () => void
}

type Match = {
  start: number
  end: number
}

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

export function Editor({ root, file, onSaved, onReload }: EditorProps) {
  const initial = file.content ?? ''
  const [value, setValue] = useState(initial)
  const [original, setOriginal] = useState(initial)
  const [hash, setHash] = useState(file.hash ?? '')
  const [search, setSearch] = useState('')
  const [matchIndex, setMatchIndex] = useState(0)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [conflictHash, setConflictHash] = useState<string | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const highlightRef = useRef<HTMLPreElement>(null)

  const language = languageFor(file.path)
  const dirty = value !== original
  const editable = file.editable && !file.truncated
  const matches = useMemo(() => findMatches(value, search), [value, search])
  const tokens = useMemo(() => highlight(value, language), [value, language])

  function syncScroll(): void {
    const textarea = textareaRef.current
    const highlightBox = highlightRef.current
    if (textarea && highlightBox) {
      highlightBox.scrollTop = textarea.scrollTop
      highlightBox.scrollLeft = textarea.scrollLeft
    }
  }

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
      textarea.scrollTop = Math.max(0, (line - 3) * 24)
      syncScroll()
    }
  }

  async function save(): Promise<void> {
    if (!editable || !dirty || saving) {
      return
    }

    setSaving(true)
    setError(null)
    setConflictHash(null)

    try {
      const saved = await saveText(root, file.path, hash, value)
      setOriginal(value)
      setHash(saved.hash)
      onSaved(saved)
    } catch (failure) {
      if (failure instanceof ApiFailure && failure.status === 409) {
        const current = failure.payload.current_hash
        setConflictHash(typeof current === 'string' ? current : null)
      } else {
        setError(failure instanceof Error ? failure.message : 'falha ao salvar')
      }
    } finally {
      setSaving(false)
    }
  }

  function discard(): void {
    setValue(original)
    setError(null)
    setConflictHash(null)
  }

  return (
    <section aria-label={`Editor de ${file.path}`} className="flex min-h-0 flex-col gap-3">
      <header className="flex flex-wrap items-center gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="truncate font-mono text-sm font-semibold text-cais-ink">{file.path}</h2>
          <p className="mt-0.5 text-xs text-cais-ink/65">
            {language} · {file.encoding} · {file.total_lines} linhas · {hash}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {dirty && (
            <span
              role="status"
              className="rounded border border-[#b06a24] bg-[#f7e5cf] px-2 py-1 text-xs font-semibold text-[#6d3d0d]"
            >
              Alterações não salvas
            </span>
          )}
          <button
            type="button"
            onClick={discard}
            disabled={!dirty || saving}
            className="rounded border border-cais-line bg-cais-panel px-3 py-2 text-sm font-medium disabled:opacity-45"
          >
            Descartar
          </button>
          <button
            type="button"
            onClick={() => void save()}
            disabled={!editable || !dirty || saving}
            className="rounded bg-cais-accent px-4 py-2 text-sm font-semibold text-white disabled:opacity-45"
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
        <ul className="space-y-1 rounded border border-[#d7b56b] bg-[#fbf2db] px-3 py-2 text-sm text-[#5b4615]">
          {file.warnings.map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
      )}

      <div className="flex flex-wrap items-end gap-3">
        <label className="flex min-w-64 flex-1 flex-col gap-1 text-xs font-semibold text-cais-ink/75">
          Buscar no arquivo
          <input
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
            className="rounded border border-cais-line bg-cais-panel px-3 py-2 font-normal text-cais-ink"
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
            className="rounded border border-cais-line px-2 py-1 text-xs disabled:opacity-45"
          >
            Anterior
          </button>
          <button
            type="button"
            onClick={() => moveToMatch(matchIndex + 1)}
            disabled={matches.length === 0}
            className="rounded border border-cais-line px-2 py-1 text-xs disabled:opacity-45"
          >
            Próximo
          </button>
        </div>
      </div>

      {conflictHash && (
        <div className="rounded border border-[#b4453b] bg-[#f8e2df] px-3 py-2 text-sm text-[#6d211b]">
          <p className="font-semibold">O arquivo mudou fora do editor.</p>
          <p className="mt-1 break-all font-mono text-xs">hash atual: {conflictHash}</p>
          <button
            type="button"
            onClick={onReload}
            className="mt-2 rounded border border-[#b4453b] bg-cais-panel px-3 py-1 font-semibold"
          >
            Recarregar arquivo
          </button>
        </div>
      )}

      {error && (
        <p role="alert" className="rounded border border-[#b4453b] bg-[#f8e2df] px-3 py-2 text-sm text-[#6d211b]">
          {error}
        </p>
      )}

      <div className="relative h-[30rem] overflow-hidden rounded border border-cais-line bg-cais-panel">
        <pre
          ref={highlightRef}
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 m-0 overflow-auto p-4 font-mono text-sm leading-6 whitespace-pre"
        >
          <code>{tokens}</code>
        </pre>
        <textarea
          ref={textareaRef}
          aria-label="Conteúdo do arquivo"
          value={value}
          readOnly={!editable}
          spellCheck={false}
          wrap="off"
          onChange={(event) => setValue(event.target.value)}
          onScroll={syncScroll}
          className="editor-input absolute inset-0 h-full w-full resize-none overflow-auto bg-transparent p-4 font-mono text-sm leading-6 whitespace-pre outline-none"
        />
      </div>
    </section>
  )
}
