import { notifyNetworkError } from './pwa'

export type RootInfo = {
  name: string
  read_only: boolean
}

export type RootSetting = {
  name: string
  path: string
  read_only: boolean
}

export type UpdateStatus = {
  enabled: boolean
  interval_hours: number
  maintenance_window: string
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

export type CreatedMcpToken = {
  token: string
  info: McpToken
}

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

export type SearchMatch = {
  line: number
  text: string
}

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

/// Rejeita motivo fora do contrato em vez de deixar a interface adivinhar a
/// mensagem (foi assim que `arquivogrande` caiu no texto de tempo).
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

/// Mensagem para a interface, sem vazar "Failed to fetch" quando a rede cai.
export function friendlyError(error: unknown, fallback: string): string {
  if (error instanceof ApiFailure) {
    return error.message
  }
  if (error instanceof TypeError) {
    return 'sem conexão com o servidor; verifique a rede'
  }
  return error instanceof Error ? error.message : fallback
}

let csrfToken: string | null = null

export function resetCsrf(): void {
  csrfToken = null
}

async function fetchWithNetworkNotice(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(input, init)
  } catch (error) {
    notifyNetworkError(error)
    throw error
  }
}

export async function ensureCsrf(): Promise<string> {
  const response = await fetchWithNetworkNotice('/api/auth/csrf')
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

  const response = await fetchWithNetworkNotice(path, { ...init, headers })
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
  return fetchWithNetworkNotice(path, { ...init, headers })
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
  if (response.status === 204) {
    return undefined as T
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

export async function renewSession(): Promise<void> {
  const response = await request('/api/auth/renew', { method: 'POST' })
  // Sessão ausente não é erro para o relógio de renovação; o login cuida disso.
  if (response.status === 401 || response.ok) {
    return
  }
  throw await toFailure(response)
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
  const query = new URLSearchParams({ path, limit: '500' })
  if (cursor) {
    query.set('cursor', cursor)
  }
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
  if (options.cursor) {
    query.set('cursor', options.cursor)
  }
  return `/api/roots/${encodeURIComponent(root)}/search?${query.toString()}`
}

export async function searchFiles(
  root: string,
  options: SearchOptions,
  signal?: AbortSignal,
): Promise<SearchPage> {
  const response = await request(searchUrl(root, options), { signal })
  if (!response.ok) {
    throw await toFailure(response)
  }
  const page = (await response.json()) as SearchPage
  return { ...page, reason: parseTruncateReason(page.reason) }
}

export async function cancelSearch(searchId: string): Promise<void> {
  const response = await request(`/api/search/${encodeURIComponent(searchId)}`, { method: 'DELETE' })
  if (!response.ok && response.status !== 409) {
    throw await toFailure(response)
  }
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

export type TrashResponse = {
  items: TrashItem[]
  next_cursor: string | null
}

export type EmptyTrashResult = {
  removed: number
  failed: number
  bytes: number
}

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
  if (!response.ok) {
    throw await toFailure(response)
  }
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
  if (!response.ok) {
    throw await toFailure(response)
  }
}

export async function listTrash(limit = 200, cursor?: string | null): Promise<TrashResponse> {
  const query = new URLSearchParams({ limit: String(limit) })
  if (cursor) {
    query.set('cursor', cursor)
  }
  return getJson<TrashResponse>(`/api/trash?${query.toString()}`)
}

export async function restoreTrash(
  id: string,
  onConflict: OverwritePolicy,
): Promise<EntryInfo> {
  return sendJson<EntryInfo>(`/api/trash/${encodeURIComponent(id)}/restore`, 'POST', {
    on_conflict: onConflict,
  })
}

export async function emptyTrash(): Promise<EmptyTrashResult> {
  const response = await request('/api/trash', { method: 'DELETE' })
  if (!response.ok) {
    throw await toFailure(response)
  }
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

export async function uploadChunk(
  id: string,
  offset: number,
  chunk: Blob,
): Promise<UploadStatus> {
  const response = await request(`/api/uploads/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'upload-offset': String(offset) },
    body: chunk,
  })
  if (!response.ok) {
    throw await toFailure(response)
  }
  return (await response.json()) as UploadStatus
}

export async function completeUpload(id: string): Promise<EntryInfo> {
  const response = await request(`/api/uploads/${encodeURIComponent(id)}/complete`, {
    method: 'POST',
  })
  if (!response.ok) {
    throw await toFailure(response)
  }
  return (await response.json()) as EntryInfo
}

export async function abortUpload(id: string): Promise<void> {
  const response = await request(`/api/uploads/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  })
  if (!response.ok && response.status !== 404) {
    throw await toFailure(response)
  }
}

export type UploadOutcome = {
  status: 'done' | 'error'
  error?: string
  entry?: EntryInfo
}

export async function uploadFile(
  root: string,
  path: string,
  file: File,
  onConflict: OverwritePolicy,
  onProgress: (offset: number, total: number) => void,
): Promise<EntryInfo> {
  const created = await createUpload(root, path, file.size, onConflict, file.lastModified)
  let offset = created.offset
  onProgress(offset, file.size)
  let failures = 0

  while (offset < file.size) {
    const chunk = file.slice(offset, Math.min(offset + UPLOAD_CHUNK_BYTES, file.size))
    try {
      const status = await uploadChunk(created.upload_id, offset, chunk)
      offset = status.offset
      onProgress(offset, file.size)
      failures = 0
    } catch (error) {
      if (error instanceof ApiFailure && error.status === 409 && error.code === 'offset_incorreto') {
        const status = await uploadStatus(created.upload_id)
        offset = status.offset
        onProgress(offset, file.size)
        continue
      }
      failures += 1
      if (failures > 3) {
        throw error
      }
      const status = await uploadStatus(created.upload_id)
      offset = status.offset
      onProgress(offset, file.size)
    }
  }

  return completeUpload(created.upload_id)
}

export async function createMcpToken(input: NewMcpToken): Promise<CreatedMcpToken> {
  return sendJson<CreatedMcpToken>('/api/mcp/tokens', 'POST', input)
}

export async function revokeMcpToken(id: string): Promise<void> {
  const response = await request(`/api/mcp/tokens/${encodeURIComponent(id)}`, { method: 'DELETE' })
  if (!response.ok) {
    throw await toFailure(response)
  }
}

export async function listMcpTokens(): Promise<{ tokens: McpToken[] }> {
  return getJson<{ tokens: McpToken[] }>('/api/mcp/tokens')
}

export async function listMcpAudit(limit = 50): Promise<{ items: McpAuditItem[] }> {
  return getJson<{ items: McpAuditItem[] }>(`/api/mcp/audit?limit=${limit}`)
}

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
}

export async function getAgentStatus(root?: string): Promise<AgentStatus> {
  const query = root ? `?${new URLSearchParams({ root }).toString()}` : ''
  return getJson<AgentStatus>(`/api/agent/status${query}`)
}

export async function installAgentHarness(): Promise<AgentJob> {
  return sendJson<AgentJob>('/api/agent/harness/install', 'POST')
}

export async function installAgentMcp(root: string): Promise<AgentJob> {
  return sendJson<AgentJob>('/api/agent/mcp/install', 'POST', { root })
}

export type ChatMessage = {
  id: number
  session_id: string
  role: 'user' | 'assistant' | 'tool' | 'permission' | 'error' | 'system' | string
  content: string
  created_at_ms: number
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

export type ChatTestResult = {
  ok: boolean
  error: string | null
}

export async function getChatConfig(): Promise<ChatConfig> {
  return getJson<ChatConfig>('/api/chat/config')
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
  body: { root: string; path: string; text: string },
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
  if (!response.ok) {
    throw await toFailure(response)
  }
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
