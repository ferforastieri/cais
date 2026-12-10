/**
 * Ponte opcional com o app Android. No navegador `window.CaisAndroid` não
 * existe; no WebView do app ela recebe a pasta ativa para o compartilhamento.
 */
export type CaisAndroidBridge = {
  setLocation: (root: string, path: string, readOnly: boolean, origin: string) => void
  setServer?: (url: string) => void
  isServerConfigured?: (url: string) => boolean
}

declare global {
  interface Window {
    CaisAndroid?: CaisAndroidBridge
  }
}

