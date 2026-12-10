import type { ReactNode } from 'react'

const KEYWORDS = {
  rust: [
    'as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'dyn', 'else', 'enum', 'extern',
    'false', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod', 'move', 'mut', 'pub',
    'ref', 'return', 'self', 'Self', 'static', 'struct', 'super', 'trait', 'true', 'type', 'unsafe',
    'use', 'where', 'while',
  ],
  typescript: [
    'as', 'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default', 'delete',
    'do', 'else', 'export', 'extends', 'false', 'finally', 'for', 'from', 'function', 'if', 'import',
    'in', 'instanceof', 'interface', 'let', 'new', 'null', 'of', 'return', 'static', 'super', 'switch',
    'this', 'throw', 'true', 'try', 'type', 'typeof', 'undefined', 'var', 'void', 'while',
  ],
  json: ['true', 'false', 'null'],
  css: ['important', 'media', 'supports', 'inherit', 'initial', 'unset'],
  shell: ['case', 'do', 'done', 'elif', 'else', 'esac', 'fi', 'for', 'function', 'if', 'in', 'then', 'until', 'while'],
  markdown: [],
  text: [],
}

export type Language = keyof typeof KEYWORDS

export function languageFor(path: string): Language {
  const extension = path.toLowerCase().split('.').pop() ?? ''
  if (['rs'].includes(extension)) return 'rust'
  if (['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs'].includes(extension)) return 'typescript'
  if (['json', 'jsonc'].includes(extension)) return 'json'
  if (['css'].includes(extension)) return 'css'
  if (['sh', 'bash', 'zsh'].includes(extension)) return 'shell'
  if (['md', 'markdown'].includes(extension)) return 'markdown'
  return 'text'
}

function isIdentifierStart(character: string): boolean {
  return /[A-Za-z_]/.test(character)
}

function isIdentifierPart(character: string): boolean {
  return /[A-Za-z0-9_]/.test(character)
}

function isDigit(character: string): boolean {
  return character >= '0' && character <= '9'
}

type Token = {
  start: number
  end: number
  kind: 'comment' | 'string' | 'keyword' | 'number'
}

export type HighlightSegment = {
  text: string
  kind: Token['kind'] | null
}

/**
 * Destaque linear, sem regex com backtracking. Um arquivo com muitos `/*`
 * abertos ou aspas sem fechamento não pode congelar a aba.
 */
function tokenize(code: string, language: Language): Token[] {
  const keywords = new Set(KEYWORDS[language])
  const lineComment = language === 'markdown' || language === 'json' ? null : '#'
  const slashComment = language !== 'markdown' && language !== 'json'
  const blockComment = language !== 'markdown' && language !== 'json' && language !== 'shell'
  const tokens: Token[] = []
  let index = 0

  while (index < code.length) {
    const character = code[index]

    if (blockComment && character === '/' && code[index + 1] === '*') {
      const closing = code.indexOf('*/', index + 2)
      const end = closing === -1 ? code.length : closing + 2
      tokens.push({ start: index, end, kind: 'comment' })
      index = end
      continue
    }

    if (slashComment && character === '/' && code[index + 1] === '/') {
      const newline = code.indexOf('\n', index + 2)
      const end = newline === -1 ? code.length : newline
      tokens.push({ start: index, end, kind: 'comment' })
      index = end
      continue
    }

    if (lineComment && character === lineComment) {
      const newline = code.indexOf('\n', index + 1)
      const end = newline === -1 ? code.length : newline
      tokens.push({ start: index, end, kind: 'comment' })
      index = end
      continue
    }

    if (character === '"' || character === "'" || character === '`') {
      let cursor = index + 1
      while (cursor < code.length) {
        const current = code[cursor]
        if (current === '\\') {
          cursor += 2
          continue
        }
        if (current === character) {
          cursor += 1
          break
        }
        if (character !== '`' && current === '\n') {
          break
        }
        cursor += 1
      }
      const end = Math.min(cursor, code.length)
      tokens.push({ start: index, end, kind: 'string' })
      index = end
      continue
    }

    if (isDigit(character)) {
      let cursor = index + 1
      while (cursor < code.length && (isDigit(code[cursor]) || code[cursor] === '.')) {
        cursor += 1
      }
      tokens.push({ start: index, end: cursor, kind: 'number' })
      index = cursor
      continue
    }

    if (isIdentifierStart(character)) {
      let cursor = index + 1
      while (cursor < code.length && isIdentifierPart(code[cursor])) {
        cursor += 1
      }
      if (keywords.has(code.slice(index, cursor))) {
        tokens.push({ start: index, end: cursor, kind: 'keyword' })
      }
      index = cursor
      continue
    }

    index += 1
  }

  return tokens
}

export function highlight(code: string, language: Language): ReactNode[] {
  const nodes: ReactNode[] = []
  let lastIndex = 0

  tokenize(code, language).forEach((token, index) => {
    if (token.start > lastIndex) {
      nodes.push(code.slice(lastIndex, token.start))
    }

    const className =
      token.kind === 'comment'
        ? 'text-cais-ink/55 italic'
        : token.kind === 'string'
          ? 'text-cais-warn'
          : token.kind === 'keyword'
            ? 'text-cais-accent font-semibold'
            : 'text-cais-danger'
    nodes.push(
      <span key={index} className={className}>
        {code.slice(token.start, token.end)}
      </span>,
    )
    lastIndex = token.end
  })

  if (lastIndex < code.length) {
    nodes.push(code.slice(lastIndex))
  }

  return nodes
}

export function segmentClass(kind: HighlightSegment['kind']): string {
  if (kind === 'comment') return 'text-cais-ink/55 italic'
  if (kind === 'string') return 'text-cais-warn'
  if (kind === 'keyword') return 'text-cais-accent font-semibold'
  if (kind === 'number') return 'text-cais-danger'
  return ''
}

/**
 * Tokeniza o arquivo uma vez e devolve os pedaços de cada linha. A lista
 * virtualizada renderiza só as linhas visíveis sem perder comentários e
 * strings que atravessam várias linhas.
 */
export function highlightLines(code: string, language: Language): HighlightSegment[][] {
  const lines = code.split('\n')
  const starts: number[] = [0]
  for (let index = 0; index < code.length; index += 1) {
    if (code[index] === '\n') {
      starts.push(index + 1)
    }
  }

  const pieces: { start: number; end: number; kind: Token['kind'] }[][] = lines.map(() => [])
  const tokens = tokenize(code, language)
  let line = 0

  for (const token of tokens) {
    let cursor = token.start

    while (cursor < token.end) {
      while (line + 1 < starts.length && starts[line + 1] <= cursor) {
        line += 1
      }

      const lineStart = starts[line]
      const lineEnd = lineStart + lines[line].length
      const end = Math.min(token.end, lineEnd)

      if (end > cursor) {
        pieces[line].push({
          start: cursor - lineStart,
          end: end - lineStart,
          kind: token.kind,
        })
      }

      cursor = end
      if (cursor < token.end) {
        // Pula a quebra de linha que separa dois pedaços do mesmo token.
        cursor += 1
      }
    }
  }

  return lines.map((lineText, index) => {
    const segments: HighlightSegment[] = []
    let position = 0

    for (const piece of pieces[index]) {
      if (piece.start > position) {
        segments.push({ text: lineText.slice(position, piece.start), kind: null })
      }
      segments.push({ text: lineText.slice(piece.start, piece.end), kind: piece.kind })
      position = piece.end
    }

    if (position < lineText.length) {
      segments.push({ text: lineText.slice(position), kind: null })
    }

    return segments
  })
}
