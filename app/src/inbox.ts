import { Directory, File, Paths } from 'expo-file-system'
import { Platform } from 'react-native'
import {
  ackTransfer,
  authHeadersForConfig,
  listInbox,
  transferDownloadUrl,
  type ApiError,
} from './api'
import { downloadServerFileTo, type DownloadProgress } from './download'
import { sanitizeName } from './format'
import { presentLocalNotification } from './notifications'
import {
  accountScope,
  accountScopeSlug,
  loadConfig,
  loadLocalInbox,
  loadNotifiedInbox,
  updateLocalInbox,
  saveNotifiedInbox,
} from './storage'
import type { AuthConfig, LocalInboxItem, Transfer } from './types'

function inboxDirectory(config: Pick<AuthConfig, 'serverUrl' | 'username'>): Directory {
  const base = new Directory(Paths.document, 'inbox')
  const directory = new Directory(base, accountScopeSlug(config))
  directory.create({ intermediates: true, idempotent: true })
  return directory
}

export function localPathForTransfer(
  config: Pick<AuthConfig, 'serverUrl' | 'username'>,
  transfer: Transfer,
): File {
  const directory = inboxDirectory(config)
  const name = `${transfer.id.slice(0, 8)}-${sanitizeName(transfer.file_name)}`
  return new File(directory, name)
}

/** Baixa os bytes sob demanda para o cache privado do app (usado em Abrir). */
export async function downloadIncomingTransfer(
  config: AuthConfig,
  transfer: Transfer,
  onProgress?: DownloadProgress,
  signal?: AbortSignal,
): Promise<File> {
  const destination = localPathForTransfer(config, transfer)
  if (Platform.OS === 'android') {
    const cached = (await loadLocalInbox(config)).find((item) => item.transferId === transfer.id)
    if (cached?.localPath === destination.uri && destination.exists && destination.size === transfer.size) {
      return destination
    }
  }
  const headers = await authHeadersForConfig(config)
  try {
    return await downloadServerFileTo(transferDownloadUrl(config, transfer.id), headers, destination, onProgress, transfer.size, signal)
  } catch (error) {
    try {
      if (destination.exists) destination.delete()
    } catch {
      // Mantém a falha da transferência se o sistema impedir a limpeza.
    }
    throw error
  }
}

export async function confirmIncomingTransfer(
  config: AuthConfig,
  transferId: string,
): Promise<boolean> {
  try {
    await ackTransfer(config, transferId)
    return true
  } catch {
    // A confirmação é por aparelho; o próximo acesso tenta de novo.
    return false
  }
}

export async function cacheIncomingTransfer(
  config: AuthConfig,
  transfer: Transfer,
  file: File,
  savedToDownloadsUri?: string,
): Promise<LocalInboxItem[]> {
  return updateLocalInbox(config, (local) => {
    const existing = local.find((item) => item.transferId === transfer.id)
    const item: LocalInboxItem = {
      transferId: transfer.id,
      fileName: transfer.file_name,
      mimeType: transfer.mime_type || 'application/octet-stream',
      size: transfer.size,
      senderName: transfer.sender_name,
      availableAtMs: transfer.completed_at_ms ?? existing?.availableAtMs ?? existing?.receivedAtMs ??
        transfer.received_at_ms ?? transfer.updated_at_ms ?? transfer.created_at_ms,
      receivedAtMs: existing?.receivedAtMs ?? transfer.received_at_ms ?? Date.now(),
      localPath: file.uri,
      savedToDownloadsUri: savedToDownloadsUri ?? existing?.savedToDownloadsUri ?? null,
    }
    return [item, ...local.filter((current) => current.transferId !== transfer.id)]
  })
}

export type SyncInboxResult = {
  /** Sempre vazio: a sincronização só busca metadados e nunca baixa em lote. */
  downloaded: LocalInboxItem[]
  pending: Transfer[]
  error: string | null
}

const inboxSyncs = new Map<string, {
  token: string
  prefs: { notify: boolean; arrivals: Set<string> }
  result: Promise<SyncInboxResult>
}>()

/**
 * Consulta apenas metadados das transferências ainda não confirmadas neste
 * aparelho/cliente. Os bytes só são baixados quando a pessoa toca em Baixar,
 * Abrir ou Compartilhar. Notificações locais são deduplicadas por conta.
 */
export async function syncInbox(options: { notify: boolean; arrival?: string }): Promise<SyncInboxResult> {
  const config = await loadConfig()
  if (!config || Platform.OS === 'web') {
    return { downloaded: [], pending: [], error: null }
  }
  const scope = accountScope(config)
  if (Platform.OS !== 'android') return syncForSession(config, { notify: options.notify, arrivals: new Set() })
  const inFlight = inboxSyncs.get(scope)
  if (inFlight?.token === config.token) {
    inFlight.prefs.notify ||= options.notify
    if (options.arrival) inFlight.prefs.arrivals.add(options.arrival)
    return inFlight.result
  }
  const prefs = { notify: options.notify, arrivals: new Set<string>() }
  const run = { token: config.token, prefs, result: syncForSession(config, prefs) }
  inboxSyncs.set(scope, run)
  try {
    return await run.result
  } finally {
    if (inboxSyncs.get(scope) === run) inboxSyncs.delete(scope)
  }

  async function syncForSession(session: AuthConfig, prefs: { notify: boolean; arrivals: Set<string> }): Promise<SyncInboxResult> {
    let pending: Transfer[] = []
    try {
      pending = await listInbox(session)
      const ids = new Set(pending.map((transfer) => transfer.id))
      if ([...prefs.arrivals].some((id) => !ids.has(id))) {
        const current = await loadConfig()
        if (current?.token === session.token && accountScope(current) === scope) {
          pending = await listInbox(session)
        }
      }
    } catch (failure) {
      return {
        downloaded: [],
        pending: [],
        error: failure instanceof Error ? failure.message : 'Não foi possível consultar o servidor.',
      }
    }

    if (prefs.notify && pending.length > 0) {
      const notified = await loadNotifiedInbox(session)
      const seen = new Set(notified)
      let changed = false
      for (const transfer of pending) {
        if (Platform.OS === 'android') {
          const current = await loadConfig()
          if (!current || current.token !== session.token || accountScope(current) !== scope) break
        }
        if (seen.has(transfer.id)) continue
        seen.add(transfer.id)
        notified.push(transfer.id)
        changed = true
        try {
          await presentLocalNotification(
            'Arquivo recebido',
            `${transfer.file_name} chegou de ${transfer.sender_name}`,
            { type: 'cais_transfer', transfer_id: transfer.id },
          )
        } catch {
          // Sem permissão de notificação, o Histórico continua mostrando o item.
        }
      }
      if (changed) await saveNotifiedInbox(session, notified)
    }
    return { downloaded: [], pending, error: null }
  }
}

export async function removeLocalInboxItem(
  config: Pick<AuthConfig, 'serverUrl' | 'username'>,
  transferId: string,
): Promise<LocalInboxItem[]> {
  return updateLocalInbox(config, (items) => items.filter((item) => {
    if (item.transferId !== transferId) return true
    try {
      const file = new File(item.localPath)
      if (file.exists) file.delete()
    } catch {
      // Arquivo já removido.
    }
    return false
  }))
}

// Mantém a API de erro disponível para quem tipa as falhas do sync.
export type { ApiError }
