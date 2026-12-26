import { Platform } from 'react-native'

export const PWA_INSTALL_EVENT = 'cais:install'
export const PWA_NETWORK_ERROR_EVENT = 'cais:network-error'
export const PWA_RECONNECT_EVENT = 'cais:reconnect'
export const PWA_UPDATE_EVENT = 'cais:update-ready'

let waitingWorker: ServiceWorker | null = null
let reloading = false

export function notifyNetworkError(_error?: unknown): void {
  if (Platform.OS !== 'web' || typeof window === 'undefined') return
  window.dispatchEvent(new Event(PWA_NETWORK_ERROR_EVENT))
}

export function applyPwaUpdate(): void {
  if (Platform.OS !== 'web' || typeof window === 'undefined') return
  if (waitingWorker) {
    waitingWorker.postMessage({ type: 'SKIP_WAITING' })
  } else {
    window.location.reload()
  }
}

export function registerPwa(): void {
  if (Platform.OS !== 'web' || typeof window === 'undefined') return
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return
  if (process.env.NODE_ENV !== 'production') return
  function register() {
    navigator.serviceWorker
      .register('/sw.js', { scope: '/' })
      .then((registration) => {
        if (registration.waiting) {
          waitingWorker = registration.waiting
          window.dispatchEvent(new Event(PWA_UPDATE_EVENT))
        }
        registration.addEventListener('updatefound', () => {
          const installing = registration.installing
          if (!installing) return
          installing.addEventListener('statechange', () => {
            if (installing.state === 'installed' && navigator.serviceWorker.controller) {
              waitingWorker = installing
              window.dispatchEvent(new Event(PWA_UPDATE_EVENT))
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
