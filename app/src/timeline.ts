import AsyncStorage from '@react-native-async-storage/async-storage'
import { Platform } from 'react-native'
import { sha256 } from '@noble/hashes/sha256'
import { bytesToHex } from '@noble/hashes/utils'
import { activeIndex, options, scope, type Item } from './backup'
import { files } from './backupFolders'
import { BackupIndex, mediaExtension } from './backupIndex'
import type { AuthConfig } from './types'

export type Photo = {
  id: number
  taken: string
  video: boolean
  local?: Item
  archived?: boolean
  confirmed?: boolean
  digest?: string
}
// Só armazenamos hashes já identificados como arquivados, por conta e dispositivo.
const archiveKey = (config: AuthConfig, owner: number) => scope(config) + ':archive:' + owner
async function knownArchived(key: string): Promise<Set<string>> {
  return new Set(JSON.parse((await AsyncStorage.getItem(key)) ?? '[]'))
}
export async function rememberArchive(
  config: AuthConfig,
  rows: Pick<Photo, 'digest' | 'archived'>[],
) {
  if (!rows.some((row) => row.digest && row.archived !== undefined)) return
  const key = archiveKey(config, (await options(config)).owner)
  const hashes = await knownArchived(key)
  let changed = false
  for (const { digest, archived } of rows) {
    if (!digest || archived === undefined || hashes.has(digest) === archived) continue
    if (archived) hashes.add(digest)
    else hashes.delete(digest)
    changed = true
  }
  if (changed) await AsyncStorage.setItem(key, JSON.stringify([...hashes]))
}
export function ordered(a: Photo, b: Photo) {
  return b.taken.localeCompare(a.taken) || b.id - a.id
}
export type WindowCache = {
  summary?: string
  denied?: string
  identity?: string
  at?: number
  counts?: Map<string, number>
  rows?: Photo[]
}
export async function localPage(
  config: AuthConfig,
  cursor: string,
  signal: AbortSignal,
  offline: boolean,
  cache: WindowCache = {},
  recent = false,
  includeArchived = false,
) {
  const prefs = await options(config)
  const key = scope(config)
  const archived = await knownArchived(archiveKey(config, prefs.owner))
  const summary = key + ':summary:' + prefs.owner
  cache.summary = summary
  const index = new BackupIndex(summary)
  await index.load()
  const live = activeIndex(summary)
  function receiptFor(id: string) {
    return live?.get(id) ?? index.get(id)
  }
  const params = new URLSearchParams(cursor)
  const boundary = {
    taken: params.get('taken') ?? '',
    id: Number(params.get('local') ?? params.get('after')),
    video: false,
  }
  const identity = JSON.stringify([
    key,
    prefs.owner,
    prefs.folders,
    cursor,
    offline,
    includeArchived,
  ])
  const incremental = recent && cache.identity === identity && !!cache.at
  const at = Date.now()
  const counts = new Map<string, number>()
  const rows: Photo[] = incremental ? [...(cache.rows ?? [])] : []
  // A completed upload can concern an older local item outside the event window.
  for (let i = rows.length - 1; i >= 0; i--) {
    const item = rows[i]?.local
    if (!item?.modified) continue
    const receipt = receiptFor(bytesToHex(sha256(item.id)).slice(0, 32))
    if (receipt?.version !== item.modified + ':' + (item.size ?? '')) continue
    if (
      (receipt.digest && !offline) ||
      (!includeArchived && archived.has(receipt.digest ?? receipt.pendingDigest ?? ''))
    )
      rows.splice(i, 1)
  }
  let reset = false
  for (const folder of prefs.folders) {
    try {
      for await (const item of files(
        folder,
        key,
        prefs.folders,
        () => {},
        incremental ? (cache.at ?? at) - 5000 : 0,
        (count) => {
          counts.set(folder.id, count)
          if (incremental && count < (cache.counts?.get(folder.id) ?? 0)) reset = true
          return !reset
        },
      )) {
        if (signal.aborted) return []
        const ext = mediaExtension(item.name)
        if (!ext) continue
        const hash = bytesToHex(sha256(item.id))
        const receipt = receiptFor(hash.slice(0, 32))
        const confirmed = !!(
          item.modified &&
          receipt?.digest &&
          receipt.version === item.modified + ':' + (item.size ?? '')
        )
        if (incremental) {
          const previous = rows.findIndex((row) => row.local?.id === item.id)
          if (previous >= 0) rows.splice(previous, 1)
        }
        const digest =
          receipt?.version === item.modified + ':' + (item.size ?? '')
            ? (receipt.digest ?? receipt.pendingDigest)
            : undefined
        const isArchived = !!digest && archived.has(digest)
        if ((confirmed && !offline) || (isArchived && !includeArchived)) continue
        const date = new Date(item.captured || item.modified)
        if (!Number.isFinite(date.getTime())) continue
        const taken = new Date(date.getTime() - date.getTimezoneOffset() * 60000)
          .toISOString()
          .slice(0, 19)
        const photo = {
          id: -parseInt(hash.slice(0, 13), 16) - 1,
          local: item,
          taken,
          confirmed,
          digest,
          archived: isArchived,
          video: ['mp4', 'mov', 'm4v', 'webm', 'avi', 'wmv'].includes(ext),
        }
        if (cursor && ordered(boundary, photo) >= 0) continue
        if (rows.some((r) => r.id === photo.id)) continue
        if (rows.length === 100 && ordered(photo, rows[99]!) >= 0) continue
        rows.push(photo)
        rows.sort(ordered)
        if (rows.length > 100) rows.pop()
      }
    } catch (error) {
      if (error instanceof Error && /revogad|NotAllowed/i.test(error.name + error.message)) {
        cache.denied = error.message
        cache.rows = []
        cache.identity = undefined
        return []
      }
      if (incremental) reset = true
    }
  }
  if (signal.aborted) return []
  if (JSON.stringify((await options(config)).folders) !== JSON.stringify(prefs.folders)) return []
  if (reset) return localPage(config, cursor, signal, offline, cache, false, includeArchived)
  Object.assign(cache, { denied: undefined, identity, at, counts, rows })
  return rows
}

export function watchOnline(refresh: () => void) {
  if (Platform.OS !== 'web') return () => {}
  window.addEventListener('online', refresh)
  return () => window.removeEventListener('online', refresh)
}

// Commit both result sets in one render, regardless of which side completes first.
export async function timelinePair<T>(
  local: Promise<Photo[]>,
  remote: Promise<T[]>,
  changed: () => boolean,
) {
  const [items, rows] = await Promise.all([local, remote])
  return changed() ? undefined : { items, rows }
}

// Match only exact versions. A pending hash is not a receipt and never grants remote actions.
export function withoutRemoteCopies(
  items: Photo[],
  rows: { id: number; digest?: string }[],
  summary?: string,
) {
  const digests = new Set(rows.flatMap((row) => (row.digest ? [row.digest] : [])))
  if (!digests.size) return items
  const index = summary ? activeIndex(summary) : undefined
  return items.filter((photo) => {
    const item = photo.local
    if (!item?.modified) return true
    const live = index?.get(bytesToHex(sha256(item.id)).slice(0, 32))
    const digest =
      live && live.version === item.modified + ':' + (item.size ?? '')
        ? (live.digest ?? live.pendingDigest ?? photo.digest)
        : photo.digest
    return !digest || !digests.has(digest)
  })
}
