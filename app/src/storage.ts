import AsyncStorage from '@react-native-async-storage/async-storage'
import * as SecureStore from 'expo-secure-store'
import { Platform } from 'react-native'
import type { AuthConfig, LocalInboxItem, OutboxMeta, Transfer } from './types'

const AUTH_KEY = 'cais.auth.v1'
const CLOUDFLARE_ACCESS_KEY = 'cais.cloudflareAccess.v1'
const DEVICE_ID_KEY = 'cais.device.id'
const INBOX_KEY = 'cais.inbox.v2'
const OUTBOX_META_KEY = 'cais.outbox.meta.v2'
const TRANSFERS_CACHE_KEY = 'cais.transfers.v1'
const NOTIFIED_INBOX_KEY = 'cais.inbox.notified.v1'
const BROWSE_PREFS_KEY = 'cais.browse.v1'
const FAVORITES_KEY = 'cais.favorites.v1'

export type FavoriteItem = {
  root: string
  path: string
  name: string
  kind: 'file' | 'directory' | 'symlink' | 'other'
  size: number
  modified_ms: number | null
}

export type FileSortPreference = 'name' | 'modified' | 'size'
export type FileViewPreference = 'grid' | 'list'
export type BrowsePrefs = {
  sort: FileSortPreference
  asc: boolean
  view: FileViewPreference
}

export const DEFAULT_BROWSE_PREFS: BrowsePrefs = {
  sort: 'name',
  asc: true,
  view: 'grid',
}

export type StoredCloudflareAccess = {
  baseUrl: string
  token: string
}

const webStorage = {
  getItem(key: string): string | null {
    try {
      return typeof localStorage === 'undefined' ? null : localStorage.getItem(key)
    } catch {
      return null
    }
  },
  setItem(key: string, value: string): void {
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem(key, value)
    } catch {
      // Armazenamento indisponível no web.
    }
  },
  removeItem(key: string): void {
    try {
      if (typeof localStorage !== 'undefined') localStorage.removeItem(key)
    } catch {
      // Armazenamento indisponível no web.
    }
  },
}

export async function loadConfig(): Promise<AuthConfig | null> {
  try {
    const raw =
      Platform.OS === 'web'
        ? webStorage.getItem(AUTH_KEY)
        : await SecureStore.getItemAsync(AUTH_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<AuthConfig>
    if (!parsed.serverUrl || !parsed.token || !parsed.deviceId) return null
    return {
      serverUrl: parsed.serverUrl,
      token: parsed.token,
      deviceId: parsed.deviceId,
      deviceName: parsed.deviceName ?? 'Meu aparelho',
      username: parsed.username ?? 'admin',
      role: parsed.role === 'user' ? 'user' : 'admin',
    }
  } catch {
    return null
  }
}

export async function saveConfig(config: AuthConfig): Promise<void> {
  const raw = JSON.stringify(config)
  if (Platform.OS === 'web') {
    webStorage.setItem(AUTH_KEY, raw)
    return
  }
  await SecureStore.setItemAsync(AUTH_KEY, raw)
}

/** Identidade lógica do cache: servidor normalizado + conta. */
export function accountScope(config: Pick<AuthConfig, 'serverUrl' | 'username'>): string {
  return `${config.serverUrl.trim().replace(/\/+$/, '').toLowerCase()}|${config.username.trim().toLowerCase()}`
}

function scopedStorageKey(prefix: string, config: Pick<AuthConfig, 'serverUrl' | 'username'>): string {
  return `${prefix}:${encodeURIComponent(accountScope(config))}`
}

/** Nome curto e estável para diretórios privados por servidor/conta. */
export function accountScopeSlug(config: Pick<AuthConfig, 'serverUrl' | 'username'>): string {
  const value = accountScope(config)
  let first = 0x811c9dc5
  let second = 0x9e3779b9
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    first = Math.imul(first ^ code, 0x01000193) >>> 0
    second = Math.imul(second ^ (code + index), 0x85ebca6b) >>> 0
  }
  return `${first.toString(16).padStart(8, '0')}${second.toString(16).padStart(8, '0')}`
}

export async function clearConfig(): Promise<void> {
  if (Platform.OS === 'web') {
    webStorage.removeItem(AUTH_KEY)
    return
  }
  await SecureStore.deleteItemAsync(AUTH_KEY)
}

/**
 * Token do Cloudflare Access no cofre seguro do aparelho, associado à origem
 * do servidor. No navegador o login do Cloudflare é feito pela própria página,
 * então nenhum token é guardado no localStorage.
 */
export async function loadStoredCloudflareAccess(): Promise<StoredCloudflareAccess | null> {
  if (Platform.OS === 'web') return null
  try {
    const raw = await SecureStore.getItemAsync(CLOUDFLARE_ACCESS_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<StoredCloudflareAccess>
    if (typeof parsed.baseUrl !== 'string' || typeof parsed.token !== 'string') return null
    if (!parsed.baseUrl.trim() || !parsed.token.trim()) return null
    return { baseUrl: parsed.baseUrl, token: parsed.token }
  } catch {
    return null
  }
}

export async function saveStoredCloudflareAccess(access: StoredCloudflareAccess): Promise<void> {
  if (Platform.OS === 'web') {
    throw new Error('No navegador, o Cloudflare Access usa o login da página.')
  }
  await SecureStore.setItemAsync(CLOUDFLARE_ACCESS_KEY, JSON.stringify(access))
}

export async function clearStoredCloudflareAccess(): Promise<void> {
  if (Platform.OS === 'web') return
  try {
    await SecureStore.deleteItemAsync(CLOUDFLARE_ACCESS_KEY)
  } catch {
    // Sem token salvo não há nada para apagar.
  }
}

export async function getOrCreateDeviceId(): Promise<string> {
  const existing = await AsyncStorage.getItem(DEVICE_ID_KEY)
  if (existing) return existing
  let id = ''
  try {
    const Crypto = await import('expo-crypto')
    if (typeof Crypto.randomUUID === 'function') {
      id = Crypto.randomUUID()
    }
  } catch {
    id = ''
  }
  if (!id) {
    id = `android-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
  }
  await AsyncStorage.setItem(DEVICE_ID_KEY, id)
  return id
}

async function readLocalInbox(
  config: Pick<AuthConfig, 'serverUrl' | 'username'>,
): Promise<LocalInboxItem[]> {
  const raw = await AsyncStorage.getItem(scopedStorageKey(INBOX_KEY, config))
  if (!raw) return []
  const parsed = JSON.parse(raw) as LocalInboxItem[]
  return Array.isArray(parsed) ? parsed : []
}

export async function loadLocalInbox(
  config: Pick<AuthConfig, 'serverUrl' | 'username'>,
): Promise<LocalInboxItem[]> {
  try {
    return await readLocalInbox(config)
  } catch {
    return []
  }
}

export async function saveLocalInbox(
  config: Pick<AuthConfig, 'serverUrl' | 'username'>,
  items: LocalInboxItem[],
): Promise<void> {
  await AsyncStorage.setItem(
    scopedStorageKey(INBOX_KEY, config),
    JSON.stringify(items.slice(0, 200)),
  )
}

const inboxWrites = new Map<string, Promise<LocalInboxItem[]>>()

export async function updateLocalInbox(
  config: Pick<AuthConfig, 'serverUrl' | 'username'>,
  update: (items: LocalInboxItem[]) => LocalInboxItem[],
): Promise<LocalInboxItem[]> {
  const key = accountScope(config)
  const previous = inboxWrites.get(key)
  const next = (async () => {
    await previous?.catch(() => undefined)
    const items = update(await readLocalInbox(config))
    await saveLocalInbox(config, items)
    return items
  })()
  inboxWrites.set(key, next)
  try {
    return await next
  } finally {
    if (inboxWrites.get(key) === next) inboxWrites.delete(key)
  }
}

export async function loadNotifiedInbox(
  config: Pick<AuthConfig, 'serverUrl' | 'username'>,
): Promise<string[]> {
  try {
    const raw = await AsyncStorage.getItem(scopedStorageKey(NOTIFIED_INBOX_KEY, config))
    if (!raw) return []
    const parsed = JSON.parse(raw) as string[]
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : []
  } catch {
    return []
  }
}

export async function saveNotifiedInbox(
  config: Pick<AuthConfig, 'serverUrl' | 'username'>,
  ids: string[],
): Promise<void> {
  await AsyncStorage.setItem(
    scopedStorageKey(NOTIFIED_INBOX_KEY, config),
    JSON.stringify(ids.slice(-300)),
  )
}

export async function loadBrowsePrefs(): Promise<BrowsePrefs> {
  try {
    const raw = await AsyncStorage.getItem(BROWSE_PREFS_KEY)
    if (!raw) return { ...DEFAULT_BROWSE_PREFS }
    const parsed = JSON.parse(raw) as Partial<BrowsePrefs>
    return {
      sort:
        parsed.sort === 'modified' || parsed.sort === 'size' || parsed.sort === 'name'
          ? parsed.sort
          : DEFAULT_BROWSE_PREFS.sort,
      asc: typeof parsed.asc === 'boolean' ? parsed.asc : DEFAULT_BROWSE_PREFS.asc,
      view:
        parsed.view === 'list' || parsed.view === 'grid'
          ? parsed.view
          : DEFAULT_BROWSE_PREFS.view,
    }
  } catch {
    return { ...DEFAULT_BROWSE_PREFS }
  }
}

export async function saveBrowsePrefs(prefs: BrowsePrefs): Promise<void> {
  try {
    await AsyncStorage.setItem(BROWSE_PREFS_KEY, JSON.stringify(prefs))
  } catch {
    // Preferência local indisponível não bloqueia o navegador.
  }
}

export async function loadFavorites(): Promise<FavoriteItem[]> {
  try {
    const raw = await AsyncStorage.getItem(FAVORITES_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((item): item is FavoriteItem => {
        if (!item || typeof item !== 'object') return false
        const candidate = item as Partial<FavoriteItem>
        return (
          typeof candidate.root === 'string' &&
          candidate.root.length > 0 &&
          typeof candidate.path === 'string' &&
          typeof candidate.name === 'string' &&
          candidate.name.length > 0 &&
          (candidate.kind === 'file' ||
            candidate.kind === 'directory' ||
            candidate.kind === 'symlink' ||
            candidate.kind === 'other')
        )
      })
      .map((item) => ({
        root: item.root,
        path: item.path,
        name: item.name,
        kind: item.kind,
        size: typeof item.size === 'number' && item.size >= 0 ? item.size : 0,
        modified_ms: typeof item.modified_ms === 'number' ? item.modified_ms : null,
      }))
      .slice(0, 100)
  } catch {
    return []
  }
}

export async function saveFavorites(items: FavoriteItem[]): Promise<void> {
  try {
    await AsyncStorage.setItem(FAVORITES_KEY, JSON.stringify(items.slice(0, 100)))
  } catch {
    // Preferência local indisponível não bloqueia os favoritos da sessão.
  }
}

export function scopedKey(
  prefix: string,
  config: Pick<AuthConfig, 'serverUrl' | 'username'>,
): string {
  return scopedStorageKey(prefix, config)
}

export async function loadOutboxMeta(
  config: Pick<AuthConfig, 'serverUrl' | 'username'>,
): Promise<OutboxMeta[]> {
  try {
    const raw = await AsyncStorage.getItem(scopedStorageKey(OUTBOX_META_KEY, config))
    if (!raw) return []
    const parsed = JSON.parse(raw) as OutboxMeta[]
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

export async function saveOutboxMeta(
  config: Pick<AuthConfig, 'serverUrl' | 'username'>,
  items: OutboxMeta[],
): Promise<void> {
  await AsyncStorage.setItem(
    scopedStorageKey(OUTBOX_META_KEY, config),
    JSON.stringify(items.slice(-100)),
  )
}

export async function loadCachedTransfers(
  config: Pick<AuthConfig, 'serverUrl' | 'username'>,
): Promise<Transfer[]> {
  try {
    const raw = await AsyncStorage.getItem(scopedStorageKey(TRANSFERS_CACHE_KEY, config))
    if (!raw) return []
    const parsed = JSON.parse(raw) as Transfer[]
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

export async function saveCachedTransfers(
  config: Pick<AuthConfig, 'serverUrl' | 'username'>,
  transfers: Transfer[],
): Promise<void> {
  try {
    await AsyncStorage.setItem(
      scopedStorageKey(TRANSFERS_CACHE_KEY, config),
      JSON.stringify(transfers.slice(0, 100)),
    )
  } catch {
    // Cache local indisponível não bloqueia o servidor.
  }
}
