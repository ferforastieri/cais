import { Platform } from 'react-native'
import {
  CLOUDFLARE_ACCESS_INVALID_TOKEN_MESSAGE,
  originOf,
  parseAccessToken,
  sameOrigin,
  type CloudflareAccess,
  type CloudflareAccessCredentials,
} from './cloudflareAccessCore'
import {
  clearStoredCloudflareAccess,
  loadStoredCloudflareAccess,
  saveStoredCloudflareAccess,
} from './storage'

export {
  cloudflareAccessBlockMessage,
  cloudflareAccessHeaders,
  CLOUDFLARE_ACCESS_INVALID_TOKEN_MESSAGE,
  CLOUDFLARE_ACCESS_REJECTED_MESSAGE,
  CLOUDFLARE_ACCESS_REQUIRED_MESSAGE,
  isCloudflareAccessBlock,
  isCloudflareAccessBlockResponse,
  originOf,
  parseAccessToken,
  sameOrigin,
  type CloudflareAccess,
  type CloudflareAccessBlockInput,
  type CloudflareAccessCredentials,
} from './cloudflareAccessCore'

function normalizeAccess(access: Partial<CloudflareAccess> | null): CloudflareAccess | null {
  if (!access || typeof access.baseUrl !== 'string' || typeof access.token !== 'string') return null
  const origin = originOf(access.baseUrl)
  const token = access.token.trim()
  if (!origin || !token || !parseAccessToken(token)) return null
  return { baseUrl: origin, token }
}

function credentialsFromAccess(access: CloudflareAccess): CloudflareAccessCredentials | null {
  const parsed = parseAccessToken(access.token)
  if (!parsed) return null
  return {
    baseUrl: access.baseUrl,
    clientId: parsed.clientId,
    clientSecret: parsed.clientSecret,
  }
}

let cachedAccess: CloudflareAccess | null = null
let cachedCredentials: CloudflareAccessCredentials | null = null
let cacheLoaded = false
let loadPromise: Promise<CloudflareAccess | null> | null = null

function setCache(access: CloudflareAccess | null): void {
  cachedAccess = access
  cachedCredentials = access ? credentialsFromAccess(access) : null
}

export async function loadCloudflareAccess(): Promise<CloudflareAccess | null> {
  if (Platform.OS === 'web') {
    setCache(null)
    cacheLoaded = true
    return null
  }
  if (cacheLoaded) return cachedAccess
  if (loadPromise) return loadPromise
  loadPromise = (async () => {
    const stored = await loadStoredCloudflareAccess()
    const normalized = normalizeAccess(stored)
    setCache(normalized)
    cacheLoaded = true
    return normalized
  })().finally(() => {
    loadPromise = null
  })
  return loadPromise
}

export async function ensureCloudflareAccessLoaded(): Promise<void> {
  if (!cacheLoaded) await loadCloudflareAccess()
}

export async function saveCloudflareAccess(access: CloudflareAccess): Promise<void> {
  if (Platform.OS === 'web') {
    throw new Error('No navegador, o Cloudflare Access usa o login da página.')
  }
  const origin = originOf(access.baseUrl)
  if (!origin) throw new Error('Endereço do servidor inválido para o Cloudflare Access.')
  const token = access.token.trim()
  if (!token) throw new Error('Informe o Token do Cloudflare Access.')
  if (!parseAccessToken(token)) throw new Error(CLOUDFLARE_ACCESS_INVALID_TOKEN_MESSAGE)
  const payload: CloudflareAccess = { baseUrl: origin, token }
  await saveStoredCloudflareAccess(payload)
  setCache(payload)
  cacheLoaded = true
}

export async function clearCloudflareAccess(): Promise<void> {
  if (Platform.OS !== 'web') {
    await clearStoredCloudflareAccess()
  }
  setCache(null)
  cacheLoaded = true
}

/** Headers do token em cache, restritos à origem do servidor configurado. */
export function cloudflareAccessHeadersForUrlSync(
  url: string,
  serverUrl?: string,
): Record<string, string> {
  if (!cachedCredentials) return {}
  if (!sameOrigin(cachedCredentials.baseUrl, url)) return {}
  if (serverUrl && !sameOrigin(cachedCredentials.baseUrl, serverUrl)) return {}
  return {
    'CF-Access-Client-Id': cachedCredentials.clientId,
    'CF-Access-Client-Secret': cachedCredentials.clientSecret,
  }
}

/** Credenciais para a fila nativa de envio, só para a origem do servidor. */
export async function cloudflareAccessCredentialsForServer(
  serverUrl: string,
): Promise<{ clientId: string; clientSecret: string } | null> {
  await ensureCloudflareAccessLoaded()
  if (!cachedCredentials || !sameOrigin(cachedCredentials.baseUrl, serverUrl)) return null
  return {
    clientId: cachedCredentials.clientId,
    clientSecret: cachedCredentials.clientSecret,
  }
}
