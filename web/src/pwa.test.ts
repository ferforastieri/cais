import { afterEach, describe, expect, it, vi } from 'vitest'

function secure() {
  Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true })
}

function serviceWorkerMock({
  waiting = null,
  controller = true,
}: {
  waiting?: { postMessage: ReturnType<typeof vi.fn> } | null
  controller?: boolean
}) {
  const listeners = new Map<string, () => void>()
  const registration = {
    waiting,
    installing: null,
    addEventListener: vi.fn(),
  }
  const sw = {
    controller: controller ? {} : null,
    getRegistration: vi.fn(async () => (waiting ? registration : undefined)),
    register: vi.fn(async () => registration),
    addEventListener: vi.fn((type: string, listener: () => void) => {
      listeners.set(type, listener)
    }),
    removeEventListener: vi.fn((type: string) => {
      listeners.delete(type)
    }),
  }
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: sw,
  })
  return {
    sw,
    registration,
    fire(type: string) {
      listeners.get(type)?.()
    },
  }
}

describe('ciclo do service worker', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    vi.resetModules()
  })

  it('recarrega ao pedir atualização sem worker em espera', async () => {
    secure()
    serviceWorkerMock({ waiting: null })
    const { applyPwaUpdate } = await import('./pwa')
    const reload = vi.fn()
    applyPwaUpdate(reload)
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce())
  })

  it('ativa o worker em espera e recarrega só uma vez', async () => {
    secure()
    const waiting = { postMessage: vi.fn() }
    const { sw, fire } = serviceWorkerMock({ waiting })
    const { applyPwaUpdate } = await import('./pwa')
    const reload = vi.fn()

    applyPwaUpdate(reload)
    await vi.waitFor(() => expect(waiting.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' }))
    fire('controllerchange')
    fire('controllerchange')
    expect(reload).toHaveBeenCalledOnce()
    expect(sw.getRegistration).toHaveBeenCalled()
  })

  it('na próxima navegação, ativa o worker que já estava em espera', async () => {
    secure()
    const waiting = { postMessage: vi.fn() }
    const { fire } = serviceWorkerMock({ waiting })
    vi.stubEnv('PROD', true)
    const { registerPwa } = await import('./pwa')
    const reload = vi.fn()

    const cleanup = registerPwa({ reload })
    window.dispatchEvent(new Event('load'))
    await vi.waitFor(() => expect(waiting.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' }))
    fire('controllerchange')
    expect(reload).toHaveBeenCalledOnce()
    cleanup?.()
  })

  it('não registra fora de contexto seguro', async () => {
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: false })
    const { sw } = serviceWorkerMock({ waiting: null })
    vi.stubEnv('PROD', true)
    const { registerPwa } = await import('./pwa')

    registerPwa()
    window.dispatchEvent(new Event('load'))
    await Promise.resolve()
    expect(sw.getRegistration).not.toHaveBeenCalled()
    expect(sw.register).not.toHaveBeenCalled()
  })
})
