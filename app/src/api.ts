import { fetch as expoFetch } from 'expo/fetch'
import { Platform } from 'react-native'

export type Device = {
  id: string
  name: string
  platform: 'android' | 'ios' | 'web' | string
  app_version: string | null
  push_enabled: boolean
  current: boolean
  created_at_ms: number
  last_seen_ms: number
}

export type TransferStatus = 'uploading' | 'ready' | 'received' | 'canceled' | 'expired'

export type Transfer = {
  id: string
  role: 'sent' | 'received' | string
  sender_device_id: string
  sender_name: string
  target_device_id: string
  target_name: string
  file_name: string
  mime_type: string
  size: number
  offset: number
  status: TransferStatus | string
  created_at_ms: number
  updated_at_ms: number
  expires_at_ms: number
  completed_at_ms: number | null
  received_at_ms: number | null
}

export type AuthConfig = {
  serverUrl: string
  token: string
  deviceId: string
  deviceName: string
  username: string
}

export type RootInfo = { name: string; read_only: boolean }
export type RootSetting = { name: string; path: string; read_only: boolean }

export type Entry = {
  name: string
  display_name?: string
  unsafe_name?: boolean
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

export type SearchMatch = { line: number; text: string }
export type SearchItem = {
  path: string
  name: string
  display_name: string
  unsafe_name: boolean
  kind: Entry['kind']
  size: number
  modified_ms: number | null
  matches: SearchMatch[]
  matches_truncated: boolean
}

export const TRUNCATE_REASONS = [
  'tempo',
  'limite',
  'entradas',
  'profundidade',
  'arquivo_grande',
  'permissao',
  'cancelada',
] as const
export type TruncateReason = (typeof TRUNCATE_REASONS)[number]

export function parseTruncateReason(value: unknown): TruncateReason | null {
  return typeof value === 'string' && (TRUNCATE_REASONS as readonly string[]).includes(value)
    ? (value as TruncateReason)
    : null
}

export type SearchPage = {
  root: string
  mode: 'name' | 'content'
  query: string
  path: string
  items: SearchItem[]
  next_cursor: string | null
  truncated: boolean
  reason: TruncateReason | null
  cancelled: boolean
  elapsed_ms: number
  stats: {
    entries: number
    files_read: number
    skipped_binary: number
    files_capped: number
    skipped_ignored: number
    skipped_mounts: number
    skipped_symlinks: number
    skipped_depth: number
    skipped_errors: number
    skipped_permissions?: number
    skipped_hardlinks?: number
    skipped_dir_entries?: number
  }
}

export type UpdateStatus = {
  enabled: boolean
  current_version: string
  last_check_ms: number
  last_attempt_ms: number
  last_apply_ms: number
  last_error_ms: number
  last_status: string
  available_version: string | null
  last_error: string | null
}

export type McpToken = {
  id: string
  name: string
  roots: string[]
  operations: string[]
  denied_globs: string[]
  max_bytes: number
  rate_per_minute: number
  created_at_ms: number
  expires_at_ms: number
  last_used_ms: number | null
  revoked_at_ms: number | null
  active: boolean
}
export type CreatedMcpToken = { token: string; info: McpToken }
export type McpAuditItem = {
  id: number
  token_id: string
  token_name: string
  tool: string
  root_name: string
  path: string
  size_bytes: number
  result: 'ok' | 'negado' | 'erro' | string
  error_code: string | null
  duration_ms: number
  origin: string
  created_at_ms: number
}
export type NewMcpToken = {
  name: string
  roots: string[]
  operations: string[]
  denied_globs: string[]
  expires_hours: number
  max_bytes: number
  rate_per_minute: number
}

export type EntryInfo = {
  path: string
  name: string
  kind: 'file' | 'directory' | 'symlink' | 'other'
  size: number
  modified_ms: number | null
}
export type TrashItem = {
  id: string
  root: string
  path: string
  kind: string
  size: number
  mode: number
  deleted_at_ms: number
  expires_at_ms: number
  deleted_by: string
}
export type TrashResponse = { items: TrashItem[]; next_cursor: string | null }
export type EmptyTrashResult = { removed: number; failed: number; bytes: number }
export type UploadStatus = {
  upload_id: string
  root: string
  path: string
  size: number
  offset: number
  expires_at_ms: number
}
export type OverwritePolicy = 'refuse' | 'rename' | 'overwrite'

export const UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024

export type ChatConfig = {
  harness_url: string
  last_error: string | null
  updated_at_ms: number
}
export type AgentJob = {
  phase: 'idle' | 'working' | 'error' | string
  operation: 'harness' | 'mcp' | null
  message: string | null
  updated_at_ms: number
}
export type AgentStatus = AgentJob & {
  harness_url: string
  harness_installed: boolean
  harness_running: boolean
  configured: boolean
  mcp_installed: boolean
  mcp_configured: boolean
  authenticated: boolean
}
export type AgentAuthPrompt = {
  type: 'text' | 'select' | string
  key: string
  message: string
  placeholder?: string
  options?: Array<{ label: string; value: string; hint?: string }>
  when?: { key: string; op: 'eq' | 'neq' | string; value: string }
}
export type AgentAuthMethod = {
  type: 'oauth' | 'api' | string
  label: string
  prompts?: AgentAuthPrompt[]
}
export type AgentAuthState = {
  authenticated: boolean
  credentials: string[]
  methods: Record<string, AgentAuthMethod[]>
}
export type AgentOAuthStart = {
  url: string
  method: 'auto' | 'code' | string
  instructions: string
} | null
export type ChatAttachmentMeta = {
  name: string
  mime: string
  size: number
}
export type ChatAttachmentInput = {
  name: string
  mime: string
  data: string
}
export type ChatModel = {
  id: string
  provider_id: string
  name: string
}
export type PickedChatImage = {
  name: string
  mime: string
  size: number
  data: string
  previewUri: string
}
export type ChatModelsResponse = {
  models: ChatModel[]
  selected: ChatModel | null
}
export type ChatMessage = {
  id: number
  session_id: string
  role: 'user' | 'assistant' | 'tool' | 'permission' | 'error' | 'system' | string
  content: string
  created_at_ms: number
  attachments?: ChatAttachmentMeta[]
}
export type ChatSession = {
  id: string
  root: string
  path: string
  title: string
  active: boolean
  last_seq: number
}
export type ChatSessionResponse = {
  session: ChatSession | null
  messages: ChatMessage[]
  has_more: boolean
}
export type ChatTestResult = { ok: boolean; error: string | null }

export type DeviceLoginResult = {
  token: string
  device: Device
  user: { username: string; role: string }
}

export class ApiFailure extends Error {
  status: number
  code: string
  payload: Record<string, unknown>
  offset?: number

  constructor(status: number, payload: Record<string, unknown>) {
    super(typeof payload.error === 'string' ? payload.error : 'falha na API')
    this.name = 'ApiFailure'
    this.status = status
    this.code = typeof payload.code === 'string' ? payload.code : 'erro'
    this.payload = payload
    this.offset = typeof payload.offset === 'number' ? payload.offset : undefined
  }
}

export function friendlyError(error: unknown, fallback: string): string {
  if (error instanceof ApiFailure) return error.message
  if (error instanceof TypeError) return 'sem conexão com o servidor; verifique a rede'
  if (error instanceof Error && error.message) return error.message
  return fallback
}

let apiAuth: { serverUrl: string; token: string } | null = null
let onNetworkError: (() => void) | null = null

export function configureApi(config: { serverUrl: string; token: string } | null): void {
  apiAuth = config ? { serverUrl: config.serverUrl.replace(/\/+$/, ''), token: config.token } : null
}

export function setNetworkErrorHandler(handler: (() => void) | null): void {
  onNetworkError = handler
}

export function apiUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) return path
  if (!apiAuth?.serverUrl) return path
  return `${apiAuth.serverUrl}${path}`
}

export function apiBase(): string {
  return apiAuth?.serverUrl ?? ''
}

export function authHeaders(): Record<string, string> {
  return apiAuth?.token ? { Authorization: `Bearer ${apiAuth.token}` } : {}
}

export function normalizeServerUrl(raw: string): string {
  let value = raw.trim()
  if (!value) {
    if (Platform.OS === 'web' && typeof window !== 'undefined' && window.location?.origin) {
      return window.location.origin.replace(/\/+$/, '')
    }
    throw new ApiFailure(0, { error: 'Informe o endereço do servidor Cais.' })
  }
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value)) {
    value = `https://${value}`
  }
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new ApiFailure(0, { error: 'Endereço do servidor inválido.' })
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new ApiFailure(0, { error: 'Use um endereço http:// ou https://.' })
  }
  const host = parsed.hostname.toLowerCase()
  const loopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1'
  const sameWebOrigin =
    Platform.OS === 'web' && typeof window !== 'undefined' && window.location?.origin === parsed.origin
  if (parsed.protocol === 'http:' && !loopback && !sameWebOrigin) {
    throw new ApiFailure(0, { error: 'Use HTTPS. HTTP só é aceito em localhost ou na mesma origem para testes.' })
  }
  return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, '')}`
}

export function defaultServerUrl(): string {
  if (Platform.OS === 'web' && typeof window !== 'undefined' && window.location?.origin) {
    return window.location.origin
  }
  return ''
}

async function rawFetch(
  url: string,
  init: RequestInit,
): Promise<Response> {
  try {
    return await expoFetch(url, init)
  } catch (error) {
    onNetworkError?.()
    throw error
  }
}

async function requestAt(
  base: string,
  path: string,
  init: RequestInit = {},
  token?: string,
): Promise<Response> {
  const headers = new Headers(init.headers as HeadersInit | undefined)
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const url = `${base.replace(/\/+$/, '')}${path.startsWith('/') ? path : `/${path}`}`
  return rawFetch(url, { ...init, headers })
}

async function request(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers as HeadersInit | undefined)
  if (apiAuth?.token) headers.set('Authorization', `Bearer ${apiAuth.token}`)
  const url = apiUrl(path)
  return rawFetch(url, { ...init, headers })
}

export async function toFailure(response: Response): Promise<ApiFailure> {
  let payload: Record<string, unknown> = {}
  try {
    payload = (await response.json()) as Record<string, unknown>
  } catch {
    payload = {
      error:
        response.status >= 500
          ? 'O servidor não conseguiu concluir agora. Tente novamente.'
          : 'Não foi possível concluir a ação.',
    }
  }
  return new ApiFailure(response.status, payload)
}

export async function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const response = await request(path, { signal })
  if (!response.ok) throw await toFailure(response)
  return (await response.json()) as T
}

export async function sendJson<T>(
  path: string,
  method: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const response = await request(path, {
    method,
    signal,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!response.ok) throw await toFailure(response)
  if (response.status === 204) return undefined as T
  return (await response.json()) as T
}

export async function deviceLogin(input: {
  serverUrl: string
  username: string
  password: string
  deviceId?: string
  name: string
  platform: string
  appVersion: string
  pushToken?: string
}): Promise<DeviceLoginResult> {
  const serverUrl = normalizeServerUrl(input.serverUrl)
  const response = await rawFetch(`${serverUrl}/api/auth/device-login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      username: input.username,
      password: input.password,
      device_id: input.deviceId,
      name: input.name,
      platform: input.platform,
      app_version: input.appVersion,
      push_token: input.pushToken,
    }),
  })
  if (!response.ok) throw await toFailure(response)
  return (await response.json()) as DeviceLoginResult
}

export async function checkHealth(serverUrl: string): Promise<{ version: string }> {
  const base = normalizeServerUrl(serverUrl)
  try {
    const response = await expoFetch(`${base}/health`, { headers: { Accept: 'application/json' } })
    if (!response.ok) throw new ApiFailure(response.status, { error: 'O servidor não respondeu como esperado.' })
    return (await response.json()) as { version: string }
  } catch (error) {
    if (error instanceof ApiFailure) throw error
    throw new ApiFailure(0, { error: 'Não foi possível alcançar o servidor Cais nesse endereço.' })
  }
}

export async function logout(): Promise<void> {
  const response = await request('/api/auth/logout', { method: 'POST' })
  if (!response.ok) throw await toFailure(response)
}

export async function saveText(
  root: string,
  path: string,
  ifMatch: string,
  content: string,
  allowPartial = false,
): Promise<SavedFile> {
  const query = new URLSearchParams({ path })
  if (allowPartial) query.set('allow_partial', '1')
  const response = await request(`/api/roots/${encodeURIComponent(root)}/file?${query.toString()}`, {
    method: 'PUT',
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'if-match': ifMatch,
    },
    body: content,
  })
  if (!response.ok) throw await toFailure(response)
  return (await response.json()) as SavedFile
}

export function entriesUrl(root: string, path: string, cursor?: string | null): string {
  const query = new URLSearchParams({ path, limit: '500' })
  if (cursor) query.set('cursor', cursor)
  return `/api/roots/${encodeURIComponent(root)}/entries?${query.toString()}`
}

export type SearchOptions = {
  query: string
  mode: 'name' | 'content'
  path: string
  cursor?: string | null
  searchId: string
  generation: number
  limit?: number
}

export function searchUrl(root: string, options: SearchOptions): string {
  const query = new URLSearchParams({
    q: options.query,
    mode: options.mode,
    path: options.path,
    limit: String(options.limit ?? 50),
    search_id: options.searchId,
    generation: String(options.generation),
  })
  if (options.cursor) query.set('cursor', options.cursor)
  return `/api/roots/${encodeURIComponent(root)}/search?${query.toString()}`
}

export async function searchFiles(
  root: string,
  options: SearchOptions,
  signal?: AbortSignal,
): Promise<SearchPage> {
  const response = await request(searchUrl(root, options), { signal })
  if (!response.ok) throw await toFailure(response)
  const page = (await response.json()) as SearchPage
  return { ...page, reason: parseTruncateReason(page.reason) }
}

export async function cancelSearch(searchId: string): Promise<void> {
  const response = await request(`/api/search/${encodeURIComponent(searchId)}`, { method: 'DELETE' })
  if (!response.ok && response.status !== 409) throw await toFailure(response)
}

export function fileUrl(root: string, path: string): string {
  return `/api/roots/${encodeURIComponent(root)}/file?${new URLSearchParams({ path, full: '1' }).toString()}`
}

export function fileProbeUrl(root: string, path: string): string {
  return `/api/roots/${encodeURIComponent(root)}/file?${new URLSearchParams({
    path,
    start_line: '1',
    max_lines: '1',
    max_bytes: '1',
  }).toString()}`
}

export function fileWindowUrl(root: string, path: string, startLine: number, maxLines: number): string {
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
    'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'pdf', 'mp3', 'wav', 'ogg', 'm4a', 'mp4', 'webm',
  ].includes(extension)
}

export function mediaKind(mime: string, name: string): 'image' | 'pdf' | 'audio' | 'video' | 'other' {
  if (mime.startsWith('image/') || /\.(png|jpe?g|gif|webp|avif|bmp|tiff?|heic|heif|svg)$/i.test(name)) return 'image'
  if (mime === 'application/pdf' || name.toLowerCase().endsWith('.pdf')) return 'pdf'
  if (mime.startsWith('audio/') || /\.(mp3|wav|ogg|m4a|aac|flac|opus|oga)$/i.test(name)) return 'audio'
  if (mime.startsWith('video/') || /\.(mp4|webm|ogv|mov|m4v|mkv)$/i.test(name)) return 'video'
  return 'other'
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

export async function createDirectory(
  root: string,
  path: string,
  onConflict: OverwritePolicy,
): Promise<EntryInfo> {
  return sendJson<EntryInfo>(`/api/roots/${encodeURIComponent(root)}/directories`, 'POST', {
    path,
    on_conflict: onConflict,
  })
}

export async function renameEntry(
  root: string,
  path: string,
  newName: string,
  onConflict: OverwritePolicy,
): Promise<EntryInfo> {
  return sendJson<EntryInfo>(`/api/roots/${encodeURIComponent(root)}/rename`, 'POST', {
    path,
    new_name: newName,
    on_conflict: onConflict,
  })
}

export async function copyEntry(
  root: string,
  path: string,
  targetRoot: string,
  targetPath: string,
  onConflict: OverwritePolicy,
): Promise<EntryInfo> {
  return sendJson<EntryInfo>(`/api/roots/${encodeURIComponent(root)}/copy`, 'POST', {
    path,
    target_root: targetRoot,
    target_path: targetPath,
    on_conflict: onConflict,
  })
}

export async function moveEntry(
  root: string,
  path: string,
  targetRoot: string,
  targetPath: string,
  onConflict: OverwritePolicy,
): Promise<EntryInfo> {
  return sendJson<EntryInfo>(`/api/roots/${encodeURIComponent(root)}/move`, 'POST', {
    path,
    target_root: targetRoot,
    target_path: targetPath,
    on_conflict: onConflict,
  })
}

export async function deleteEntry(root: string, path: string): Promise<TrashItem> {
  const response = await request(
    `/api/roots/${encodeURIComponent(root)}/delete?${new URLSearchParams({ path }).toString()}`,
    { method: 'DELETE' },
  )
  if (!response.ok) throw await toFailure(response)
  return (await response.json()) as TrashItem
}

export async function getRootSettings(): Promise<{ roots: RootSetting[] }> {
  return getJson<{ roots: RootSetting[] }>('/api/settings/roots')
}

export async function addRootSetting(input: {
  name?: string
  path: string
  read_only?: boolean
}): Promise<{ roots: RootSetting[] }> {
  return sendJson<{ roots: RootSetting[] }>('/api/settings/roots', 'POST', input)
}

export async function updateRootSetting(
  name: string,
  input: { name?: string; path?: string; read_only?: boolean },
): Promise<{ roots: RootSetting[] }> {
  return sendJson<{ roots: RootSetting[] }>(
    `/api/settings/roots/${encodeURIComponent(name)}`,
    'PUT',
    input,
  )
}

export async function removeRootSetting(name: string): Promise<void> {
  const response = await request(`/api/settings/roots/${encodeURIComponent(name)}`, {
    method: 'DELETE',
  })
  if (!response.ok) throw await toFailure(response)
}

export async function listTrash(limit = 200, cursor?: string | null): Promise<TrashResponse> {
  const query = new URLSearchParams({ limit: String(limit) })
  if (cursor) query.set('cursor', cursor)
  return getJson<TrashResponse>(`/api/trash?${query.toString()}`)
}

export async function restoreTrash(id: string, onConflict: OverwritePolicy): Promise<EntryInfo> {
  return sendJson<EntryInfo>(`/api/trash/${encodeURIComponent(id)}/restore`, 'POST', {
    on_conflict: onConflict,
  })
}

export async function emptyTrash(): Promise<EmptyTrashResult> {
  const response = await request('/api/trash', { method: 'DELETE' })
  if (!response.ok) throw await toFailure(response)
  return (await response.json()) as EmptyTrashResult
}

export async function createUpload(
  root: string,
  path: string,
  size: number,
  onConflict: OverwritePolicy,
  mtimeMs?: number,
): Promise<UploadStatus> {
  return sendJson<UploadStatus>(`/api/roots/${encodeURIComponent(root)}/uploads`, 'POST', {
    path,
    size,
    on_conflict: onConflict,
    mtime_ms: mtimeMs,
  })
}

export async function uploadStatus(id: string): Promise<UploadStatus> {
  return getJson<UploadStatus>(`/api/uploads/${encodeURIComponent(id)}`)
}

export async function uploadChunk(id: string, offset: number, chunk: Blob): Promise<UploadStatus> {
  const response = await request(`/api/uploads/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'upload-offset': String(offset) },
    body: chunk,
  })
  if (!response.ok) throw await toFailure(response)
  return (await response.json()) as UploadStatus
}

export async function completeUpload(id: string): Promise<EntryInfo> {
  const response = await request(`/api/uploads/${encodeURIComponent(id)}/complete`, { method: 'POST' })
  if (!response.ok) throw await toFailure(response)
  return (await response.json()) as EntryInfo
}

export async function abortUpload(id: string): Promise<void> {
  const response = await request(`/api/uploads/${encodeURIComponent(id)}`, { method: 'DELETE' })
  if (!response.ok && response.status !== 404) throw await toFailure(response)
}

export type UploadSource = {
  name: string
  size: number
  type: string
  lastModified?: number
  slice: (start: number, end: number) => Promise<Blob>
}

export async function uploadFile(
  root: string,
  path: string,
  source: UploadSource,
  onConflict: OverwritePolicy,
  onProgress: (offset: number, total: number) => void,
): Promise<EntryInfo> {
  const created = await createUpload(root, path, source.size, onConflict, source.lastModified)
  let offset = created.offset
  onProgress(offset, source.size)
  let failures = 0

  while (offset < source.size) {
    const end = Math.min(offset + UPLOAD_CHUNK_BYTES, source.size)
    const chunk = await source.slice(offset, end)
    try {
      const status = await uploadChunk(created.upload_id, offset, chunk)
      offset = status.offset
      onProgress(offset, source.size)
      failures = 0
    } catch (error) {
      if (error instanceof ApiFailure && error.status === 409 && error.code === 'offset_incorreto') {
        const status = await uploadStatus(created.upload_id)
        offset = status.offset
        onProgress(offset, source.size)
        continue
      }
      failures += 1
      if (failures > 3) throw error
      const status = await uploadStatus(created.upload_id)
      offset = status.offset
      onProgress(offset, source.size)
    }
  }
  return completeUpload(created.upload_id)
}

export async function createMcpToken(input: NewMcpToken): Promise<CreatedMcpToken> {
  return sendJson<CreatedMcpToken>('/api/mcp/tokens', 'POST', input)
}

export async function revokeMcpToken(id: string): Promise<void> {
  const response = await request(`/api/mcp/tokens/${encodeURIComponent(id)}`, { method: 'DELETE' })
  if (!response.ok) throw await toFailure(response)
}

export async function listMcpTokens(): Promise<{ tokens: McpToken[] }> {
  return getJson<{ tokens: McpToken[] }>('/api/mcp/tokens')
}

export async function listMcpAudit(limit = 50): Promise<{ items: McpAuditItem[] }> {
  return getJson<{ items: McpAuditItem[] }>(`/api/mcp/audit?limit=${limit}`)
}

export async function getAgentStatus(root?: string): Promise<AgentStatus> {
  const query = root ? `?${new URLSearchParams({ root }).toString()}` : ''
  return getJson<AgentStatus>(`/api/agent/status${query}`)
}

export async function getAgentAuth(): Promise<AgentAuthState> {
  return getJson<AgentAuthState>('/api/agent/auth')
}

export async function loginAgentApiKey(
  provider: string,
  apiKey: string,
  metadata: Record<string, string> = {},
): Promise<void> {
  await sendJson<undefined>('/api/agent/auth/api-key', 'POST', {
    provider,
    api_key: apiKey,
    metadata,
  })
}

export async function startAgentOAuth(
  provider: string,
  method: number,
  inputs: Record<string, string> = {},
): Promise<AgentOAuthStart> {
  return sendJson<AgentOAuthStart>('/api/agent/auth/oauth/authorize', 'POST', {
    provider,
    method,
    inputs,
  })
}

export async function finishAgentOAuth(
  provider: string,
  method: number,
  code?: string,
): Promise<void> {
  await sendJson<undefined>('/api/agent/auth/oauth/callback', 'POST', {
    provider,
    method,
    code,
  })
}

export async function installAgentHarness(): Promise<AgentJob> {
  return sendJson<AgentJob>('/api/agent/harness/install', 'POST')
}

export async function installAgentMcp(root: string): Promise<AgentJob> {
  return sendJson<AgentJob>('/api/agent/mcp/install', 'POST', { root })
}

export async function getChatConfig(): Promise<ChatConfig> {
  return getJson<ChatConfig>('/api/chat/config')
}

export async function getChatModels(): Promise<ChatModelsResponse> {
  return getJson<ChatModelsResponse>('/api/chat/model')
}

export async function saveChatModel(
  model: { id: string; provider_id: string } | null,
): Promise<void> {
  await sendJson<undefined>('/api/chat/model', 'PUT', { model })
}

export async function saveChatConfig(harnessUrl: string): Promise<ChatConfig> {
  return sendJson<ChatConfig>('/api/chat/config', 'PUT', { harness_url: harnessUrl })
}

export async function testChatHarness(harnessUrl: string): Promise<ChatTestResult> {
  return sendJson<ChatTestResult>('/api/chat/test', 'POST', { harness_url: harnessUrl })
}

export function chatSessionUrl(root: string, path: string): string {
  return `/api/chat/session?${new URLSearchParams({ root, path }).toString()}`
}

export async function getChatSession(
  root: string,
  path: string,
  beforeId?: number,
): Promise<ChatSessionResponse> {
  const query = beforeId ? `&before_id=${beforeId}` : ''
  return getJson<ChatSessionResponse>(`${chatSessionUrl(root, path)}${query}`)
}

export async function createChatSession(root: string, path: string): Promise<ChatSessionResponse> {
  return sendJson<ChatSessionResponse>('/api/chat/session', 'POST', { root, path })
}

export async function streamChat(
  body: {
    root: string
    path: string
    text: string
    files?: ChatAttachmentInput[]
  },
  signal?: AbortSignal,
): Promise<Response> {
  return request('/api/chat/send', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
}

export async function deleteChatSession(sessionId: string): Promise<void> {
  const response = await request(`/api/chat/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'DELETE',
  })
  if (!response.ok) throw await toFailure(response)
}

export async function stopChatTurn(sessionId: string): Promise<void> {
  await sendJson(`/api/chat/sessions/${encodeURIComponent(sessionId)}/stop`, 'POST')
}

export async function replyChatPermission(
  sessionId: string,
  requestId: string,
  reply: 'once' | 'always' | 'reject',
  message?: string,
): Promise<void> {
  await sendJson(
    `/api/chat/sessions/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(requestId)}`,
    'POST',
    { reply, message },
  )
}

// ---- Aparelhos e transferências entre dispositivos ----

export async function listDevices(config: AuthConfig): Promise<Device[]> {
  const result = await requestAt(config.serverUrl, '/api/devices', {}, config.token).then(async (response) => {
    if (!response.ok) throw await toFailure(response)
    return (await response.json()) as { devices: Device[] }
  })
  return result.devices
}

export async function updateMe(
  config: AuthConfig,
  body: { name?: string; push_token?: string },
): Promise<Device> {
  const response = await requestAt(
    config.serverUrl,
    '/api/devices/me',
    { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
    config.token,
  )
  if (!response.ok) throw await toFailure(response)
  return (await response.json()) as Device
}

export async function revokeMe(config: AuthConfig): Promise<void> {
  const response = await requestAt(config.serverUrl, '/api/devices/me', { method: 'DELETE' }, config.token)
  if (!response.ok) throw await toFailure(response)
}

export async function createTransfer(
  config: AuthConfig,
  input: { targetDeviceId: string; fileName: string; size: number; mimeType: string },
): Promise<Transfer> {
  const response = await requestAt(
    config.serverUrl,
    '/api/share/transfers',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        target_device_id: input.targetDeviceId,
        file_name: input.fileName,
        size: input.size,
        mime_type: input.mimeType,
      }),
    },
    config.token,
  )
  if (!response.ok) throw await toFailure(response)
  const result = (await response.json()) as { transfer: Transfer }
  return result.transfer
}

export async function getTransfer(config: AuthConfig, id: string): Promise<Transfer> {
  const response = await requestAt(
    config.serverUrl,
    `/api/share/transfers/${encodeURIComponent(id)}`,
    {},
    config.token,
  )
  if (!response.ok) throw await toFailure(response)
  return ((await response.json()) as { transfer: Transfer }).transfer
}

export async function listTransfers(config: AuthConfig): Promise<Transfer[]> {
  const response = await requestAt(config.serverUrl, '/api/share/transfers?limit=100', {}, config.token)
  if (!response.ok) throw await toFailure(response)
  return ((await response.json()) as { transfers: Transfer[] }).transfers
}

export async function listInbox(config: AuthConfig): Promise<Transfer[]> {
  const response = await requestAt(config.serverUrl, '/api/share/transfers/inbox', {}, config.token)
  if (!response.ok) throw await toFailure(response)
  return ((await response.json()) as { transfers: Transfer[] }).transfers
}

export async function completeTransfer(config: AuthConfig, id: string): Promise<Transfer> {
  const response = await requestAt(
    config.serverUrl,
    `/api/share/transfers/${encodeURIComponent(id)}/complete`,
    { method: 'POST' },
    config.token,
  )
  if (!response.ok) throw await toFailure(response)
  return ((await response.json()) as { transfer: Transfer }).transfer
}

export async function ackTransfer(config: AuthConfig, id: string): Promise<Transfer> {
  const response = await requestAt(
    config.serverUrl,
    `/api/share/transfers/${encodeURIComponent(id)}/ack`,
    { method: 'POST' },
    config.token,
  )
  if (!response.ok) throw await toFailure(response)
  return ((await response.json()) as { transfer: Transfer }).transfer
}

export async function cancelTransferRemote(config: AuthConfig, id: string): Promise<void> {
  const response = await requestAt(
    config.serverUrl,
    `/api/share/transfers/${encodeURIComponent(id)}`,
    { method: 'DELETE' },
    config.token,
  )
  if (!response.ok) throw await toFailure(response)
}

export function transferDownloadUrl(config: Pick<AuthConfig, 'serverUrl'>, id: string): string {
  return `${config.serverUrl.replace(/\/+$/, '')}/api/share/transfers/${encodeURIComponent(id)}/download`
}

export async function uploadChunkBinary(
  config: AuthConfig,
  id: string,
  offset: number,
  chunk: Blob,
): Promise<{ transfer: Transfer }> {
  const response = await requestAt(
    config.serverUrl,
    `/api/share/transfers/${encodeURIComponent(id)}`,
    {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Upload-Offset': String(offset),
        Accept: 'application/json',
      },
      body: chunk,
    },
    config.token,
  )
  if (!response.ok) throw await toFailure(response)
  return (await response.json()) as { transfer: Transfer }
}

export { ApiFailure as ApiError }
