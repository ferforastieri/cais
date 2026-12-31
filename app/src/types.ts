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

export type LocalInboxItem = {
  transferId: string
  fileName: string
  mimeType: string
  size: number
  senderName: string
  availableAtMs?: number
  receivedAtMs: number
  localPath: string
  savedToDownloadsUri: string | null
}

export type OutboxMeta = {
  transferId: string
  targetUserId: number
  targetName: string
  fileName: string
  mimeType: string
  size: number
  filePath: string
  createdAtMs: number
}

export type OutboxJobStatus = 'queued' | 'uploading' | 'waiting' | 'completed' | 'failed' | 'cancelled'

export type OutboxJob = {
  id: string
  fileName: string
  targetUserId: number
  targetName: string
  mimeType: string
  size: number
  bytesSent: number
  status: OutboxJobStatus
  error: string | null
  createdAt: number
  updatedAt: number
  completedAt: number | null
}

export type ShareFile = {
  id: string
  name: string
  uri: string
  mimeType: string
  size: number
  temporary: boolean
}

export type DownloadFeedback = {
  text: string
  tone: 'success' | 'error' | 'progress'
  percent?: number | null
}

export type DownloadFileAction = (
  root: string,
  path: string,
  name: string,
  size: number,
) => Promise<'canceled' | void>


export type ReceivedDownload = { id: string; item: LocalInboxItem } | { id: string; transfer: Transfer }
export type ReceivedBatch = { day: string; total: number; done: number; running: boolean; failed: ReceivedDownload[]; canceled: ReceivedDownload[] }
