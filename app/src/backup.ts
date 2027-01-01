import { BackupIndex, mediaExtension } from './backupIndex'
import AsyncStorage from '@react-native-async-storage/async-storage'
import { sha256 } from '@noble/hashes/sha256'
import { bytesToHex } from '@noble/hashes/utils'
import * as Network from 'expo-network'
import { Platform } from 'react-native'
import { authHeadersForConfig, serverFetch, type UploadSource } from './api'
import { accountScope, loadConfig } from './storage'
import { files } from './backupFolders'
import type { AuthConfig } from './types'

export type Folder = { id: string; name: string }
export type Item = Folder & {
  modified: number
  captured?: number
  size?: number
  open: () => Promise<UploadSource>
}
export type Options = { folders: Folder[]; active: boolean; mobile: boolean; owner: number }
export type Progress = {
  total: number
  saved: number
  current: string
  errors: string[]
  incomplete?: boolean
  checked?: number
  pendingNames?: string[]
  running: boolean
}
export const empty: Progress = { total: 0, saved: 0, current: '', errors: [], running: false }
export const scope = (c: AuthConfig) => 'backup:' + JSON.stringify([accountScope(c), c.deviceId])
export async function options(c: AuthConfig): Promise<Options> {
  return (
    JSON.parse((await AsyncStorage.getItem(scope(c))) ?? 'null') ?? {
      folders: [],
      active: false,
      mobile: false,
      owner: 0,
    }
  )
}
const listeners = new Set<() => void>()
const progress = new Map<string, Progress>()
export function observe(fn: () => void) {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}
export function snapshot(c: AuthConfig) {
  return progress.get(scope(c)) ?? empty
}
const pending = new Set<string>()
const running = new Map<string, AbortController>()
export function pause(c: AuthConfig) {
  running.get(scope(c))?.abort()
}
export async function save(c: AuthConfig, o: Options) {
  pause(c)
  await AsyncStorage.setItem(scope(c), JSON.stringify(o))
  await syncBackup(c)
}
const chunk = 1024 * 1024
export async function syncBackup(c?: AuthConfig, preview = false) {
  const config = c ?? (await loadConfig())
  if (!config) return
  const key = scope(config)
  const prefs = await options(config)
  if (!prefs.active && !preview) return
  const prior = running.get(key)
  if (prior) {
    if (prior.signal.aborted) pending.add(key)
    return
  }
  const controller = new AbortController()

  const summary = key + ':summary:' + prefs.owner
  const last: Progress = JSON.parse((await AsyncStorage.getItem(summary)) ?? 'null') ?? empty
  if (running.has(key)) return
  running.set(key, controller)
  const state: Progress = { ...last, incomplete: true, errors: [], running: true }
  const index = new BackupIndex(summary)
  const seen = new Set<string>()
  let complete = true
  let saved = 0
  let sinceFlush = 0
  const names: string[] = []
  class Pause extends Error {}
  function stop(error: unknown) {
    if (controller.signal.aborted || error instanceof Pause) throw error
    if (
      error instanceof Error &&
      (error.name === 'NotAllowedError' ||
        /revogad|permission denied|acesso negado/i.test(error.message))
    )
      throw new Pause(error.message)
  }
  async function checkpoint() {
    try {
      await index.flush()
      await AsyncStorage.setItem(summary, JSON.stringify({ ...state, running: false, current: '' }))
    } catch {
      throw new Pause('Sem espaço local para salvar a fila. Libere espaço e tente novamente.')
    }
    sinceFlush = 0
  }

  function publish() {
    progress.set(key, { ...state, errors: [...state.errors] })
    listeners.forEach((fn) => fn())
  }
  function failure(message: string) {
    if (state.errors.length < 8) state.errors.push(message)
  }
  publish()
  try {
    const headers = await authHeadersForConfig(config)
    if (prefs.active) {
      const info = await request(config.serverUrl.replace(/\/+$/, '') + '/api/photos/backup', {
        headers,
        signal: controller.signal,
      })

      const destination = await info.json()
      if (!destination.enabled || destination.owner !== prefs.owner) {
        state.saved = 0
        throw Error('Destino privado indisponível.')
      }
    }
    const endpoint = config.serverUrl.replace(/\/+$/, '') + '/api/photos/backup'
    async function guard() {
      if (controller.signal.aborted) throw new Pause('Pausado')
      const current = await loadConfig()
      if (
        current?.token !== config!.token ||
        scope(current) !== key ||
        !(await options(current)).active
      )
        throw new Pause('Sessão alterada')
      if (Platform.OS !== 'web') {
        const network = await Network.getNetworkStateAsync()
        if (
          !network.isConnected ||
          (!prefs.mobile && network.type !== Network.NetworkStateType.WIFI)
        )
          throw new Pause('Aguardando Wi-Fi')
      }
    }
    await index.load()
    // R3 kept one receipt per file. Drop only obsolete keys of this device.
    if (!last.checked && AsyncStorage.getAllKeys) {
      const old = (await AsyncStorage.getAllKeys()).filter(
        (k) => k.startsWith(key + ':') && /^[a-f0-9]{64}$/.test(k.slice(key.length + 1)),
      )
      for (let i = 0; i < old.length; i += 128)
        await AsyncStorage.multiRemove(old.slice(i, i + 128))
    }
    async function request(url: string, init: RequestInit) {
      await guard()
      const res = await serverFetch(url, init).catch(() => {
        throw new Pause('Conexão interrompida')
      })
      if (!res.ok) {
        const reason = 'Falha no servidor (' + res.status + ')'
        if (url.includes('?') && [400, 409, 413, 422].includes(res.status)) throw Error(reason)
        throw new Pause(reason)
      }
      return res
    }

    async function processItem(
      item: Item,
      id: string,
      label: string,
      ext: string,
      version: string,
    ) {
      state.current = label
      publish()
      try {
        await guard()
        const source = await item.open()
        if (item.size !== undefined && item.size !== source.size)
          throw Error('Arquivo alterado durante a leitura')
        if (!source.size) throw Error('Arquivo vazio')
        const modified = Math.trunc(
          item.captured && item.captured > 0 && item.captured <= Date.now()
            ? item.captured
            : item.modified,
        )
        const hash = sha256.create()
        for (let i = 0; i < source.size; i += chunk) {
          if (controller.signal.aborted) throw new Pause('Pausado')
          const bytes = await source.slice(i, Math.min(i + chunk, source.size))
          hash.update(
            bytes instanceof Uint8Array ? bytes : new Uint8Array(await bytes.arrayBuffer()),
          )
        }
        const digest = bytesToHex(hash.digest())
        async function part(offset: number, body?: Blob | Uint8Array<ArrayBuffer>) {
          const result = await request(
            endpoint +
              '?owner=' +
              prefs.owner +
              '&size=' +
              source.size +
              '&digest=' +
              digest +
              '&ext=' +
              ext +
              (modified > 0 ? '&modified=' + modified : '') +
              '&offset=' +
              offset,
            { method: 'POST', headers, body, signal: controller.signal },
          )
          const receipt = await result.json()
          if (
            typeof receipt.saved !== 'boolean' ||
            !Number.isSafeInteger(receipt.offset) ||
            receipt.offset < 0 ||
            receipt.offset > source.size ||
            receipt.saved !== (receipt.offset === source.size)
          )
            throw Error('Confirmação inválida')
          return receipt as { saved: boolean; offset: number }
        }
        let result = await part(0)
        while (!result.saved) {
          const start = result.offset
          result = await part(
            start,
            await source.slice(start, Math.min(source.size, start + chunk)),
          )
          if (result.offset <= start) throw Error('Envio interrompido')
        }

        index.put({ id, version, digest })
        saved++
        state.saved = saved
      } catch (error) {
        stop(error)
        failure(label + ' · ' + (error instanceof Error ? error.message : 'Falha de leitura'))
        if (names.length < 8) names.push(label)
      }
      sinceFlush++
      publish()
    }
    state.saved = 0
    state.pendingNames = names
    type Candidate = { item: Item; id: string; label: string; ext: string; version: string }
    const batch: (Candidate & { digest: string })[] = []
    const queue: (Candidate & { position: number })[] = []
    async function drain() {
      await verify()
      for (const row of queue) {
        index.put({ id: row.id, version: row.version })
        await processItem(row.item, row.id, row.label, row.ext, row.version)
        index.cursor = row.position
        if (sinceFlush >= 32) await checkpoint()
      }
      queue.length = 0
    }
    async function verify() {
      if (!batch.length) return
      const jsonHeaders = new Headers(headers)
      jsonHeaders.set('Content-Type', 'application/json')
      const response = await request(endpoint + '/check', {
        method: 'POST',
        headers: jsonHeaders,
        signal: controller.signal,
        body: JSON.stringify({ owner: prefs.owner, digests: batch.map((x) => x.digest) }),
      })
      const receipts = await response.json().catch(() => null)
      if (!Array.isArray(receipts)) throw new Pause('Falha ao verificar o destino.')
      const valid = new Set<string>(receipts)
      for (const row of batch) {
        if (valid.has(row.digest)) saved++
        else {
          index.put({ id: row.id, version: row.version })
          await processItem(row.item, row.id, row.label, row.ext, row.version)
        }
      }
      state.saved = saved
      batch.length = 0
      publish()
    }
    function reportFolder(name: string, error: unknown) {
      stop(error)
      complete = false
      failure(name + ' · ' + (error instanceof Error ? error.message : 'Verifique a permissão'))
    }
    // Resume at the last completed page, then revisit the prefix (including failures).
    const resume = prefs.active ? index.cursor : 0
    for (const prefix of resume ? [false, true] : [false]) {
      let position = 0
      folders: for (const folder of prefs.folders) {
        try {
          for await (const item of files(folder, key, prefs.folders, reportFolder)) {
            if (controller.signal.aborted) throw new Pause('Pausado')
            const ext = mediaExtension(item.name)
            if (!ext) continue

            position++
            if (prefix && position > resume) break folders
            if (!prefix && position <= resume) continue
            const id = bytesToHex(sha256(item.id)).slice(0, 32)
            if (seen.has(id)) continue
            seen.add(id)
            state.total = Math.max(state.total, seen.size)
            const label =
              item.id.includes('/') || item.id.includes('\\')
                ? item.id.replace(folder.id, folder.name)
                : folder.name + '/' + item.name
            const version = item.modified + ':' + (item.size ?? '')
            const previous = index.get(id)
            if (previous?.digest && previous.version === version && item.modified) {
              if (prefs.active) {
                batch.push({ item, id, label, ext, version, digest: previous.digest })
                if (batch.length + queue.length === 128) {
                  await drain()
                  index.cursor = position
                  await checkpoint()
                }
              } else state.saved = ++saved
              continue
            }
            if (!prefs.active) {
              if (names.length < 8) names.push(label)
              continue
            }
            queue.push({ item, id, label, ext, version, position })
            if (batch.length + queue.length === 128) await drain()
          }
        } catch (error) {
          reportFolder(folder.name, error)
        }
      }
    }
    await drain()
    index.cursor = 0
    if (complete) {
      state.incomplete = false
      index.prune(seen)
      state.total = seen.size
      if (prefs.active) state.checked = Date.now()
    }
    await checkpoint()
  } catch (e) {
    if (!controller.signal.aborted)
      state.errors = [
        e instanceof Error ? e.message : 'Verifique a conexão.',
        ...state.errors.slice(0, 7),
      ]
    if (sinceFlush || seen.size)
      try {
        await checkpoint()
      } catch {
        failure('Falha ao salvar a fila.')
      }
  } finally {
    state.running = false
    state.current = ''
    running.delete(key)
    if (pending.delete(key)) void syncBackup(config, true)
    publish()
  }
}
