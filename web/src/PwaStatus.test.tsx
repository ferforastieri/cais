import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { PwaStatus } from './PwaStatus'
import {
  PWA_INSTALL_EVENT,
  PWA_NETWORK_ERROR_EVENT,
  PWA_RECONNECT_EVENT,
  PWA_UPDATE_EVENT,
} from './pwa'

type PromptEvent = Event & {
  prompt: () => Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

function promptEvent(outcome: 'accepted' | 'dismissed' = 'accepted'): PromptEvent {
  const event = new Event('beforeinstallprompt') as PromptEvent
  event.prompt = vi.fn(async () => undefined)
  event.userChoice = Promise.resolve({ outcome })
  return event
}

describe('PwaStatus', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    window.localStorage.clear()
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true })
  })

  it('mostra o aviso de servidor fora e o esconde quando volta a rede', async () => {
    render(<PwaStatus />)

    window.dispatchEvent(new Event('offline'))
    expect(await screen.findByRole('alert')).toHaveTextContent('Servidor fora do ar')
    expect(screen.getByRole('button', { name: 'Tentar de novo' })).toBeInTheDocument()

    window.dispatchEvent(new Event('online'))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
  })

  it('mostra a atualização pronta com ação de recarregar', async () => {
    render(<PwaStatus />)
    window.dispatchEvent(new Event(PWA_UPDATE_EVENT))

    expect(await screen.findByText('Nova versão do Cais pronta.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Recarregar' })).toBeInTheDocument()
  })

  it('tentar de novo reconecta sem recarregar e esconde o aviso', async () => {
    const health = vi.fn(async () =>
      new Response(JSON.stringify({ status: 'ok' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )
    vi.stubGlobal('fetch', health)
    const reconnect = vi.fn()
    window.addEventListener(PWA_RECONNECT_EVENT, reconnect)

    render(<PwaStatus />)
    window.dispatchEvent(new Event(PWA_NETWORK_ERROR_EVENT))
    fireEvent.click(await screen.findByRole('button', { name: 'Tentar de novo' }))

    await waitFor(() => expect(reconnect).toHaveBeenCalledOnce())
    expect(health).toHaveBeenCalledWith('/health', expect.objectContaining({ cache: 'no-store' }))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
  })

  it('usa o convite nativo de instalação quando o navegador oferece', async () => {
    render(<PwaStatus />)
    const event = promptEvent('accepted')
    window.dispatchEvent(event)

    const install = await screen.findByRole('button', { name: 'Instalar' })
    fireEvent.click(install)
    await waitFor(() => expect(event.prompt).toHaveBeenCalledOnce())
  })

  it('abre instruções por plataforma pelo comando de instalação', async () => {
    render(<PwaStatus />)
    window.dispatchEvent(new Event(PWA_INSTALL_EVENT))

    const dialog = await screen.findByRole('dialog', { name: 'Instalar o Cais' })
    expect(dialog).toHaveTextContent(/Instalar app|Adicionar à tela inicial/)
    expect(screen.getByRole('button', { name: 'Fechar' })).toBeInTheDocument()
  })

  it('mostra o caminho do Safari no iOS', async () => {
    const original = navigator.userAgent
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15',
    })
    try {
      render(<PwaStatus />)
      window.dispatchEvent(new Event(PWA_INSTALL_EVENT))
      const dialog = await screen.findByRole('dialog', { name: 'Instalar o Cais' })
      expect(dialog).toHaveTextContent(/Safari/)
      expect(dialog).toHaveTextContent(/Adicionar à Tela de Início/)
    } finally {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: original })
    }
  })

  it('fecha as instruções com Esc e devolve o foco ao botão', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('max-width'),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }))

    render(<PwaStatus />)
    const opener = await screen.findByRole('button', { name: 'Como instalar' })
    opener.focus()
    fireEvent.click(opener)

    const dialog = await screen.findByRole('dialog', { name: 'Instalar o Cais' })
    fireEvent.keyDown(dialog, { key: 'Escape' })

    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Instalar o Cais' })).not.toBeInTheDocument(),
    )
    expect(opener).toHaveFocus()
  })

  it('não oferece instalação em HTTP e explica que exige HTTPS', async () => {
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: false })
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('max-width'),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }))

    render(<PwaStatus />)
    expect(screen.queryByRole('button', { name: 'Como instalar' })).not.toBeInTheDocument()

    window.dispatchEvent(new Event(PWA_INSTALL_EVENT))
    const dialog = await screen.findByRole('dialog', { name: 'Instalar o Cais' })
    expect(dialog).toHaveTextContent(/exigem HTTPS/)
  })
})

describe('PwaStatus em modo instalado', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('não mostra convite de instalação quando aberto em standalone', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('display-mode: standalone') || query.includes('max-width'),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }))

    render(<PwaStatus />)
    expect(screen.queryByRole('button', { name: 'Como instalar' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Instalar' })).not.toBeInTheDocument()
  })
})
