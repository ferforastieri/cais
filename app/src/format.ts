export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  const rounded = value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)
  return `${rounded} ${units[unit]}`
}

export function formatRelative(ms: number, now = Date.now()): string {
  if (!ms) return 'nunca'
  const diff = Math.max(0, now - ms)
  const seconds = Math.floor(diff / 1000)
  if (seconds < 45) return 'agora'
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `há ${minutes} min`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `há ${hours} h`
  const days = Math.floor(hours / 24)
  if (days < 30) return `há ${days} d`
  return new Date(ms).toLocaleDateString('pt-BR')
}

export function sanitizeName(raw: string, fallback = 'arquivo'): string {
  const base = raw.split(/[\\/]/).pop() ?? ''
  const cleaned = Array.from(base)
    .filter((character) => character.charCodeAt(0) >= 32 && character !== '\u0000')
    .join('')
    .trim()
    .replace(/^\.+|\.+$/g, '')
  if (!cleaned) return fallback
  return Array.from(cleaned).slice(0, 180).join('')
}

export function platformLabel(platform: string): string {
  if (platform === 'android') return 'Android'
  if (platform === 'ios') return 'iOS'
  if (platform === 'web') return 'Web'
  return platform || 'Aparelho'
}
