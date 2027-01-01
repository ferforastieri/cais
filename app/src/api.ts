import { isWindowsDesktop } from './desktop'
import { beginDesktopTransfer } from './desktopTransfers'
import { fetch as expoFetch } from 'expo/fetch'
import { Platform } from 'react-native'
import {
  CLOUDFLARE_ACCESS_INVALID_TOKEN_MESSAGE,
  cloudflareAccessBlockMessage,
  cloudflareAccessHeadersForUrlSync,
  ensureCloudflareAccessLoaded,
  isCloudflareAccessBlockResponse,
  parseAccessToken,
  sameOrigin,
} from './cloudflareAccess'

export type Device = {
  id: string
  username: string
  name: string
  platform: 'android' | 'ios' | 'web' | string
  app_version: string | null
  push_enabled: boolean
  current: boolean
  created_at_ms: number
  last_seen_ms: number
}

export type ManagedUser = {
  id: number
  username: string
  role: 'admin' | 'user' | string
  created_at_ms: number
  current: boolean
  devices: Array<{
    id: string
    name: string
    platform: string
    last_seen_ms: number
  }>
}

export type TransferStatus = 'uploading' | 'ready' | 'received' | 'canceled' | 'expired'

export type TransferTarget = {
  id: number
  username: string
  current: boolean
}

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
  role: string
}

export type RootInfo = { name: string }
export type RootSetting = { name: string; path: string }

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
export type StorageRoot = {
  name: string
  total_bytes: number
  free_bytes: number
  used_percent: number
  status: string
}
export type StorageResponse = { roots: StorageRoot[] }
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
let onNetworkError: ((url: string) => void) | null = null
let onNetworkResponse: ((url: string) => void) | null = null

export function configureApi(config: { serverUrl: string; token: string } | null): void {
  apiAuth = config ? { serverUrl: config.serverUrl.replace(/\/+$/, ''), token: config.token } : null
}

export function setNetworkErrorHandler(
  handler: ((url: string) => void) | null,
  recovered: ((url: string) => void) | null = null,
): void {
  onNetworkError = handler
  onNetworkResponse = recovered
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
  const headers: Record<string, string> = {}
  if (apiAuth?.token) headers.Authorization = `Bearer ${apiAuth.token}`
  if (apiAuth?.serverUrl) {
    Object.assign(
      headers,
      cloudflareAccessHeadersForUrlSync(apiAuth.serverUrl, apiAuth.serverUrl),
    )
  }
  return headers
}

/** Headers completos para uma configuração carregada fora do AppShell (segundo plano). */
export async function authHeadersForConfig(
  config: Pick<AuthConfig, 'serverUrl' | 'token'>,
): Promise<Record<string, string>> {
  await ensureCloudflareAccessLoaded()
  const headers: Record<string, string> = {}
  if (config.token) headers.Authorization = `Bearer ${config.token}`
  Object.assign(
    headers,
    cloudflareAccessHeadersForUrlSync(config.serverUrl, config.serverUrl),
  )
  return headers
}

export function normalizeServerUrl(raw: string): string {
  let value = raw.trim()
  if (!value) {
    if (!isWindowsDesktop && Platform.OS === 'web' && typeof window !== 'undefined' && window.location?.origin) {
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
  if (!isWindowsDesktop && Platform.OS === 'web' && typeof window !== 'undefined' && window.location?.origin) {
    return window.location.origin
  }
  return ''
}

type AccessOverride = 'auto' | 'none' | { baseUrl: string; token: string }

function accessBlockedMessage(sentAccess: boolean): string {
  if (Platform.OS === 'web' && !sentAccess) {
    return 'O Cloudflare Access bloqueou o acesso. Recarregue a página e entre novamente pelo login do Cloudflare.'
  }
  return cloudflareAccessBlockMessage(sentAccess)
}

async function resolveAccessHeaders(
  url: string,
  override: AccessOverride = 'auto',
): Promise<{ headers: Record<string, string>; sent: boolean }> {
  if (override === 'none') return { headers: {}, sent: false }
  if (override === 'auto') {
    await ensureCloudflareAccessLoaded()
    const headers = cloudflareAccessHeadersForUrlSync(url, apiAuth?.serverUrl)
    return { headers, sent: Boolean(headers['CF-Access-Client-Id']) }
  }
  const parsed = parseAccessToken(override.token)
  if (!parsed) {
    throw new ApiFailure(0, {
      error: CLOUDFLARE_ACCESS_INVALID_TOKEN_MESSAGE,
      code: 'cloudflare_access',
    })
  }
  if (!sameOrigin(override.baseUrl, url)) return { headers: {}, sent: false }
  return {
    headers: {
      'CF-Access-Client-Id': parsed.clientId,
      'CF-Access-Client-Secret': parsed.clientSecret,
    },
    sent: true,
  }
}

async function rawFetch(
  url: string,
  init: RequestInit,
  options: { access?: AccessOverride; expectJson?: boolean } = {},
): Promise<Response> {
  const headers = new Headers(init.headers as HeadersInit | undefined)
  const resolved = await resolveAccessHeaders(url, options.access)
  for (const [key, value] of Object.entries(resolved.headers)) headers.set(key, value)
  const sentAccess = resolved.sent || headers.has('CF-Access-Client-Id')
  let response: Response
  try {
    response = await expoFetch(url, {
      ...init,
      ...(isWindowsDesktop ? { credentials: 'omit' as const } : {}),
      headers,
      // Um 302 do Access vira erro claro e os headers do token nunca são
      // encaminhados para outro host.
      redirect: init.redirect ?? 'manual',
    })
  } catch (error) {
    if (!init.signal?.aborted) onNetworkError?.(url)
    throw error
  }
  if (response.ok) onNetworkResponse?.(url)
  if (
    options.expectJson !== false &&
    (await isCloudflareAccessBlockResponse(response, { expectJson: true }))
  ) {
    throw new ApiFailure(403, {
      error: accessBlockedMessage(sentAccess),
      code: 'cloudflare_access',
    })
  }
  return response
}

/**
 * Fetch de mídia/download para a origem do servidor. Não trata HTML comum
 * como bloqueio quando o destino é um arquivo que pode ser HTML; o redirect do
 * Access e 401/403 sem JSON do Cais continuam sendo detectados.
 */
export async function serverFetch(
  url: string,
  init: RequestInit = {},
  options: { allowHtml?: boolean } = {},
): Promise<Response> {
  const headers = new Headers(init.headers as HeadersInit | undefined)
  await ensureCloudflareAccessLoaded()
  const accessHeaders = cloudflareAccessHeadersForUrlSync(url, apiAuth?.serverUrl)
  for (const [key, value] of Object.entries(accessHeaders)) {
    if (!headers.has(key)) headers.set(key, value)
  }
  const sentAccess = headers.has('CF-Access-Client-Id')
  const response = await expoFetch(url, {
    ...init,
    ...(isWindowsDesktop ? { credentials: 'omit' as const } : {}),
    headers,
    redirect: init.redirect ?? 'manual',
  })
  if (
    await isCloudflareAccessBlockResponse(response, { expectJson: !options.allowHtml })
  ) {
    throw new ApiFailure(403, {
      error: accessBlockedMessage(sentAccess),
      code: 'cloudflare_access',
    })
  }
  return response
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

export async function deviceLogin(
  input: {
    serverUrl: string
    username: string
    password: string
    deviceId?: string
    name: string
    platform: string
    appVersion: string
    pushToken?: string
  },
  options?: { accessToken?: string },
): Promise<DeviceLoginResult> {
  const serverUrl = normalizeServerUrl(input.serverUrl)
  const accessToken = options?.accessToken?.trim()
  const response = await rawFetch(
    `${serverUrl}/api/auth/device-login`,
    {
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
    },
    accessToken ? { access: { baseUrl: serverUrl, token: accessToken } } : {},
  )
  if (!response.ok) throw await toFailure(response)
  return (await response.json()) as DeviceLoginResult
}

export async function checkHealth(
  serverUrl: string,
  accessToken?: string,
): Promise<{ version: string }> {
  const base = normalizeServerUrl(serverUrl)
  const token = accessToken?.trim()
  if (token && !parseAccessToken(token)) {
    throw new ApiFailure(0, {
      error: CLOUDFLARE_ACCESS_INVALID_TOKEN_MESSAGE,
      code: 'cloudflare_access',
    })
  }
  try {
    const response = await rawFetch(
      `${base}/health`,
      { headers: { Accept: 'application/json' } },
      token
        ? { access: { baseUrl: base, token } }
        : accessToken === ''
          ? { access: 'none' }
          : {},
    )
    if (!response.ok) {
      throw new ApiFailure(response.status, { error: 'O servidor não respondeu como esperado.' })
    }
    const payload = (await response.json()) as { status?: unknown; version?: unknown }
    if (!payload || typeof payload.status !== 'string') {
      throw new ApiFailure(0, { error: 'O endereço informado não aponta para o servidor Cais.' })
    }
    return { version: typeof payload.version === 'string' ? payload.version : '' }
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

export const ENTRIES_PAGE_SIZE = 100

export type EntriesOptions = {
  cursor?: string | null
  limit?: number
  sort?: 'name' | 'modified' | 'size'
  order?: 'asc' | 'desc'
  ext?: string | null
}

export function entriesUrl(
  root: string,
  path: string,
  options: EntriesOptions = {},
): string {
  const query = new URLSearchParams({
    path,
    limit: String(options.limit ?? ENTRIES_PAGE_SIZE),
  })
  if (options.cursor) query.set('cursor', options.cursor)
  if (options.sort) query.set('sort', options.sort)
  if (options.order) query.set('order', options.order)
  if (options.ext) query.set('ext', options.ext)
  return `/api/roots/${encodeURIComponent(root)}/entries?${query.toString()}`
}

/** Miniatura leve para listas e grades; a prévia continua usando o original. */
export function thumbnailUrl(
  root: string,
  path: string,
  size: number,
  version?: number | null,
): string {
  const query = new URLSearchParams({ path, size: String(size) })
  if (version) query.set('v', String(version))
  return `/api/roots/${encodeURIComponent(root)}/thumbnail?${query.toString()}`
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
    'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'pdf', 'mp3', 'wav', 'ogg', 'm4a', 'mp4', 'webm', 'avi', 'wmv', 'bmp', 'tiff', 'tif',
  ].includes(extension)
}

export function mediaKind(mime: string, name: string): 'image' | 'pdf' | 'audio' | 'video' | 'other' {
  if (mime.startsWith('image/') || /\.(png|jpe?g|gif|webp|avif|bmp|tiff?|heic|heif|svg)$/i.test(name)) return 'image'
  if (mime === 'application/pdf' || name.toLowerCase().endsWith('.pdf')) return 'pdf'
  if (mime.startsWith('audio/') || /\.(mp3|wav|ogg|m4a|aac|flac|opus|oga)$/i.test(name)) return 'audio'
  if (mime.startsWith('video/') || /\.(mp4|webm|ogv|mov|m4v|mkv|wmv|avi)$/i.test(name)) return 'video'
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

export type ExtractZipResult = { path: string; entries: number; bytes: number }

export async function extractZip(
  root: string,
  path: string,
  onConflict: OverwritePolicy = 'rename',
): Promise<ExtractZipResult> {
  return sendJson<ExtractZipResult>(`/api/roots/${encodeURIComponent(root)}/extract`, 'POST', {
    path,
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
}): Promise<{ roots: RootSetting[] }> {
  return sendJson<{ roots: RootSetting[] }>('/api/settings/roots', 'POST', input)
}

export async function removeRootSetting(name: string): Promise<void> {
  const response = await request(`/api/settings/roots/${encodeURIComponent(name)}`, {
    method: 'DELETE',
  })
  if (!response.ok) throw await toFailure(response)
}

export async function getStorage(): Promise<StorageResponse> {
  return getJson<StorageResponse>('/api/storage')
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

export async function uploadChunk(id: string, offset: number, chunk: Blob | Uint8Array<ArrayBuffer>): Promise<UploadStatus> {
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
  slice: (start: number, end: number) => Promise<Blob | Uint8Array<ArrayBuffer>>
}

export function captureUploadSession(): () => void {
  const session = apiAuth
  return () => {
    if (!session || apiAuth?.serverUrl !== session.serverUrl || apiAuth.token !== session.token) {
      throw new Error('A sessão mudou. Entre novamente para enviar.')
    }
  }
}

export async function uploadFile(
  root: string,
  path: string,
  source: UploadSource,
  onConflict: OverwritePolicy,
  onProgress: (offset: number, total: number) => void,
): Promise<EntryInfo> {
  const finishDesktopTransfer = beginDesktopTransfer()
  try {
    const requireUploadSession = captureUploadSession()
    requireUploadSession()
    const created = await createUpload(root, path, source.size, onConflict, source.lastModified)
    let offset = created.offset
    onProgress(offset, source.size)
    let failures = 0

    while (offset < source.size) {
      const end = Math.min(offset + UPLOAD_CHUNK_BYTES, source.size)
      const chunk = await source.slice(offset, end)
      try {
        requireUploadSession()
        const status = await uploadChunk(created.upload_id, offset, chunk)
        offset = status.offset
        onProgress(offset, source.size)
        failures = 0
      } catch (error) {
        requireUploadSession()
        if (error instanceof ApiFailure && error.code === 'cloudflare_access') throw error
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
    requireUploadSession()
    return await completeUpload(created.upload_id)
  } finally {
    finishDesktopTransfer()
  }
}

// ---- Aparelhos e transferências entre dispositivos ----

export async function listDevices(config: AuthConfig): Promise<Device[]> {
  const result = await requestAt(config.serverUrl, '/api/devices', {}, config.token).then(async (response) => {
    if (!response.ok) throw await toFailure(response)
    return (await response.json()) as { devices: Device[] }
  })
  return result.devices
}

export async function listUsers(): Promise<ManagedUser[]> {
  const result = await getJson<{ users: ManagedUser[] }>('/api/users')
  return result.users
}

export async function createUser(input: { username: string; password: string; folders?: { root: string; path: string }[] }): Promise<ManagedUser> {
  return sendJson<ManagedUser>('/api/users', 'POST', input)
}

export async function deleteUser(id: number): Promise<void> {
  const response = await request(`/api/users/${id}`, { method: 'DELETE' })
  if (!response.ok) throw await toFailure(response)
}

export async function changeUserPassword(id: number, password: string): Promise<void> {
  const response = await request(`/api/users/${id}/password`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password }),
  })
  if (!response.ok) throw await toFailure(response)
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

export async function listTransferTargets(config: AuthConfig): Promise<TransferTarget[]> {
  const response = await requestAt(config.serverUrl, '/api/share/targets', {}, config.token)
  if (!response.ok) throw await toFailure(response)
  return ((await response.json()) as { targets: TransferTarget[] }).targets
}

export async function createTransfer(
  config: AuthConfig,
  input: { targetUserId: number; fileName: string; size: number; mimeType: string },
): Promise<Transfer> {
  const response = await requestAt(
    config.serverUrl,
    '/api/share/transfers',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        target_user_id: input.targetUserId,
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

export async function listTransfers(
  config: AuthConfig,
  options: { limit?: number; cursor?: string | null } = {},
): Promise<{ transfers: Transfer[]; next_cursor: string | null }> {
  const limit = Math.min(200, Math.max(1, options.limit ?? 100))
  const params = new URLSearchParams({ limit: String(limit) })
  if (options.cursor) params.set('cursor', options.cursor)
  const response = await requestAt(
    config.serverUrl,
    `/api/share/transfers?${params.toString()}`,
    {},
    config.token,
  )
  if (!response.ok) throw await toFailure(response)
  const page = (await response.json()) as {
    transfers?: Transfer[]
    next_cursor?: string | null
  }
  return {
    transfers: Array.isArray(page.transfers) ? page.transfers : [],
    next_cursor: typeof page.next_cursor === 'string' ? page.next_cursor : null,
  }
}

/** Percorre as páginas do histórico sem repetir itens entre requisições. */
export async function listAllTransfers(config: AuthConfig): Promise<Transfer[]> {
  const seen = new Set<string>()
  const all: Transfer[] = []
  let cursor: string | null = null
  for (let page = 0; page < 50; page += 1) {
    const result = await listTransfers(config, { limit: 100, cursor })
    for (const transfer of result.transfers) {
      if (seen.has(transfer.id)) continue
      seen.add(transfer.id)
      all.push(transfer)
    }
    if (!result.next_cursor || result.next_cursor === cursor) break
    cursor = result.next_cursor
  }
  return all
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
