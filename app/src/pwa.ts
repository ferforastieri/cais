import { isWindowsDesktop } from './desktop'
import { Platform } from 'react-native'

export const PWA_NETWORK_ERROR_EVENT = 'cais:network-error'
export const PWA_NETWORK_RECOVERED_EVENT = 'cais:network-recovered'
export const PWA_RECONNECT_EVENT = 'cais:reconnect'

let reloading = false
let failedOrigin: string | null = null

export function notifyNetworkError(url: string): void {
  if (Platform.OS !== 'web' || typeof window === 'undefined') return
  failedOrigin = new URL(url, window.location.origin).origin
  window.dispatchEvent(new CustomEvent(PWA_NETWORK_ERROR_EVENT, { detail: failedOrigin }))
}

export function notifyNetworkResponse(url: string): void {
  if (!failedOrigin || typeof window === 'undefined') return
  const origin = new URL(url, window.location.origin).origin
  if (origin !== failedOrigin) return
  failedOrigin = null
  window.dispatchEvent(new CustomEvent(PWA_NETWORK_RECOVERED_EVENT, { detail: origin }))
}

export function registerPwa(): void {
  if (isWindowsDesktop || Platform.OS !== 'web' || typeof window === 'undefined') return
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return
  if (process.env.NODE_ENV !== 'production') return
  function activate(worker: ServiceWorker | null): void {
    try {
      worker?.postMessage({ type: 'SKIP_WAITING' })
    } catch {
      // O worker já saiu da espera ou foi descartado pelo navegador.
    }
  }
  function register() {
    navigator.serviceWorker
      .register('/sw.js', { scope: '/' })
      .then((registration) => {
        // A versão nova entra sozinha: o service worker pula a espera e o
        // controllerchange abaixo recarrega a aba uma única vez.
        if (registration.waiting) activate(registration.waiting)
        registration.addEventListener('updatefound', () => {
          const installing = registration.installing
          if (!installing) return
          installing.addEventListener('statechange', () => {
            if (installing.state === 'installed' && navigator.serviceWorker.controller) {
              activate(installing)
            }
          })
        })
        // First ownership needs no reload. Preserve logins and previews in progress.
        let controlled = Boolean(navigator.serviceWorker.controller)
        navigator.serviceWorker.addEventListener('controllerchange', () => {
          if (!controlled) {
            controlled = true
            return
          }
          if (reloading) return
          reloading = true
          window.location.reload()
        })
        const update = () => {
          if (document.visibilityState === 'visible') {
            registration.update().catch(() => undefined)
          }
        }
        document.addEventListener('visibilitychange', update)
        window.setInterval(update, 15 * 60 * 1000)
      })
      .catch(() => undefined)
  }
  if (document.readyState === 'complete') register()
  else window.addEventListener('load', register, { once: true })
}

declare global {
  interface Window {
    CaisAndroid?: { setLocation?: (root: string, path: string, readOnly: boolean, origin: string) => void }
  }
}

export function notifyNativeLocation(root: string, path: string, readOnly: boolean): void {
  if (Platform.OS !== 'web' || typeof window === 'undefined') return
  try {
    window.CaisAndroid?.setLocation?.(root, path, readOnly, window.location.origin)
  } catch {
    // Integração opcional com wrapper nativo legado.
  }
}
