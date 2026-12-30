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
  serverUrl?: string
  username?: string
  fileName: string
  targetUserId: number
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
  username: string
  targetUserId: number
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


export type RenderedPdfPage = { uri: string; width: number; height: number }
export type RenderedPdf = { pages: RenderedPdfPage[]; pageCount: number }

type PdfNativeModule = {
  renderPdf(filePath: string, maxPages: number): Promise<string>
}

const pdfNative = requireOptionalNativeModule<PdfNativeModule>('CaisPdf')

export const isNativePdfAvailable = pdfNative !== null

export const CaisPdf = {
  async renderPdf(filePath: string, maxPages = 50): Promise<RenderedPdf | null> {
    if (!pdfNative) return null
    const raw = await pdfNative.renderPdf(filePath, maxPages)
    const parsed = JSON.parse(raw) as RenderedPdf
    return {
      pages: Array.isArray(parsed.pages) ? parsed.pages : [],
      pageCount: typeof parsed.pageCount === 'number' ? parsed.pageCount : 0,
    }
  },
}

type AppUpdateNativeModule = {
  canInstallPackages(): Promise<boolean>
  openInstallSettings(): Promise<boolean>
  installApk(contentUri: string): Promise<boolean>
}

const appUpdateNative = requireOptionalNativeModule<AppUpdateNativeModule>('CaisAppUpdate')

export const isNativeAppUpdateAvailable = appUpdateNative !== null

export const CaisAppUpdate = {
  async canInstallPackages(): Promise<boolean> {
    if (!appUpdateNative) return false
    return appUpdateNative.canInstallPackages()
  },
  async openInstallSettings(): Promise<boolean> {
    if (!appUpdateNative) return false
    return appUpdateNative.openInstallSettings()
  },
  async installApk(contentUri: string): Promise<boolean> {
    if (!appUpdateNative) {
      throw new Error('Instalar atualização está disponível apenas no app Android.')
    }
    return appUpdateNative.installApk(contentUri)
  },
}
