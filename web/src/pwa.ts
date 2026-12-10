export const PWA_UPDATE_EVENT = 'cais:update-ready'
export const PWA_NETWORK_ERROR_EVENT = 'cais:network-error'
export const PWA_INSTALL_EVENT = 'cais:install-request'
export const PWA_RECONNECT_EVENT = 'cais:reconnect'

let registered = false

type Reload = () => void

function defaultReload(): void {
  window.location.reload()
}

function secureContext(): boolean {
  return typeof window === 'undefined' || window.isSecureContext !== false
}

/// Ativa o worker em espera e recarrega uma única vez. O activate do worker
/// apaga os caches antigos, então a recarga já cai na versão nova.
function activateWaiting(registration: ServiceWorkerRegistration, reload: Reload): void {
  const waiting = registration.waiting
  if (!waiting) {
    reload()
    return
  }

  let reloaded = false
  const once = (): void => {
    if (reloaded) {
      return
    }
    reloaded = true
    reload()
  }
  navigator.serviceWorker.addEventListener('controllerchange', once, { once: true })
  waiting.postMessage({ type: 'SKIP_WAITING' })
  window.setTimeout(once, 1500)
}

/// Registra o shell offline só no build de produção e em contexto seguro. Em
/// desenvolvimento o Vite serve módulos sem hash; um service worker ali
/// esconderia mudanças. HTTP em rede local não registra nada.
export function registerPwa(options: { reload?: Reload } = {}): (() => void) | undefined {
  if (
    registered ||
    !import.meta.env.PROD ||
    !secureContext() ||
    !('serviceWorker' in navigator)
  ) {
    return
  }
  registered = true
  const reload = options.reload ?? defaultReload
  const hadController = Boolean(navigator.serviceWorker.controller)

  const onControllerChange = (): void => {
    if (hadController) {
      window.dispatchEvent(new Event(PWA_UPDATE_EVENT))
    }
  }
  navigator.serviceWorker.addEventListener('controllerchange', onControllerChange)

  const onLoad = (): void => {
    void (async () => {
      // Se esta navegação já encontrou um worker em espera, o usuário
      // recarregou manualmente: ative agora em vez de ficar preso na versão
      // antiga. O activate limpa o cache anterior antes da recarga.
      const existing = await navigator.serviceWorker.getRegistration()
      if (existing?.waiting && hadController) {
        activateWaiting(existing, reload)
        return
      }

      const registration = await navigator.serviceWorker.register('/sw.js', {
        updateViaCache: 'none',
      })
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
    })().catch(() => {
      // Sem service worker o app continua online; o aviso offline fica
      // limitado à detecção de rede do próprio navegador.
    })
  }
  window.addEventListener('load', onLoad)

  return () => {
    window.removeEventListener('load', onLoad)
    navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange)
    registered = false
  }
}

export function applyPwaUpdate(reload: Reload = defaultReload): void {
  void (async () => {
    const registration = await navigator.serviceWorker.getRegistration()
    if (!registration?.waiting) {
      reload()
      return
    }
    activateWaiting(registration, reload)
  })()
}

export function notifyNetworkError(error: unknown): void {
  if (error instanceof DOMException && error.name === 'AbortError') {
    return
  }
  window.dispatchEvent(new Event(PWA_NETWORK_ERROR_EVENT))
}
