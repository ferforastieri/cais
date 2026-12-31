import { beginDesktopTransfer } from './desktopTransfers'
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
import { loadOutboxMeta, saveOutboxMeta, scopedKey } from './storage'
import type { AuthConfig, OutboxJob, OutboxMeta, ShareFile, TransferTarget } from './types'
import type { TreeFileDragPayload } from './webDrag'

const FALLBACK_JOBS_KEY = 'cais.fallback.jobs.v2'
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
const fallbackRunning = new Set<string>()
const fallbackWrites = new Map<string, Promise<unknown>>()
const MAX_FALLBACK_UPLOADS = Platform.OS === 'web' || Platform.OS === 'android' ? 2 : Infinity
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

async function loadFallbackJobs(
  config: Pick<AuthConfig, 'serverUrl' | 'username'>,
): Promise<FallbackJob[]> {
  try {
    const raw = await AsyncStorage.getItem(scopedKey(FALLBACK_JOBS_KEY, config))
    if (!raw) return []
    const parsed = JSON.parse(raw) as FallbackJob[]
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

async function saveFallbackJobs(
  config: Pick<AuthConfig, 'serverUrl' | 'username'>,
  jobs: FallbackJob[],
): Promise<void> {
  await AsyncStorage.setItem(scopedKey(FALLBACK_JOBS_KEY, config), JSON.stringify(jobs.slice(-100)))
}

async function writeFallbackJobs<T>(
  config: Pick<AuthConfig, 'serverUrl' | 'username'>,
  mutate: (jobs: FallbackJob[]) => T,
): Promise<T> {
  const key = scopedKey(FALLBACK_JOBS_KEY, config)
  const previous = fallbackWrites.get(key)
  const write = (previous?.catch(() => undefined) ?? Promise.resolve()).then(async () => {
    const jobs = await loadFallbackJobs(config)
    const result = mutate(jobs)
    await saveFallbackJobs(config, jobs)
    return result
  })
  fallbackWrites.set(key, write)
  try {
    return await write
  } finally {
    if (fallbackWrites.get(key) === write) fallbackWrites.delete(key)
  }
}

function publicJob(job: FallbackJob | NativeTransferJob): OutboxJob {
  return {
    id: job.id,
    fileName: job.fileName,
    targetUserId: job.targetUserId,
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
  config: Pick<AuthConfig, 'serverUrl' | 'username'>,
  id: string,
  transform: (job: FallbackJob) => FallbackJob,
): Promise<FallbackJob | null> {
  const updated = await writeFallbackJobs(config, (jobs) => {
    const index = jobs.findIndex((job) => job.id === id)
    const current = jobs[index]
    if (!current || current.status === 'cancelled') return null
    const next = transform(current)
    jobs[index] = next
    return next
  })
  if (!updated) return null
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

export async function loadOutboxJobs(
  config: Pick<AuthConfig, 'serverUrl' | 'username'>,
): Promise<OutboxJob[]> {
  const allNativeJobs = isNativeTransferAvailable
    ? await CaisTransfer.getJobs()
    : []
  const nativeJobs = allNativeJobs.filter((job) => {
    if (!job.username && !job.serverUrl) return true
    const sameUser = !job.username || job.username.toLowerCase() === config.username.toLowerCase()
    const sameServer = !job.serverUrl || job.serverUrl.trim().replace(/\/+$/, '') === config.serverUrl.trim().replace(/\/+$/, '')
    return sameUser && sameServer
  })
  const fallbackJobs = isNativeTransferAvailable ? [] : await loadFallbackJobs(config)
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
    targetUserId: meta.targetUserId,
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
  await writeFallbackJobs(config, (jobs) => {
    const index = jobs.findIndex((item) => item.id === job.id)
    if (index >= 0) jobs.splice(index, 1)
    jobs.push(job)
  })
  emitEvent({ ...publicJob(job), error: '' })
  scheduleFallbackUpload(job.id, config)
}

const fallbackPending = new Map<string, Pick<AuthConfig, 'serverUrl' | 'username'>>()

function scheduleFallbackUpload(id: string, config: Pick<AuthConfig, 'serverUrl' | 'username'>) {
  fallbackPending.set(id, config)
  pumpFallbackUploads()
}

function pumpFallbackUploads() {
  for (const [id, config] of fallbackPending) {
    if (fallbackRunning.size >= MAX_FALLBACK_UPLOADS) return
    if (fallbackRunning.has(id)) continue
    fallbackPending.delete(id)
    fallbackRunning.add(id)
    void runFallbackUpload(id, config)
  }
}

async function runFallbackUpload(
  id: string,
  config: Pick<AuthConfig, 'serverUrl' | 'username'>,
): Promise<void> {
  const finishDesktopTransfer = beginDesktopTransfer()
  try {
    let job = (await loadFallbackJobs(config)).find((item) => item.id === id)
    if (!job || job.status === 'cancelled') return
    const webBlob = Platform.OS === 'web' ? webBlobs.get(id) : undefined
    const file = Platform.OS === 'web' ? null : new File(job.filePath)
    if (Platform.OS === 'web' && !webBlob) {
      await updateFallbackJob(config, id, (current) => ({
        ...current,
        status: 'failed',
        error: 'O arquivo original não está mais disponível. Escolha arquivo de novo para enviar.',
        updatedAt: Date.now(),
      }))
      return
    }
    if (Platform.OS !== 'web' && !file?.exists) {
      await updateFallbackJob(config, id, (current) => ({
        ...current,
        status: 'failed',
        error: 'O arquivo original não está mais disponível.',
        updatedAt: Date.now(),
      }))
      return
    }
    let offset = job.bytesSent
    let retries = 0
    await updateFallbackJob(config, id, (current) => ({
      ...current,
      status: 'uploading',
      error: null,
      updatedAt: Date.now(),
    }))
    const isCancelled = async (): Promise<boolean> => {
      const latest = (await loadFallbackJobs(config)).find((item) => item.id === id)
      return !latest || latest.status === 'cancelled'
    }
    while (offset < job.size) {
      if (await isCancelled()) return
      const length = Math.min(CHUNK_BYTES, job.size - offset)
      const chunk = webBlob
        ? webBlob.slice(offset, offset + length)
        : file!.slice(offset, offset + length)
      try {
        const uploadConfig: AuthConfig = {
          serverUrl: job.serverUrl,
          token: job.token,
          deviceId: job.deviceId,
          deviceName: '',
          username: '',
          role: 'user',
        }
        const result = await uploadChunkBinary(uploadConfig, id, offset, chunk)
        offset = result.transfer.offset
        retries = 0
        if (await isCancelled()) return
        job = (await updateFallbackJob(config, id, (current) => ({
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
            await updateFallbackJob(config, id, (current) => ({
              ...current,
              status: 'failed',
              error: failure.message,
              updatedAt: Date.now(),
            }))
            return
          }
        }
        retries += 1
        await updateFallbackJob(config, id, (current) => ({
          ...current,
          status: 'waiting',
          error: failure instanceof Error ? failure.message : 'Sem conexão com o Cais.',
          updatedAt: Date.now(),
        }))
        await new Promise((resolve) => setTimeout(resolve, Math.min(15_000, 1000 * 2 ** Math.min(retries, 4))))
      }
    }
    if (await isCancelled()) return
    const completeConfig: AuthConfig = {
      serverUrl: job.serverUrl,
      token: job.token,
      deviceId: job.deviceId,
      deviceName: '',
      username: '',
      role: 'user',
    }
    await completeTransfer(completeConfig, id)
    await updateFallbackJob(config, id, (current) => ({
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
    await updateFallbackJob(config, id, (current) => ({
      ...current,
      status: 'failed',
      error: failure instanceof Error ? failure.message : 'Falha no envio.',
      updatedAt: Date.now(),
    }))
  } finally {
    fallbackRunning.delete(id)
    pumpFallbackUploads()
    finishDesktopTransfer()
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
      username: config.username,
      targetUserId: meta.targetUserId,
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
  target: Pick<TransferTarget, 'id' | 'username'>,
): Promise<SendOutcome> {
  const outcome: SendOutcome = { started: [], startedFileIds: [], failures: [] }
  const existingMeta = await loadOutboxMeta(config)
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
          targetUserId: target.id,
          fileName: file.name,
          size,
          mimeType: file.mimeType || blob.type || 'application/octet-stream',
        })
        const meta: OutboxMeta = {
          transferId: transfer.id,
          targetUserId: target.id,
          targetName: target.username,
          fileName: transfer.file_name,
          mimeType: transfer.mime_type,
          size: transfer.size,
          filePath: transfer.id,
          createdAtMs: Date.now(),
        }
        webBlobs.set(transfer.id, blob)
        webBlobs.delete(file.id)
        existingMeta.push(meta)
        await saveOutboxMeta(config, existingMeta)
        await startUploadJob(meta, config)
        outcome.started.push(meta)
        outcome.startedFileIds.push(file.id)
        continue
      }
      copied = await copyToOutbox(file)
      const transfer = await createTransfer(config, {
        targetUserId: target.id,
        fileName: file.name,
        size: copied.size,
        mimeType: file.mimeType,
      })
      const meta: OutboxMeta = {
        transferId: transfer.id,
        targetUserId: target.id,
        targetName: target.username,
        fileName: transfer.file_name,
        mimeType: transfer.mime_type,
        size: transfer.size,
        filePath: copied.file.uri,
        createdAtMs: Date.now(),
      }
      existingMeta.push(meta)
      await saveOutboxMeta(config, existingMeta)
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
    await updateFallbackJob(config, transferId, (current) => ({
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
  const metas = await loadOutboxMeta(config)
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
