export const CLOUDFLARE_ACCESS_REJECTED_MESSAGE =
  'O Cloudflare Access recusou o token. Confira o token e a política Service Auth.'

export const CLOUDFLARE_ACCESS_REQUIRED_MESSAGE =
  'O Cloudflare Access bloqueou o acesso. Configure o Token do Cloudflare Access no login ou em Perfil › Cloudflare Access.'

export const CLOUDFLARE_ACCESS_INVALID_TOKEN_MESSAGE =
  'Cole as duas linhas do Service Token: CF-Access-Client-Id e CF-Access-Client-Secret.'

export interface CloudflareAccess {
  baseUrl: string
  token: string
}

export interface CloudflareAccessCredentials {
  baseUrl: string
  clientId: string
  clientSecret: string
}

export function originOf(url: string): string | null {
  try {
    const parsed = new URL(url.trim())
    if (!parsed.origin || parsed.origin === 'null') return null
    return parsed.origin
  } catch {
    return null
  }
}

/** Só envia o token para a origem à qual ele foi associado. */
export function sameOrigin(left: string, right: string): boolean {
  const leftOrigin = originOf(left)
  const rightOrigin = originOf(right)
  return Boolean(leftOrigin && rightOrigin && leftOrigin === rightOrigin)
}

/**
 * O Cloudflare Access usa dois valores (Client ID e Secret), mas a tela tem um
 * campo único. Aceita o par colado como `client-id:client-secret` ou as duas
 * linhas que o Cloudflare mostra:
 *   CF-Access-Client-Id: ...
 *   CF-Access-Client-Secret: ...
 */
function parseHeaderLines(token: string): { clientId: string; clientSecret: string } | null {
  // Aceita quebra de linha ou espaços entre as linhas: alguns teclados
  // Android colapsam a quebra de linha ao colar em campo de senha.
  const clientId = token.match(/cf-access-client-id\s*:\s*(\S+)/i)?.[1] ?? ''
  const clientSecret = token.match(/cf-access-client-secret\s*:\s*(\S+)/i)?.[1] ?? ''
  if (!clientId || !clientSecret) return null
  return { clientId, clientSecret }
}

export function parseAccessToken(token: string): { clientId: string; clientSecret: string } | null {
  const trimmed = token.trim()
  if (!trimmed) return null

  const headerStyle = /cf-access-client-(id|secret)\s*:/i.test(trimmed)
  if (headerStyle) return parseHeaderLines(trimmed)
  if (trimmed.includes('\n')) return null

  const separator = trimmed.indexOf(':')
  if (separator <= 0 || separator === trimmed.length - 1) return null
  const clientId = trimmed.slice(0, separator).trim()
  const clientSecret = trimmed.slice(separator + 1).trim()
  if (!clientId || !clientSecret) return null
  return { clientId, clientSecret }
}

export function cloudflareAccessHeaders(
  access: Pick<CloudflareAccess, 'token'>,
): Record<string, string> {
  const parsed = parseAccessToken(access.token)
  if (!parsed) return {}
  return {
    'CF-Access-Client-Id': parsed.clientId,
    'CF-Access-Client-Secret': parsed.clientSecret,
  }
}

export function cloudflareAccessBlockMessage(sentToken: boolean): string {
  return sentToken ? CLOUDFLARE_ACCESS_REJECTED_MESSAGE : CLOUDFLARE_ACCESS_REQUIRED_MESSAGE
}

function isCaisErrorJson(data: unknown): boolean {
  return Boolean(
    data &&
      typeof data === 'object' &&
      !Array.isArray(data) &&
      typeof (data as { error?: unknown }).error === 'string',
  )
}

const ACCESS_URL_PATTERN = /cloudflareaccess\.com|\/cdn-cgi\/access\//i
const HTML_PATTERN = /<!doctype\s+html|<html[\s>]|cloudflare\s+access/i
const CLOUDFLARE_HTML_PATTERN =
  /cloudflareaccess\.com|\/cdn-cgi\/access\/|<title[^>]*>\s*cloudflare\s+access/i

export interface CloudflareAccessBlockInput {
  status?: number
  location?: string
  contentType?: string
  data?: unknown
  finalUrl?: string
  expectJson?: boolean
}

/**
 * Resposta do Cloudflare Access: redireciona para o login do Access, devolve
 * HTML ou um 401/403 que não é o JSON de erro do Cais.
 */
export function isCloudflareAccessBlock(input: CloudflareAccessBlockInput): boolean {
  const expectJson = input.expectJson !== false
  if (input.finalUrl && ACCESS_URL_PATTERN.test(input.finalUrl)) return true
  if (input.location && ACCESS_URL_PATTERN.test(input.location)) return true
  if (expectJson && input.contentType && /text\/html/i.test(input.contentType)) return true
  if (typeof input.data === 'string') {
    if (expectJson && HTML_PATTERN.test(input.data)) return true
    if (!expectJson && CLOUDFLARE_HTML_PATTERN.test(input.data)) return true
  }
  if ((input.status === 401 || input.status === 403) && !isCaisErrorJson(input.data)) {
    return true
  }
  return false
}

export async function isCloudflareAccessBlockResponse(
  response: Response,
  options: { expectJson?: boolean } = {},
): Promise<boolean> {
  const expectJson = options.expectJson !== false
  const status = response.status
  const location = response.headers?.get?.('location') ?? ''
  const contentType = response.headers?.get?.('content-type') ?? ''
  const finalUrl = typeof response.url === 'string' ? response.url : ''
  if (response.type === 'opaqueredirect') return true

  if (location && ACCESS_URL_PATTERN.test(location)) return true
  if (finalUrl && ACCESS_URL_PATTERN.test(finalUrl)) return true
  if (expectJson && /text\/html/i.test(contentType)) return true

  if (status === 401 || status === 403) {
    let data: unknown = undefined
    try {
      const text = await response.clone().text()
      if (!text) data = ''
      else {
        try {
          data = JSON.parse(text)
        } catch {
          data = text
        }
      }
    } catch {
      data = undefined
    }
    return isCloudflareAccessBlock({
      status,
      location,
      contentType,
      data,
      finalUrl,
      expectJson,
    })
  }

  if (!expectJson && /text\/html/i.test(contentType)) {
    try {
      const text = await response.clone().text()
      if (CLOUDFLARE_HTML_PATTERN.test(text)) return true
    } catch {
      // Sem corpo inspecionável; segue o fluxo normal do arquivo.
    }
  }
  return false
}
