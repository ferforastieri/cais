import { useEffect, useRef, useState } from 'react'

import { DialogPanel } from './DialogPanel'
import {
  applyPwaUpdate,
  PWA_INSTALL_EVENT,
  PWA_NETWORK_ERROR_EVENT,
  PWA_UPDATE_EVENT,
} from './pwa'

type InstallPromptEvent = Event & {
  prompt: () => Promise<void>
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

const INSTALL_DISMISS_KEY = 'cais.install-dismissed'
const INSTALL_DISMISS_MS = 7 * 24 * 60 * 60 * 1000

function installDismissed(): boolean {
  try {
    const raw = window.localStorage.getItem(INSTALL_DISMISS_KEY)
    return raw ? Date.now() - Number(raw) < INSTALL_DISMISS_MS : false
  } catch {
    return false
  }
}

function isStandalone(): boolean {
  const media = typeof window.matchMedia === 'function'
    ? window.matchMedia('(display-mode: standalone)').matches
    : false
  return media || (navigator as Navigator & { standalone?: boolean }).standalone === true
}

function isIos(): boolean {
  return (
    /iphone|ipad|ipod/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  )
}

function isSmallScreen(): boolean {
  return typeof window.matchMedia === 'function'
    ? window.matchMedia('(max-width: 1023px)').matches
    : false
}

/// Avisos fixos de conectividade, atualização e instalação. Fica fora do
/// layout para não deslocar os painéis quando aparece.
export function PwaStatus() {
  const [offline, setOffline] = useState(() => navigator.onLine === false)
  const [serverDown, setServerDown] = useState(false)
  const [updateReady, setUpdateReady] = useState(false)
  const [installed, setInstalled] = useState(isStandalone)
  const [smallScreen, setSmallScreen] = useState(isSmallScreen)
  const [dismissed, setDismissed] = useState(installDismissed)
  const [promptEvent, setPromptEvent] = useState<InstallPromptEvent | null>(null)
  const promptRef = useRef<InstallPromptEvent | null>(null)
  const [installHelp, setInstallHelp] = useState(false)
  const [retrying, setRetrying] = useState(false)

  useEffect(() => {
    const online = () => setOffline(false)
    const offlineEvent = () => setOffline(true)
    const networkError = () => setServerDown(true)
    const update = () => setUpdateReady(true)
    const installedEvent = () => {
      setInstalled(true)
      promptRef.current = null
      setPromptEvent(null)
    }
    const installRequest = () => {
      if (!isStandalone()) {
        void install()
      }
    }
    const beforeInstall = (event: Event) => {
      event.preventDefault()
      promptRef.current = event as InstallPromptEvent
      setPromptEvent(event as InstallPromptEvent)
    }

    window.addEventListener('online', online)
    window.addEventListener('offline', offlineEvent)
    window.addEventListener(PWA_NETWORK_ERROR_EVENT, networkError)
    window.addEventListener(PWA_UPDATE_EVENT, update)
    window.addEventListener('appinstalled', installedEvent)
    window.addEventListener(PWA_INSTALL_EVENT, installRequest)
    window.addEventListener('beforeinstallprompt', beforeInstall)

    return () => {
      window.removeEventListener('online', online)
      window.removeEventListener('offline', offlineEvent)
      window.removeEventListener(PWA_NETWORK_ERROR_EVENT, networkError)
      window.removeEventListener(PWA_UPDATE_EVENT, update)
      window.removeEventListener('appinstalled', installedEvent)
      window.removeEventListener(PWA_INSTALL_EVENT, installRequest)
      window.removeEventListener('beforeinstallprompt', beforeInstall)
    }
  }, [])

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') {
      return
    }
    const media = window.matchMedia('(max-width: 1023px)')
    const listener = () => setSmallScreen(media.matches)
    media.addEventListener('change', listener)
    return () => media.removeEventListener('change', listener)
  }, [])

  async function retry(): Promise<void> {
    if (retrying) {
      return
    }
    setRetrying(true)
    try {
      const response = await fetch('/health', { cache: 'no-store' })
      if (!response.ok) {
        throw new Error('servidor indisponível')
      }
      setServerDown(false)
      setOffline(false)
      setUpdateReady(false)
      window.location.reload()
    } catch {
      setServerDown(true)
    } finally {
      setRetrying(false)
    }
  }

  async function install(): Promise<void> {
    const prompt = promptRef.current
    if (prompt) {
      promptRef.current = null
      setPromptEvent(null)
      await prompt.prompt()
      const choice = await prompt.userChoice
      if (choice.outcome === 'accepted') {
        setInstalled(true)
      } else {
        dismissInstall()
      }
      return
    }
    setInstallHelp(true)
  }

  function dismissInstall(): void {
    try {
      window.localStorage.setItem(INSTALL_DISMISS_KEY, String(Date.now()))
    } catch {
      // Sem storage, o aviso volta na próxima visita.
    }
    setDismissed(true)
  }

  const showInstall =
    !installed && !dismissed && (promptEvent !== null || isIos() || smallScreen)

  return (
    <>
      {!installHelp && (offline || serverDown ? (
        <div role="alert" className="cais-pwa-banner cais-pwa-offline">
          <p>
            <strong>Servidor fora do ar.</strong> O Cais está mostrando a última versão guardada;
            pastas e arquivos precisam de conexão.
          </p>
          <div className="cais-pwa-actions">
            <button type="button" className="cais-small-button" onClick={() => void retry()} disabled={retrying}>
              {retrying ? 'Tentando…' : 'Tentar de novo'}
            </button>
          </div>
        </div>
      ) : updateReady ? (
        <div role="status" className="cais-pwa-banner cais-pwa-update">
          <p>
            <strong>Nova versão do Cais pronta.</strong> Recarregue para usar a atualização.
          </p>
          <div className="cais-pwa-actions">
            <button type="button" className="cais-small-button" onClick={applyPwaUpdate}>
              Recarregar
            </button>
          </div>
        </div>
      ) : showInstall ? (
        <div role="status" className="cais-pwa-banner cais-pwa-install">
          <p>
            <strong>Instale o Cais na tela inicial.</strong> Abre em tela cheia e funciona como um
            app no Android e no iOS.
          </p>
          <div className="cais-pwa-actions">
            <button type="button" className="cais-small-button" onClick={() => void install()}>
              {promptEvent ? 'Instalar' : 'Como instalar'}
            </button>
            <button type="button" className="cais-small-button" onClick={dismissInstall}>
              Agora não
            </button>
          </div>
        </div>
      ) : null)}

      {installHelp && (
        <div
          role="presentation"
          className="cais-safe-overlay fixed inset-0 z-[75] grid place-items-center bg-cais-scrim/45 p-4"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              setInstallHelp(false)
            }
          }}
        >
          <DialogPanel
            role="dialog"
            aria-modal="true"
            aria-labelledby="install-title"
            className="w-full max-w-md border border-cais-line bg-cais-panel p-5"
          >
            <h2 id="install-title" className="text-lg font-semibold">
              Instalar o Cais
            </h2>
            {isIos() ? (
              <ol className="mt-3 list-decimal space-y-2 pl-5 text-sm leading-relaxed text-cais-ink/80">
                <li>Abra esta página no Safari do iPhone ou iPad.</li>
                <li>Toque no botão Compartilhar (quadrado com seta para cima).</li>
                <li>Escolha “Adicionar à Tela de Início” e confirme em “Adicionar”.</li>
              </ol>
            ) : (
              <ol className="mt-3 list-decimal space-y-2 pl-5 text-sm leading-relaxed text-cais-ink/80">
                <li>Abra o menu do navegador (⋮ no Chrome ou Edge).</li>
                <li>Toque em “Instalar app” ou “Adicionar à tela inicial”.</li>
                <li>Confirme a instalação; o Cais abre sem a barra do navegador.</li>
              </ol>
            )}
            <p className="mt-3 text-xs leading-relaxed text-cais-muted">
              Em aparelhos sem essa opção, use o navegador normalmente; o shell offline continua
              disponível depois da primeira visita.
            </p>
            <div className="mt-4 flex justify-end">
              <button type="button" className="cais-small-button" onClick={() => setInstallHelp(false)}>
                Fechar
              </button>
            </div>
          </DialogPanel>
        </div>
      )}
    </>
  )
}
