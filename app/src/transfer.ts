import AsyncStorage from '@react-native-async-storage/async-storage'
import * as DocumentPicker from 'expo-document-picker'
import { Directory, File, Paths } from 'expo-file-system'
import { Platform } from 'react-native'
import {
  CaisTransfer,
  isNativeTransferAvailable,
  type NativeTransferJob,
  type TransferEvent,
} from '../modules/cais-transfer'
import {
  ApiError,
  apiUrl,
  authHeaders,
  cancelTransferRemote,
  completeTransfer,
  createTransfer,
  rawUrl,
  serverFetch,
  uploadChunkBinary,
} from './api'
import { cloudflareAccessCredentialsForServer } from './cloudflareAccess'
import { sanitizeName } from './format'
import { loadOutboxMeta, saveOutboxMeta } from './storage'
import type { AuthConfig, Device, OutboxJob, OutboxMeta, ShareFile } from './types'
import type { TreeFileDragPayload } from './webDrag'

const FALLBACK_JOBS_KEY = 'cais.fallback.jobs.v1'
const CHUNK_BYTES = 4 * 1024 * 1024

type FallbackJob = OutboxJob & {
  serverUrl: string
  token: string
  deviceId: string
  filePath: string
}

type JobListener = (event: TransferEvent) => void
const jobListeners = new Set<JobListener>()
let nativeSubscription: { remove(): void } | null = null
let fallbackRunning = new Set<string>()
/// No navegador o File/Blob fica em memória enquanto a página está aberta;
/// o job persistido guarda o progresso e o servidor recebe os blocos.
const webBlobs = new Map<string, Blob>()

function emitEvent(event: TransferEvent): void {
  for (const listener of jobListeners) {
    try {
      listener(event)
    } catch {
      // Listener com erro não interrompe os outros.
    }
  }
}

export function subscribeTransferEvents(listener: JobListener): () => void {
  jobListeners.add(listener)
  if (isNativeTransferAvailable && !nativeSubscription) {
    nativeSubscription = CaisTransfer.addListener((event) => emitEvent(event))
  }
  return () => {
    jobListeners.delete(listener)
  }
}

async function loadFallbackJobs(): Promise<FallbackJob[]> {
  try {
    const raw = await AsyncStorage.getItem(FALLBACK_JOBS_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as FallbackJob[]
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

async function saveFallbackJobs(jobs: FallbackJob[]): Promise<void> {
  await AsyncStorage.setItem(FALLBACK_JOBS_KEY, JSON.stringify(jobs.slice(-100)))
}

function publicJob(job: FallbackJob | NativeTransferJob): OutboxJob {
  return {
    id: job.id,
    fileName: job.fileName,
    targetDeviceId: job.targetDeviceId,
    targetName: job.targetName,
    mimeType: job.mimeType,
    size: job.size,
    bytesSent: job.bytesSent,
    status: job.status,
    error: job.error,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    completedAt: job.completedAt,
  }
}

async function updateFallbackJob(
  id: string,
  transform: (job: FallbackJob) => FallbackJob,
): Promise<FallbackJob | null> {
  const jobs = await loadFallbackJobs()
  const index = jobs.findIndex((job) => job.id === id)
  if (index < 0) return null
  const current = jobs[index]
  if (!current) return null
  const updated = transform(current)
  jobs[index] = updated
  await saveFallbackJobs(jobs)
  emitEvent({
    id: updated.id,
    fileName: updated.fileName,
    targetName: updated.targetName,
    size: updated.size,
    bytesSent: updated.bytesSent,
    status: updated.status,
    error: updated.error ?? '',
    updatedAt: updated.updatedAt,
  })
  return updated
}

export async function loadOutboxJobs(): Promise<OutboxJob[]> {
  const nativeJobs = isNativeTransferAvailable
    ? await CaisTransfer.getJobs()
    : []
  const fallbackJobs = isNativeTransferAvailable ? [] : await loadFallbackJobs()
  const merged = new Map<string, OutboxJob>()
  for (const job of [...nativeJobs, ...fallbackJobs]) {
    merged.set(job.id, publicJob(job))
  }
  return Array.from(merged.values()).sort((left, right) => right.createdAt - left.createdAt)
}

export async function pickFiles(): Promise<ShareFile[]> {
  const result = await DocumentPicker.getDocumentAsync({
    multiple: true,
    copyToCacheDirectory: true,
  })
  if (result.canceled) return []
  const files: ShareFile[] = []
  for (const [index, asset] of result.assets.entries()) {
    let blob: Blob | undefined = Platform.OS === 'web' ? asset.file : undefined
    if (Platform.OS === 'web' && !blob && asset.uri) {
      try {
        blob = await (await fetch(asset.uri)).blob()
      } catch {
        blob = undefined
      }
    }
    const file: ShareFile = {
      id: `${Date.now()}-${index}-${asset.uri}`,
      name: sanitizeName(asset.name || 'arquivo'),
      uri: asset.uri,
      mimeType: asset.mimeType || blob?.type || 'application/octet-stream',
      size: asset.size ?? blob?.size ?? 0,
      temporary: true,
    }
    if (Platform.OS === 'web' && blob) webBlobs.set(file.id, blob)
    files.push(file)
  }
  return files
}

/** Lê um arquivo do servidor para a fila de envio do navegador (arrastado da barra). */
export async function shareFileFromServer(input: TreeFileDragPayload): Promise<ShareFile> {
  if (Platform.OS !== 'web') {
    throw new Error('Arrastar arquivos da barra está disponível no navegador.')
  }
  const url = apiUrl(rawUrl(input.root, input.path))
  const response = await serverFetch(url, { headers: authHeaders() })
  if (!response.ok) {
    throw new Error('Não foi possível ler o arquivo selecionado.')
  }
  const blob = await response.blob()
  const id = `tree-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const mimeType = blob.type.split(';')[0]?.trim() || 'application/octet-stream'
  const file: ShareFile = {
    id,
    name: sanitizeName(input.name || 'arquivo'),
    uri: url,
    mimeType,
    size: blob.size || input.size || 0,
    temporary: true,
  }
  webBlobs.set(id, blob)
  return file
}

async function copyToOutbox(file: ShareFile): Promise<{ file: File; size: number }> {
  if (Platform.OS === 'web') {
    throw new Error('O envio de arquivos está disponível no app Android e iOS.')
  }
  const directory = new Directory(Paths.document, 'outbox')
  directory.create({ intermediates: true, idempotent: true })
  const safeName = sanitizeName(file.name)
  const destination = new File(
    directory,
    `${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${safeName}`,
  )
  const source = new File(file.uri)
  if (!source.exists) {
    throw new Error(`O arquivo ${safeName} não está mais disponível.`)
  }
  await source.copy(destination)
  const size = destination.size || file.size || source.size || 0
  return { file: destination, size }
}

async function startFallbackUpload(meta: OutboxMeta, config: AuthConfig): Promise<void> {
  const now = Date.now()
  const job: FallbackJob = {
    id: meta.transferId,
    fileName: meta.fileName,
    targetDeviceId: meta.targetDeviceId,
    targetName: meta.targetName,
    mimeType: meta.mimeType,
    size: meta.size,
    bytesSent: 0,
    status: 'queued',
    error: null,
    createdAt: meta.createdAtMs,
    updatedAt: now,
    completedAt: null,
    serverUrl: config.serverUrl,
    token: config.token,
    deviceId: config.deviceId,
    filePath: meta.filePath,
  }
  const jobs = await loadFallbackJobs()
  const filtered = jobs.filter((item) => item.id !== job.id)
  filtered.push(job)
  await saveFallbackJobs(filtered)
  emitEvent({ ...publicJob(job), error: '' })
  void runFallbackUpload(job.id)
}

const fallbackPending = new Set<string>()
async function runFallbackUpload(id: string): Promise<void> {
  if (fallbackRunning.has(id)) {
    fallbackPending.add(id)
    return
  }
  fallbackRunning.add(id)
  try {
    let job = (await loadFallbackJobs()).find((item) => item.id === id)
    if (!job) return
    const webBlob = Platform.OS === 'web' ? webBlobs.get(id) : undefined
    const file = Platform.OS === 'web' ? null : new File(job.filePath)
    if (Platform.OS === 'web' && !webBlob) {
      await updateFallbackJob(id, (current) => ({
        ...current,
        status: 'failed',
        error: 'O arquivo original não está mais disponível. Escolha arquivo de novo para enviar.',
        updatedAt: Date.now(),
      }))
      return
    }
    if (Platform.OS !== 'web' && !file?.exists) {
      await updateFallbackJob(id, (current) => ({
        ...current,
        status: 'failed',
        error: 'O arquivo original não está mais disponível.',
        updatedAt: Date.now(),
      }))
      return
    }
    let offset = job.bytesSent
    let retries = 0
    await updateFallbackJob(id, (current) => ({
      ...current,
      status: 'uploading',
      error: null,
      updatedAt: Date.now(),
    }))
    const isCancelled = async (): Promise<boolean> => {
      const latest = (await loadFallbackJobs()).find((item) => item.id === id)
      return !latest || latest.status === 'cancelled'
    }
    while (offset < job.size) {
      if (await isCancelled()) return
      const length = Math.min(CHUNK_BYTES, job.size - offset)
      const chunk = webBlob
        ? webBlob.slice(offset, offset + length)
        : file!.slice(offset, offset + length)
      try {
        const config: AuthConfig = {
          serverUrl: job.serverUrl,
          token: job.token,
          deviceId: job.deviceId,
          deviceName: '',
          username: '',
          role: 'user',
        }
        const result = await uploadChunkBinary(config, id, offset, chunk)
        offset = result.transfer.offset
        retries = 0
        if (await isCancelled()) return
        job = (await updateFallbackJob(id, (current) => ({
          ...current,
          status: 'uploading',
          bytesSent: offset,
          error: null,
          updatedAt: Date.now(),
        }))) ?? job
      } catch (failure) {
        if (await isCancelled()) return
        if (failure instanceof ApiError) {
          if (failure.status === 409 && typeof failure.offset === 'number') {
            offset = failure.offset
            continue
          }
          if (failure.status >= 400 && failure.status < 500) {
            await updateFallbackJob(id, (current) => ({
              ...current,
              status: 'failed',
              error: failure.message,
              updatedAt: Date.now(),
            }))
            return
          }
        }
        retries += 1
        await updateFallbackJob(id, (current) => ({
          ...current,
          status: 'waiting',
          error: failure instanceof Error ? failure.message : 'Sem conexão com o Cais.',
          updatedAt: Date.now(),
        }))
        await new Promise((resolve) => setTimeout(resolve, Math.min(15_000, 1000 * 2 ** Math.min(retries, 4))))
      }
    }
    if (await isCancelled()) return
    const config: AuthConfig = {
      serverUrl: job.serverUrl,
      token: job.token,
      deviceId: job.deviceId,
      deviceName: '',
      username: '',
      role: 'user',
    }
    await completeTransfer(config, id)
    await updateFallbackJob(id, (current) => ({
      ...current,
      status: 'completed',
      bytesSent: current.size,
      error: null,
      updatedAt: Date.now(),
      completedAt: Date.now(),
    }))
    webBlobs.delete(id)
    try {
      if (file?.exists) file.delete()
    } catch {
      // Limpeza best effort.
    }
  } catch (failure) {
    await updateFallbackJob(id, (current) => ({
      ...current,
      status: 'failed',
      error: failure instanceof Error ? failure.message : 'Falha no envio.',
      updatedAt: Date.now(),
    }))
  } finally {
    fallbackRunning = new Set(Array.from(fallbackRunning).filter((item) => item !== id))
    if (fallbackPending.delete(id)) void runFallbackUpload(id)
  }
}

export async function startUploadJob(meta: OutboxMeta, config: AuthConfig): Promise<void> {
  if (isNativeTransferAvailable && Platform.OS === 'android') {
    const access = await cloudflareAccessCredentialsForServer(config.serverUrl)
    const started = await CaisTransfer.startUpload({
      id: meta.transferId,
      serverUrl: config.serverUrl,
      token: config.token,
      deviceId: config.deviceId,
      targetDeviceId: meta.targetDeviceId,
      targetName: meta.targetName,
      filePath: meta.filePath,
      fileName: meta.fileName,
      mimeType: meta.mimeType,
      size: meta.size,
      ...(access
        ? { accessClientId: access.clientId, accessClientSecret: access.clientSecret }
        : {}),
    })
    if (!started) {
      throw new Error('Não foi possível iniciar o envio em segundo plano.')
    }
    return
  }
  await startFallbackUpload(meta, config)
}

export type SendOutcome = {
  started: OutboxMeta[]
  startedFileIds: string[]
  failures: string[]
}

export async function sendFilesToDevice(
  config: AuthConfig,
  files: ShareFile[],
  target: Pick<Device, 'id' | 'username' | 'name'>,
): Promise<SendOutcome> {
  const outcome: SendOutcome = { started: [], startedFileIds: [], failures: [] }
  const existingMeta = await loadOutboxMeta()
  for (const file of files) {
    let copied: { file: File; size: number } | null = null
    try {
      if (Platform.OS === 'web') {
        const blob = webBlobs.get(file.id)
        if (!blob) {
          throw new Error('O arquivo não está mais disponível. Escolha o arquivo de novo.')
        }
        const size = blob.size || file.size
        const transfer = await createTransfer(config, {
          targetDeviceId: target.id,
          fileName: file.name,
          size,
          mimeType: file.mimeType || blob.type || 'application/octet-stream',
        })
        const meta: OutboxMeta = {
          transferId: transfer.id,
          targetDeviceId: target.id,
          targetName: target.username || target.name,
          fileName: transfer.file_name,
          mimeType: transfer.mime_type,
          size: transfer.size,
          filePath: transfer.id,
          createdAtMs: Date.now(),
        }
        webBlobs.set(transfer.id, blob)
        webBlobs.delete(file.id)
        existingMeta.push(meta)
        await saveOutboxMeta(existingMeta)
        await startUploadJob(meta, config)
        outcome.started.push(meta)
        outcome.startedFileIds.push(file.id)
        continue
      }
      copied = await copyToOutbox(file)
      const transfer = await createTransfer(config, {
        targetDeviceId: target.id,
        fileName: file.name,
        size: copied.size,
        mimeType: file.mimeType,
      })
      const meta: OutboxMeta = {
        transferId: transfer.id,
        targetDeviceId: target.id,
        targetName: target.username || target.name,
        fileName: transfer.file_name,
        mimeType: transfer.mime_type,
        size: transfer.size,
        filePath: copied.file.uri,
        createdAtMs: Date.now(),
      }
      existingMeta.push(meta)
      await saveOutboxMeta(existingMeta)
      await startUploadJob(meta, config)
      outcome.started.push(meta)
      outcome.startedFileIds.push(file.id)
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : 'Falha ao iniciar o envio.'
      outcome.failures.push(`${file.name}: ${message}`)
      if (copied) {
        try {
          if (copied.file.exists) copied.file.delete()
        } catch {
          // Limpeza best effort.
        }
      }
    }
  }
  return outcome
}

export async function cancelOutboxJob(config: AuthConfig, transferId: string): Promise<void> {
  if (isNativeTransferAvailable) {
    await CaisTransfer.cancelUpload(transferId)
  } else {
    await updateFallbackJob(transferId, (current) => ({
      ...current,
      status: 'cancelled',
      error: 'Envio cancelado.',
      updatedAt: Date.now(),
    }))
  }
  try {
    await cancelTransferRemote(config, transferId)
  } catch {
    // Cancelar localmente já interrompe o envio; o servidor limpa na expiração.
  }
}

export async function retryOutboxJob(config: AuthConfig, transferId: string): Promise<boolean> {
  const metas = await loadOutboxMeta()
  const meta = metas.find((item) => item.transferId === transferId)
  if (!meta) return false
  if (Platform.OS === 'web') {
    if (!webBlobs.has(transferId)) return false
  } else {
    const file = new File(meta.filePath)
    if (!file.exists) return false
  }
  if (isNativeTransferAvailable) {
    // Remove o estado falho e reenfileira preservando o offset do servidor.
    await CaisTransfer.cancelUpload(transferId)
  }
  await startUploadJob(meta, config)
  return true
}
