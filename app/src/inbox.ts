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
import { loadConfig, loadLocalInbox, saveLocalInbox } from './storage'
import type { AuthConfig, LocalInboxItem, Transfer } from './types'

function inboxDirectory(): Directory {
  const directory = new Directory(Paths.document, 'inbox')
  directory.create({ intermediates: true, idempotent: true })
  return directory
}

export function localPathForTransfer(transfer: Transfer): File {
  const directory = inboxDirectory()
  const name = `${transfer.id.slice(0, 8)}-${sanitizeName(transfer.file_name)}`
  return new File(directory, name)
}

export async function downloadIncomingTransfer(
  config: AuthConfig,
  transfer: Transfer,
): Promise<File> {
  const destination = localPathForTransfer(transfer)
  const headers = await authHeadersForConfig(config)
  const downloaded = await downloadServerFileTo(
    transferDownloadUrl(config, transfer.id),
    headers,
    destination,
  )
  return downloaded
}

export type SyncInboxResult = {
  downloaded: LocalInboxItem[]
  pending: Transfer[]
  error: string | null
}

/**
 * Baixa e confirma as transferências pendentes para este aparelho.
 *
 * Usado ao abrir o app, ao tocar numa notificação e nos trabalhos de fundo
 * (WorkManager/BGTaskScheduler e push silencioso). Os arquivos ficam no
 * diretório privado do app até o usuário abrir, compartilhar ou salvar em
 * Downloads.
 */
export async function syncInbox(options: { notify: boolean }): Promise<SyncInboxResult> {
  const config = await loadConfig()
  if (!config || Platform.OS === 'web') {
    return { downloaded: [], pending: [], error: null }
  }
  const downloaded: LocalInboxItem[] = []
  let pending: Transfer[] = []
  let error: string | null = null
  try {
    pending = await listInbox(config)
  } catch (failure) {
    return {
      downloaded: [],
      pending: [],
      error: failure instanceof Error ? failure.message : 'Não foi possível consultar o servidor.',
    }
  }

  const local = await loadLocalInbox()
  const known = new Set(local.map((item) => item.transferId))
  for (const transfer of pending) {
    if (known.has(transfer.id)) {
      try {
        await ackTransfer(config, transfer.id)
      } catch {
        // Se já foi confirmado no servidor, o próximo sync ignora.
      }
      continue
    }
    try {
      const file = await downloadIncomingTransfer(config, transfer)
      await ackTransfer(config, transfer.id)
      const item: LocalInboxItem = {
        transferId: transfer.id,
        fileName: transfer.file_name,
        mimeType: transfer.mime_type || 'application/octet-stream',
        size: transfer.size,
        senderName: transfer.sender_name,
        receivedAtMs: Date.now(),
        localPath: file.uri,
        savedToDownloadsUri: null,
      }
      local.unshift(item)
      known.add(transfer.id)
      await saveLocalInbox(local)
      downloaded.push(item)
      if (options.notify) {
        await presentLocalNotification(
          'Arquivo recebido',
          `${transfer.file_name} chegou de ${transfer.sender_name}`,
          { type: 'cais_transfer', transfer_id: transfer.id },
        )
      }
    } catch (failure) {
      const apiError = failure as ApiError
      if (apiError?.code === 'cloudflare_access') {
        error = apiError.message
        break
      }
      if (apiError?.status === 401) {
        error = 'Sessão expirada. Entre no Cais novamente para baixar os arquivos.'
        break
      }
      error = failure instanceof Error ? failure.message : 'Falha ao baixar um arquivo.'
    }
  }
  return { downloaded, pending, error }
}

export async function removeLocalInboxItem(transferId: string): Promise<LocalInboxItem[]> {
  const items = await loadLocalInbox()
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
  await saveLocalInbox(kept)
  return kept
}
