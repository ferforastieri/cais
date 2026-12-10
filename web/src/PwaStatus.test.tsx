import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { PwaStatus } from './PwaStatus'
import { PWA_INSTALL_EVENT, PWA_UPDATE_EVENT } from './pwa'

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
    window.localStorage.clear()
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
})
