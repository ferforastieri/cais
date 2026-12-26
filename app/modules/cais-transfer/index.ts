import { requireOptionalNativeModule, type EventSubscription } from 'expo-modules-core'

export type TransferJobStatus =
  | 'queued'
  | 'uploading'
  | 'waiting'
  | 'completed'
  | 'failed'
  | 'cancelled'

export type NativeTransferJob = {
  id: string
  fileName: string
  targetDeviceId: string
  targetName: string
  mimeType: string
  size: number
  bytesSent: number
  status: TransferJobStatus
  error: string | null
  createdAt: number
  updatedAt: number
  completedAt: number | null
}

export type StartUploadOptions = {
  id: string
  serverUrl: string
  token: string
  deviceId: string
  targetDeviceId: string
  targetName: string
  filePath: string
  fileName: string
  mimeType: string
  size: number
  /** Cabeçalhos do Cloudflare Access só para a origem de `serverUrl`. */
  accessClientId?: string
  accessClientSecret?: string
}

export type TransferEvent = Partial<NativeTransferJob> & { id: string }

type NativeModule = {
  startUpload(optionsJson: string): Promise<boolean>
  cancelUpload(transferId: string): Promise<boolean>
  getJobs(): Promise<string>
  saveToDownloads(path: string, fileName: string, mimeType: string): Promise<string>
  addListener(eventName: 'onTransferEvent', listener: (event: TransferEvent) => void): EventSubscription
}

const native = requireOptionalNativeModule<NativeModule>('CaisTransfer')

export const isNativeTransferAvailable = native !== null

export const CaisTransfer = {
  async startUpload(options: StartUploadOptions): Promise<boolean> {
    if (!native) return false
    return native.startUpload(JSON.stringify(options))
  },
  async cancelUpload(transferId: string): Promise<boolean> {
    if (!native) return false
    return native.cancelUpload(transferId)
  },
  async getJobs(): Promise<NativeTransferJob[]> {
    if (!native) return []
    try {
      const raw = await native.getJobs()
      const parsed = JSON.parse(raw) as NativeTransferJob[]
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  },
  async saveToDownloads(path: string, fileName: string, mimeType: string): Promise<string> {
    if (!native) throw new Error('Salvar em Downloads está disponível apenas no app Android.')
    return native.saveToDownloads(path, fileName, mimeType)
  },
  addListener(listener: (event: TransferEvent) => void): EventSubscription | null {
    if (!native) return null
    return native.addListener('onTransferEvent', listener)
  },
}
