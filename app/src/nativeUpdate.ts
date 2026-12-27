import Constants from 'expo-constants'
import { Directory, File, Paths } from 'expo-file-system'
import { useEffect, useRef } from 'react'
import { AppState, Platform } from 'react-native'
import { CaisAppUpdate, isNativeAppUpdateAvailable } from '../modules/cais-transfer'
import { findAndroidUpdate, GITHUB_LATEST_RELEASE_URL } from './appUpdate'

const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000
const MIN_APK_BYTES = 1024 * 1024

type PendingInstall = { version: string; file: File }

async function fetchLatestRelease(): Promise<unknown> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 15000)
  try {
    const response = await fetch(GITHUB_LATEST_RELEASE_URL, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'Cais-App',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      signal: controller.signal,
    })
    if (!response.ok) throw new Error(`GitHub ${response.status}`)
    return await response.json()
  } finally {
    clearTimeout(timeout)
  }
}

function updateFile(version: string): File {
  const directory = new Directory(Paths.cache, 'updates')
  directory.create({ intermediates: true, idempotent: true })
  return new File(directory, `cais-${version}.apk`)
}

function removeOlderUpdates(keepName: string): void {
  try {
    const directory = new Directory(Paths.cache, 'updates')
    if (!directory.exists) return
    for (const entry of directory.list()) {
      if (entry instanceof File && entry.name !== keepName) {
        try {
          entry.delete()
        } catch {
          // Limpeza best-effort do cache.
        }
      }
    }
  } catch {
    // Sem cache ou sem permissão para limpar.
  }
}

function installedVersion(): string {
  return Platform.OS === 'android' ? Constants.expoConfig?.version ?? '' : ''
}

/** No Android, baixa o APK novo do GitHub e abre o instalador do sistema. */
export function useNativeAppUpdate(
  enabled: boolean,
  onNotice: (message: string) => void,
): void {
  const noticeRef = useRef(onNotice)
  noticeRef.current = onNotice
  const mountedRef = useRef(false)

  useEffect(() => {
    noticeRef.current = onNotice
  }, [onNotice])

  useEffect(() => {
    if (!enabled) return
    if (Platform.OS !== 'android' || !isNativeAppUpdateAvailable) return
    mountedRef.current = true
    let checking = false
    let lastCheck = 0
    let pending: PendingInstall | null = null

    const notice = (message: string) => {
      if (mountedRef.current) noticeRef.current(message)
    }

    async function launchInstaller(version: string, file: File): Promise<void> {
      if (!mountedRef.current) return
      try {
        if (!file.exists || (file.size ?? 0) < MIN_APK_BYTES) {
          pending = null
          return
        }
        if (!(await CaisAppUpdate.canInstallPackages())) {
          pending = { version, file }
          notice('Permita instalar atualizações do Cais para concluir.')
          await CaisAppUpdate.openInstallSettings()
          return
        }
        pending = null
        await CaisAppUpdate.installApk(file.contentUri)
      } catch {
        notice('Não foi possível abrir o instalador da atualização.')
      }
    }

    async function checkForUpdate(): Promise<void> {
      if (checking || !mountedRef.current) return
      const now = Date.now()
      if (now - lastCheck < CHECK_INTERVAL_MS) return
      checking = true
      try {
        const current = installedVersion()
        if (!current) return
        let release: unknown
        try {
          release = await fetchLatestRelease()
        } catch {
          return
        }
        lastCheck = Date.now()
        const update = findAndroidUpdate(release, current)
        if (!update) {
          pending = null
          return
        }
        const file = updateFile(update.version)
        if (!file.exists || (file.size ?? 0) < MIN_APK_BYTES) {
          notice(`Baixando atualização ${update.version}…`)
          try {
            if (file.exists) file.delete()
            const downloaded = await File.downloadFileAsync(update.url, file, { idempotent: true })
            if (!downloaded.exists || (downloaded.size ?? 0) < MIN_APK_BYTES) {
              throw new Error('APK vazio ou inválido')
            }
            removeOlderUpdates(downloaded.name)
          } catch {
            notice(`Não foi possível baixar a atualização ${update.version}.`)
            return
          }
        }
        if (!mountedRef.current) return
        notice(`Atualização ${update.version} baixada.`)
        await launchInstaller(update.version, updateFile(update.version))
      } finally {
        checking = false
      }
    }

    async function resumePending(): Promise<void> {
      if (!pending) return
      try {
        if (!(await CaisAppUpdate.canInstallPackages())) return
        const { version, file } = pending
        pending = null
        notice(`Abrindo instalador da atualização ${version}.`)
        await CaisAppUpdate.installApk(file.contentUri)
      } catch {
        pending = null
        notice('Não foi possível abrir o instalador da atualização.')
      }
    }

    void checkForUpdate()
    const subscription = AppState.addEventListener('change', (state) => {
      if (state !== 'active') return
      void resumePending()
      void checkForUpdate()
    })
    return () => {
      mountedRef.current = false
      subscription.remove()
    }
  }, [enabled])
}
