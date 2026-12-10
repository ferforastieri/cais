import { useEffect, useMemo, useRef, useState } from 'react'

import { fileWindowUrl, formatSize, rawUrl, type TextContent } from './api'
import { safeDisplayName } from './display'
import { EDITOR_MAX_BYTES, EDITOR_MAX_LINES, READER_WINDOW_LINES } from './limits'

type TextViewerProps = {
  root: string
  file: TextContent
}

const LINE_HEIGHT = 24
const PADDING = 16
const OVERSCAN = 6

function linesFromContent(content: string): string[] {
  const lines = content.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop()
  }
  return lines
}

export function TextViewer({ root, file }: TextViewerProps) {
  const loading = useRef(new Set<number>())
  const [windows, setWindows] = useState<Map<number, string[]>>(new Map())
  const [scrollTop, setScrollTop] = useState(0)
  const [failure, setFailure] = useState<string | null>(null)

  const total = Math.max(0, file.total_lines)
  const encodingWarnings = file.warnings.filter(
    (warning) =>
      !warning.startsWith('trecho limitado') && !warning.startsWith('arquivo truncado'),
  )
  const firstVisible = Math.max(0, Math.floor((scrollTop - PADDING) / LINE_HEIGHT))
  const lastVisible = Math.min(
    total,
    firstVisible + Math.ceil(560 / LINE_HEIGHT) + OVERSCAN * 2,
  )
  const firstLine = Math.max(0, firstVisible - OVERSCAN)
  const lastLine = Math.min(total, lastVisible + OVERSCAN)

  useEffect(() => {
    if (total === 0) {
      return
    }

    const starts = new Set<number>()
    const begin = Math.floor(firstLine / READER_WINDOW_LINES) * READER_WINDOW_LINES
    const end = Math.floor(Math.max(firstLine, lastLine - 1) / READER_WINDOW_LINES) * READER_WINDOW_LINES

    for (let start = begin; start <= end; start += READER_WINDOW_LINES) {
      starts.add(start)
    }

    for (const start of starts) {
      if (windows.has(start) || loading.current.has(start)) {
        continue
      }

      loading.current.add(start)
      const path = file.path
      fetch(fileWindowUrl(root, path, start + 1, READER_WINDOW_LINES))
        .then(async (response) => {
          if (!response.ok) {
            throw new Error(`falha HTTP ${response.status}`)
          }
          return (await response.json()) as TextContent
        })
        .then((payload) => {
          setWindows((previous) =>
            new Map(previous).set(start, linesFromContent(payload.content ?? '')),
          )
        })
        .catch((error: unknown) => {
          setFailure(error instanceof Error ? error.message : 'falha ao carregar o trecho')
        })
        .finally(() => {
          loading.current.delete(start)
        })
    }
  }, [firstLine, lastLine, root, file.path, windows, total])

  const rows = useMemo(() => {
    const result: { index: number; text: string | null }[] = []
    for (let index = firstLine; index < lastLine; index += 1) {
      const start = Math.floor(index / READER_WINDOW_LINES) * READER_WINDOW_LINES
      const window = windows.get(start)
      result.push({ index, text: window ? (window[index - start] ?? '') : null })
    }
    return result
  }, [firstLine, lastLine, windows])

  return (
    <section aria-label={`Leitura de ${safeDisplayName(file.path)}`} className="flex min-h-0 flex-col gap-3">
      <header className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="truncate font-mono text-sm font-semibold text-cais-ink">
            {safeDisplayName(file.path)}
          </h2>
          <p className="mt-0.5 text-xs text-cais-ink/65">
            {file.encoding} · {total.toLocaleString('pt-BR')} linhas · {formatSize(file.size)}
          </p>
        </div>
        <a
          href={rawUrl(root, file.path)}
          download={file.path.split('/').pop() ?? file.path}
          className="rounded border border-cais-line bg-cais-panel px-3 py-1.5 text-sm font-medium"
        >
          Baixar
        </a>
        {file.read_only && (
          <span className="rounded border border-cais-line px-2 py-0.5 text-xs text-cais-ink/70">
            somente leitura
          </span>
        )}
      </header>

      <p className="rounded border border-cais-warn/50 bg-cais-warn-soft px-3 py-2 text-sm text-cais-warn-ink">
        Arquivo grande: aberto em leitura simples para não travar a aba. A edição fica disponível
        até {EDITOR_MAX_LINES.toLocaleString('pt-BR')} linhas ou {formatSize(EDITOR_MAX_BYTES)}.
      </p>

      {encodingWarnings.length > 0 && (
        <ul className="space-y-1 rounded border border-cais-warn/50 bg-cais-warn-soft px-3 py-2 text-sm text-cais-warn-ink">
          {encodingWarnings.map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
      )}

      {failure && (
        <p role="alert" className="rounded border border-cais-danger/50 bg-cais-danger-soft px-3 py-2 text-sm text-cais-danger-ink">
          {failure}
        </p>
      )}

      <div
        aria-label="Conteúdo do arquivo"
        role="region"
        className="h-[35rem] overflow-auto rounded border border-cais-line bg-cais-panel"
        onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
      >
        <div style={{ height: total * LINE_HEIGHT + PADDING * 2, position: 'relative' }}>
          {rows.map((row) => (
            <div
              key={row.index}
              data-reader-line={row.index}
              className="absolute whitespace-pre font-mono text-sm leading-6"
              style={{
                top: PADDING + row.index * LINE_HEIGHT,
                left: PADDING,
                color: row.text === null ? 'transparent' : undefined,
              }}
            >
              {row.text ?? ' '}
            </div>
          ))}
        </div>
      </div>
    </section>
  )
}
