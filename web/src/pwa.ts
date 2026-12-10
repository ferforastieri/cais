export const PWA_UPDATE_EVENT = 'cais:update-ready'
export const PWA_NETWORK_ERROR_EVENT = 'cais:network-error'
export const PWA_INSTALL_EVENT = 'cais:install-request'

let registered = false

/// Registra o shell offline só no build de produção. Em desenvolvimento o
/// Vite serve módulos sem hash; um service worker ali esconderia mudanças.
export function registerPwa(): void {
  if (registered || !import.meta.env.PROD || !('serviceWorker' in navigator)) {
    return
  }
  registered = true
  const hadController = Boolean(navigator.serviceWorker.controller)

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController) {
      window.dispatchEvent(new Event(PWA_UPDATE_EVENT))
    }
  })

  window.addEventListener('load', () => {
    void navigator.serviceWorker
      .register('/sw.js', { updateViaCache: 'none' })
      .then((registration) => {
        if (registration.waiting && hadController) {
          window.dispatchEvent(new Event(PWA_UPDATE_EVENT))
        }
        registration.addEventListener('updatefound', () => {
          const worker = registration.installing
          worker?.addEventListener('statechange', () => {
            if (worker.state === 'installed' && navigator.serviceWorker.controller) {
              window.dispatchEvent(new Event(PWA_UPDATE_EVENT))
            }
          })
        })
        void registration.update()
      })
      .catch(() => {
        // Sem service worker o app continua online; o aviso offline fica
        // limitado à detecção de rede do próprio navegador.
      })
  })
}

export function applyPwaUpdate(): void {
  void (async () => {
    const registration = await navigator.serviceWorker.getRegistration()
    const waiting = registration?.waiting
    if (!waiting) {
      window.location.reload()
      return
    }

    let reloaded = false
    const reload = () => {
      if (reloaded) {
        return
      }
      reloaded = true
      window.location.reload()
    }
    navigator.serviceWorker.addEventListener('controllerchange', reload, { once: true })
    waiting.postMessage({ type: 'SKIP_WAITING' })
    window.setTimeout(reload, 1500)
  })()
}

export function notifyNetworkError(error: unknown): void {
  if (error instanceof DOMException && error.name === 'AbortError') {
    return
  }
  window.dispatchEvent(new Event(PWA_NETWORK_ERROR_EVENT))
}
