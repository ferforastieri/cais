import type { Entry } from './api'
import { mediaKind } from './api'

export function joinPath(base: string, name: string): string {
  return base ? `${base}/${name}` : name
}

export function parentPath(path: string): string {
  const clean = path.replace(/\/+$/, '')
  const index = clean.lastIndexOf('/')
  return index <= 0 ? '' : clean.slice(0, index)
}

export function safeDisplayName(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '')
    .trim() || '—'
}

export function displayEntryName(entry: Pick<Entry, 'name' | 'display_name'>): string {
  return safeDisplayName(entry.display_name || entry.name)
}

export function isTextLike(name: string): boolean {
  if (/\.(md|markdown|txt|text|log|csv|tsv|json|jsonc|ya?ml|toml|ini|conf|cfg|env|xml|html?|css|scss|less|jsx?|tsx?|mjs|cjs|rs|go|py|rb|php|java|kt|kts|swift|c|h|cc|cpp|hpp|cs|sh|bash|zsh|fish|sql|graphql|gql|lua|pl|r|dart|vue|svelte|dockerfile|makefile|gitignore|editorconfig|lock)$/i.test(name)) {
    return true
  }
  return !/\.[a-z0-9]{1,8}$/i.test(name)
}

export function isLargeText(file: { size: number; total_lines: number }): boolean {
  return file.total_lines > 2000 || file.size > 256 * 1024
}

export function kindLabel(name: string): string {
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
      if (/\.docx$/i.test(name)) return 'Word'
      if (/\.svg$/i.test(name)) return 'Vetor'
      return isTextLike(name) ? 'Texto' : 'Arquivo'
  }
}

export function iconForEntry(entry: Pick<Entry, 'name' | 'kind'>): keyof typeof import('@expo/vector-icons').Ionicons.glyphMap {
  if (entry.kind === 'directory') return 'folder-outline'
  if (entry.kind === 'symlink') return 'link-outline'
  switch (mediaKind('', entry.name)) {
    case 'image':
      return 'image-outline'
    case 'video':
      return 'videocam-outline'
    case 'audio':
      return 'musical-notes-outline'
    case 'pdf':
      return 'document-text-outline'
    default:
      if (/\.(xlsx?|ods|csv)$/i.test(entry.name)) return 'grid-outline'
      if (/\.docx$/i.test(entry.name)) return 'document-text-outline'
      if (/\.(zip|rar|7z|tar|gz|bz2|xz)$/i.test(entry.name)) return 'archive-outline'
      if (isTextLike(entry.name)) return 'document-outline'
      return 'document-attach-outline'
  }
}

export function formatDate(ms: number | null | undefined): string {
  if (!ms) return '—'
  return new Date(ms).toLocaleString('pt-BR', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return '?'
  const first = parts[0]?.[0] ?? ''
  const last = parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? '') : ''
  return (first + last).toUpperCase()
}
