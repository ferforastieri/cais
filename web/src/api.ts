export type RootInfo = {
  name: string
  read_only: boolean
}

export type Entry = {
  name: string
  kind: 'file' | 'directory' | 'symlink' | 'other'
  size: number
  modified_ms: number | null
  hidden: boolean
}

export type DirectoryPage = {
  root: string
  read_only: boolean
  path: string
  sort: string
  order: string
  entries: Entry[]
  next_cursor: string | null
}

export type TextContent = {
  path: string
  size: number
  hash: string | null
  encoding: string
  binary: boolean
  editable: boolean
  read_only: boolean
  mime: string
  content: string | null
  start_line: number
  end_line: number
  total_lines: number
  truncated: boolean
  warnings: string[]
}

export type SavedFile = {
  path: string
  size: number
  hash: string
  total_lines: number
  modified_ms: number | null
}

export type SessionInfo = {
  authenticated: boolean
  user: {
    username: string
    role: string
  }
}

export class ApiFailure extends Error {
  status: number
  code: string
  payload: Record<string, unknown>

  constructor(status: number, payload: Record<string, unknown>) {
    super(typeof payload.error === 'string' ? payload.error : 'falha na API')
    this.status = status
    this.code = typeof payload.code === 'string' ? payload.code : 'erro'
    this.payload = payload
  }
}

let csrfToken: string | null = null

export function resetCsrf(): void {
  csrfToken = null
}

export async function ensureCsrf(): Promise<string> {
  const response = await fetch('/api/auth/csrf')
  if (!response.ok) {
    throw new ApiFailure(response.status, { error: 'não foi possível obter o token CSRF' })
  }

  const payload = (await response.json()) as { csrf_token?: string }
  if (!payload.csrf_token) {
    throw new ApiFailure(500, { error: 'resposta CSRF inválida' })
  }

  csrfToken = payload.csrf_token
  return csrfToken
}

async function request(path: string, init: RequestInit = {}): Promise<Response> {
  const method = (init.method ?? 'GET').toUpperCase()
  const headers = new Headers(init.headers)

  if (method !== 'GET' && method !== 'HEAD') {
    headers.set('x-csrf-token', await (csrfToken ?? ensureCsrf()))
  }

  const response = await fetch(path, { ...init, headers })
  if (response.status !== 403 || method === 'GET' || method === 'HEAD') {
    return response
  }

  let code = ''
  try {
    const payload = (await response.clone().json()) as { code?: string }
    code = payload.code ?? ''
  } catch {
    code = ''
  }
  if (code !== 'csrf_invalido') {
    return response
  }

  headers.set('x-csrf-token', await ensureCsrf())
  return fetch(path, { ...init, headers })
}

export async function getJson<T>(path: string): Promise<T> {
  const response = await request(path)
  if (!response.ok) {
    throw await toFailure(response)
  }
  return (await response.json()) as T
}

export async function sendJson<T>(path: string, method: string, body?: unknown): Promise<T> {
  const response = await request(path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!response.ok) {
    throw await toFailure(response)
  }
  return (await response.json()) as T
}

export async function logout(): Promise<void> {
  const response = await request('/api/auth/logout', { method: 'POST' })
  if (!response.ok) {
    throw await toFailure(response)
  }
  resetCsrf()
}

export async function saveText(
  root: string,
  path: string,
  ifMatch: string,
  content: string,
  allowPartial = false,
): Promise<SavedFile> {
  const query = new URLSearchParams({ path })
  if (allowPartial) {
    query.set('allow_partial', '1')
  }
  const response = await request(`/api/roots/${encodeURIComponent(root)}/file?${query.toString()}`, {
    method: 'PUT',
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'if-match': ifMatch,
    },
    body: content,
  })
  if (!response.ok) {
    throw await toFailure(response)
  }
  return (await response.json()) as SavedFile
}

export async function toFailure(response: Response): Promise<ApiFailure> {
  let payload: Record<string, unknown> = {}
  try {
    payload = (await response.json()) as Record<string, unknown>
  } catch {
    payload = { error: `falha HTTP ${response.status}` }
  }
  return new ApiFailure(response.status, payload)
}

export function entriesUrl(root: string, path: string, cursor?: string | null): string {
  const query = new URLSearchParams({ path, limit: '200' })
  if (cursor) {
    query.set('cursor', cursor)
  }
  return `/api/roots/${encodeURIComponent(root)}/entries?${query.toString()}`
}

export function fileUrl(root: string, path: string): string {
  return `/api/roots/${encodeURIComponent(root)}/file?${new URLSearchParams({ path, full: '1' }).toString()}`
}

/** Metadados baratos: uma linha e um byte, sem hash de arquivo inteiro. */
export function fileProbeUrl(root: string, path: string): string {
  return `/api/roots/${encodeURIComponent(root)}/file?${new URLSearchParams({
    path,
    start_line: '1',
    max_lines: '1',
    max_bytes: '1',
  }).toString()}`
}

export function fileWindowUrl(
  root: string,
  path: string,
  startLine: number,
  maxLines: number,
): string {
  return `/api/roots/${encodeURIComponent(root)}/file?${new URLSearchParams({
    path,
    start_line: String(startLine),
    max_lines: String(maxLines),
    max_bytes: '4194304',
  }).toString()}`
}

export function rawUrl(root: string, path: string): string {
  return `/api/roots/${encodeURIComponent(root)}/raw?${new URLSearchParams({ path }).toString()}`
}

export function isMediaFile(name: string): boolean {
  const extension = name.toLowerCase().split('.').pop() ?? ''
  return [
    'png',
    'jpg',
    'jpeg',
    'gif',
    'webp',
    'avif',
    'pdf',
    'mp3',
    'wav',
    'ogg',
    'm4a',
    'mp4',
    'webm',
  ].includes(extension)
}

export function mediaKind(mime: string, name: string): 'image' | 'pdf' | 'audio' | 'video' | 'other' {
  if (mime.startsWith('image/') || /\.(png|jpe?g|gif|webp|avif)$/i.test(name)) {
    return 'image'
  }
  if (mime === 'application/pdf' || name.toLowerCase().endsWith('.pdf')) {
    return 'pdf'
  }
  if (mime.startsWith('audio/') || /\.(mp3|wav|ogg|m4a)$/i.test(name)) {
    return 'audio'
  }
  if (mime.startsWith('video/') || /\.(mp4|webm|ogv)$/i.test(name)) {
    return 'video'
  }
  return 'other'
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KiB`
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}
