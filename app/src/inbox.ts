import { Directory, File, Paths } from 'expo-file-system'
import { Platform } from 'react-native'
import {
  ackTransfer,
  authHeadersForConfig,
  listInbox,
  transferDownloadUrl,
  type ApiError,
} from './api'
import { downloadServerFileTo } from './download'
import { sanitizeName } from './format'
import { presentLocalNotification } from './notifications'
import {
  accountScopeSlug,
  loadConfig,
  loadLocalInbox,
  loadNotifiedInbox,
  saveLocalInbox,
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
): Promise<File> {
  const destination = localPathForTransfer(config, transfer)
  const headers = await authHeadersForConfig(config)
  const downloaded = await downloadServerFileTo(
    transferDownloadUrl(config, transfer.id),
    headers,
    destination,
  )
  return downloaded
}

export async function confirmIncomingTransfer(
  config: AuthConfig,
  transferId: string,
): Promise<void> {
  try {
    await ackTransfer(config, transferId)
  } catch {
    // A confirmação é por aparelho; o próximo acesso tenta de novo.
  }
}

export async function cacheIncomingTransfer(
  config: AuthConfig,
  transfer: Transfer,
  file: File,
): Promise<LocalInboxItem[]> {
  const local = await loadLocalInbox(config)
  const existing = local.find((item) => item.transferId === transfer.id)
  const item: LocalInboxItem = {
    transferId: transfer.id,
    fileName: transfer.file_name,
    mimeType: transfer.mime_type || 'application/octet-stream',
    size: transfer.size,
    senderName: transfer.sender_name,
    receivedAtMs: transfer.received_at_ms ?? Date.now(),
    localPath: file.uri,
    savedToDownloadsUri: existing?.savedToDownloadsUri ?? null,
  }
  const next = [item, ...local.filter((current) => current.transferId !== transfer.id)]
  await saveLocalInbox(config, next)
  return next
}

export type SyncInboxResult = {
  /** Sempre vazio: a sincronização só busca metadados e nunca baixa em lote. */
  downloaded: LocalInboxItem[]
  pending: Transfer[]
  error: string | null
}

/**
 * Consulta apenas metadados das transferências ainda não confirmadas neste
 * aparelho/cliente. Os bytes só são baixados quando a pessoa toca em Baixar,
 * Abrir ou Compartilhar. Notificações locais são deduplicadas por conta.
 */
export async function syncInbox(options: { notify: boolean }): Promise<SyncInboxResult> {
  const config = await loadConfig()
  if (!config || Platform.OS === 'web') {
    return { downloaded: [], pending: [], error: null }
  }
  let pending: Transfer[] = []
  try {
    pending = await listInbox(config)
  } catch (failure) {
    return {
      downloaded: [],
      pending: [],
      error: failure instanceof Error ? failure.message : 'Não foi possível consultar o servidor.',
    }
  }

  if (options.notify && pending.length > 0) {
    const notified = await loadNotifiedInbox(config)
    const seen = new Set(notified)
    let changed = false
    for (const transfer of pending) {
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
    if (changed) await saveNotifiedInbox(config, notified)
  }
  return { downloaded: [], pending, error: null }
}

export async function removeLocalInboxItem(
  config: Pick<AuthConfig, 'serverUrl' | 'username'>,
  transferId: string,
): Promise<LocalInboxItem[]> {
  const items = await loadLocalInbox(config)
  const kept: LocalInboxItem[] = []
  for (const item of items) {
    if (item.transferId === transferId) {
      try {
        const file = new File(item.localPath)
        if (file.exists) file.delete()
      } catch {
        // Arquivo já removido.
      }
    } else {
      kept.push(item)
    }
  }
  await saveLocalInbox(config, kept)
  return kept
}

// Mantém a API de erro disponível para quem tipa as falhas do sync.
export type { ApiError }
