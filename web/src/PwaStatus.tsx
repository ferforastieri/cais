import { useEffect, useRef, useState } from 'react'

import { DialogPanel } from './DialogPanel'
import {
  applyPwaUpdate,
  PWA_INSTALL_EVENT,
  PWA_NETWORK_ERROR_EVENT,
  PWA_RECONNECT_EVENT,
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
  if (typeof window.matchMedia === 'function') {
    for (const mode of ['standalone', 'minimal-ui', 'fullscreen', 'window-controls-overlay']) {
      if (window.matchMedia(`(display-mode: ${mode})`).matches) {
        return true
      }
    }
  }
  return (navigator as Navigator & { standalone?: boolean }).standalone === true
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

/// Instalação, câmera e service worker exigem contexto seguro. Em HTTP de
/// rede local o navegador não oferece nenhum dos três.
function inSecureContext(): boolean {
  return typeof window === 'undefined' || window.isSecureContext !== false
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
  const installRef = useRef<() => void>(() => undefined)
  const [installHelp, setInstallHelp] = useState(false)
  const [retrying, setRetrying] = useState(false)
  const secure = inSecureContext()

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
        installRef.current()
      }
    }
    const beforeInstall = (event: Event) => {
      if (!inSecureContext()) {
        return
      }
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
    const controller = new AbortController()
    const timeout = window.setTimeout(() => controller.abort(), 5000)
    try {
      const response = await fetch('/health', { cache: 'no-store', signal: controller.signal })
      const payload = (await response.json()) as { status?: string }
      if (!response.ok || payload.status !== 'ok') {
        throw new Error('servidor indisponível')
      }
      setServerDown(false)
      setOffline(false)
      // Sem recarregar: os painéis guardam caminho, seleção e rascunho e
      // refazem as leituras no lugar.
      window.dispatchEvent(new Event(PWA_RECONNECT_EVENT))
    } catch {
      setServerDown(true)
    } finally {
      window.clearTimeout(timeout)
      setRetrying(false)
    }
  }

  async function install(): Promise<void> {
    if (!secure) {
      setInstallHelp(true)
      return
    }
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

  useEffect(() => {
    installRef.current = () => void install()
  })

  const showInstall =
    secure && !installed && !dismissed && (promptEvent !== null || isIos() || smallScreen)

  return (
    <>
      {offline || serverDown ? (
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
            <button type="button" className="cais-small-button" onClick={() => applyPwaUpdate()}>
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
      ) : null}

      {installHelp && (
        <div
          role="presentation"
          className="cais-safe-overlay fixed inset-0 z-[95] grid place-items-center bg-cais-scrim/45 p-4"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              setInstallHelp(false)
            }
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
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
            {!secure ? (
              <div className="mt-3 space-y-2 text-sm leading-relaxed text-cais-ink/80">
                <p>
                  Instalação, câmera e shell offline exigem HTTPS. Abra o Cais por um endereço{' '}
                  <code className="font-mono">https://</code> confiável no aparelho.
                </p>
                <p className="text-xs text-cais-muted">
                  Em <code className="font-mono">localhost</code> o navegador também considera o
                  contexto seguro. O README explica como montar um proxy TLS para testar na rede
                  local.
                </p>
              </div>
            ) : isIos() ? (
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
            {secure && (
              <p className="mt-3 text-xs leading-relaxed text-cais-muted">
                Em aparelhos sem essa opção, use o navegador normalmente; o shell offline continua
                disponível depois da primeira visita.
              </p>
            )}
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
