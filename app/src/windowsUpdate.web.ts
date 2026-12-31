import { Channel } from '@tauri-apps/api/core'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ComponentProps } from 'react'
import type { Toast } from './components/ui'
import { desktopInvoke, isWindowsDesktop } from './desktop'
import { desktopTransferCount, subscribeDesktopTransfers } from './desktopTransfers'

type ToastProps = ComponentProps<typeof Toast>
type Status = { state: 'idle' | 'downloading' } | { state: 'ready'; version: string }
type UpdateNotice = { state: 'failed' | 'downloading' | 'installing' } | { state: 'ready'; version: string }

export function useWindowsUpdate(): ToastProps | null {
  const [notice, setNotice] = useState<UpdateNotice | null>(null)
  const running = useRef(false)
  const activeTransfers = useSyncExternalStore(subscribeDesktopTransfers, desktopTransferCount, desktopTransferCount)
  const command = useRef<{ check: (retry?: boolean) => void; install: (version: string) => void } | null>(null)

  useEffect(() => {
    if (!isWindowsDesktop) return
    let mounted = true
    function show(next: UpdateNotice | null) {
      if (mounted) setNotice(next)
    }
    async function check(retry = false) {
      if (running.current || document.visibilityState === 'hidden') return
      running.current = true
      const progress = new Channel<Status>((event) => {
        if (event.state === 'downloading') show({ state: 'downloading' })
      })
      try {
        const update = await desktopInvoke<Status>('check_windows_update', { retry, progress })
        if (update.state === 'ready') show(update)
        else if (update.state === 'idle' && mounted) {
          setNotice((previous) => previous?.state === 'failed' && !retry ? previous : null)
        }
      } catch {
        show({ state: 'failed' })
      } finally {
        running.current = false
      }
    }
    async function install(version: string) {
      if (running.current || desktopTransferCount() > 0) return
      running.current = true
      show({ state: 'installing' })
      try {
        await desktopInvoke('install_windows_update')
        show({ state: 'ready', version })
      } catch {
        show({ state: 'failed' })
      } finally {
        running.current = false
      }
    }
    command.current = { check, install }
    const foreground = () => { void check() }
    foreground()
    document.addEventListener('visibilitychange', foreground)
    window.addEventListener('focus', foreground)
    window.addEventListener('online', foreground)
    return () => {
      mounted = false
      command.current = null
      document.removeEventListener('visibilitychange', foreground)
      window.removeEventListener('focus', foreground)
      window.removeEventListener('online', foreground)
    }
  }, [])

  if (!notice) return null
  if (notice.state === 'failed') return {
    text: 'A atualização do Cais não pôde ser concluída.',
    tone: 'warning',
    action: { label: 'Tentar de novo', onPress: () => command.current?.check(true) },
  }
  if (notice.state === 'ready') return {
    text: activeTransfers
      ? `Atualização ${notice.version} pronta. Aguardando transferências…`
      : `Atualização ${notice.version} pronta para instalar.`,
    tone: 'success',
    action: activeTransfers ? undefined : {
      label: 'Abrir instalador', onPress: () => command.current?.install(notice.version),
    },
  }
  return {
    text: notice.state === 'downloading' ? 'Baixando atualização do Cais…' : 'Instalador do Cais aberto…',
    tone: 'progress',
  }
}
