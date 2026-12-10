import { formatSize, type Entry } from './api'
import { safeDisplayName } from './display'

export function displayEntryName(entry: Entry): string {
  return safeDisplayName(entry.display_name ?? entry.name)
}

export function entryKindLabel(entry: Entry): string {
  switch (entry.kind) {
    case 'directory':
      return 'pasta'
    case 'symlink':
      return 'link'
    case 'other':
      return 'outro'
    default:
      return 'arquivo'
  }
}

export function entryAriaLabel(entry: Entry): string {
  const size = entry.kind === 'directory' ? '' : `, ${formatSize(entry.size)}`
  return `${displayEntryName(entry)}, ${entryKindLabel(entry)}${size}${entry.hidden ? ', oculto' : ''}`
}

export function entryMeta(entry: Entry): string {
  return entry.kind === 'directory' ? 'pasta' : formatSize(entry.size)
}
