import { useEffect, useRef, useState } from 'react'
import { Platform } from 'react-native'
import { serverFetch } from '../api'
import { isWindowsDesktop } from '../desktop'
import { PWA_NETWORK_ERROR_EVENT, PWA_NETWORK_RECOVERED_EVENT, PWA_RECONNECT_EVENT } from '../pwa'
import { Toast } from './ui'

const CONNECTION_TOAST_MS = 6000

export function PwaStatus({ serverUrl }: { serverUrl?: string }) {
  const incident = useRef<string | null>(null)
  const retryRequest = useRef<AbortController | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [retrying, setRetrying] = useState(false)

  useEffect(() => {
    if (Platform.OS !== 'web' || typeof window === 'undefined') return
    function show(origin: string) {
      if (incident.current === origin) return
      incident.current = origin
      setNotice(origin)
    }
    function offline() {
      show(serverUrl || (isWindowsDesktop ? '' : window.location.origin))
    }
    function networkError(event: Event) {
      show((event as CustomEvent<string>).detail || serverUrl || (isWindowsDesktop ? '' : window.location.origin))
    }
    function online() {
      incident.current = null
      retryRequest.current?.abort()
      retryRequest.current = null
      setNotice(null)
      setRetrying(false)
    }
    function recovered(event: Event) {
      if ((event as CustomEvent<string>).detail === incident.current && !retryRequest.current) online()
    }
    window.addEventListener('online', online)
    window.addEventListener('offline', offline)
    window.addEventListener(PWA_NETWORK_ERROR_EVENT, networkError)
    window.addEventListener(PWA_NETWORK_RECOVERED_EVENT, recovered)
    if (!navigator.onLine) offline()
    return () => {
      window.removeEventListener('online', online)
      window.removeEventListener('offline', offline)
      window.removeEventListener(PWA_NETWORK_ERROR_EVENT, networkError)
      window.removeEventListener(PWA_NETWORK_RECOVERED_EVENT, recovered)
      online()
    }
  }, [serverUrl])

  useEffect(() => {
    if (notice === null || retrying) return
    const timer = setTimeout(() => setNotice(null), CONNECTION_TOAST_MS)
    return () => clearTimeout(timer)
  }, [notice, retrying])

  async function retry(origin: string) {
    if (retryRequest.current) return
    const controller = new AbortController()
    retryRequest.current = controller
    setRetrying(true)
    const timeout = setTimeout(() => controller.abort(), 5000)
    try {
      const response = await serverFetch(new URL('/health', origin).href, {
        cache: 'no-store',
        signal: controller.signal,
      })
      const payload = (await response.json()) as { status?: string }
      if (!response.ok || payload.status !== 'ok') throw new Error('servidor indisponível')
      if (retryRequest.current !== controller) return
      incident.current = null
      setNotice(null)
      window.dispatchEvent(new Event(PWA_RECONNECT_EVENT))
    } catch {
      // Mantém a ação visível para outra tentativa.
    } finally {
      clearTimeout(timeout)
      if (retryRequest.current === controller) {
        retryRequest.current = null
        setRetrying(false)
      }
    }
  }

  if (notice === null) return null
  return (
    <Toast
      text="Sem conexão com o Cais."
      tone="error"
      action={notice ? {
        label: 'Tentar de novo',
        onPress: () => void retry(notice),
        loading: retrying,
      } : undefined}
    />
  )
}
