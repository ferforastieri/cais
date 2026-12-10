const STORAGE_KEY = 'cais.server.url'
const invoke = window.__TAURI__?.core?.invoke

const form = document.getElementById('connect-form')
const input = document.getElementById('server-url')
const button = document.getElementById('connect')
const scanButton = document.getElementById('scan')
const status = document.getElementById('status')
const scanner = document.getElementById('scanner')
const scanVideo = document.getElementById('scan-video')
const scanClose = document.getElementById('scan-close')

let scanning = false
let scanStream = null
let scanTimer = null

function setStatus(message, kind) {
  status.textContent = message
  status.dataset.kind = kind || ''
}

function setBusy(busy) {
  button.disabled = busy
  input.disabled = busy
  button.textContent = busy ? 'Testando…' : 'Abrir'
}

async function connect(rawUrl, auto) {
  const url = rawUrl.trim()
  if (!url) {
    setStatus('Informe o endereço do servidor.', 'error')
    input.focus()
    return
  }
  if (!invoke) {
    setStatus('Abra este app pelo Android; a ponte local não está disponível aqui.', 'error')
    return
  }

  setBusy(true)
  setStatus('Testando conexão, /health e TLS…', 'info')
  try {
    const info = await invoke('test_server', { url })
    localStorage.setItem(STORAGE_KEY, info.base_url)
    input.value = info.base_url
    // A origem que o Kotlin guarda vem da tela local, não da página remota.
    window.CaisAndroid?.setServer?.(info.base_url)
    for (let attempt = 0; attempt < 20; attempt += 1) {
      if (window.CaisAndroid?.isServerConfigured?.(info.base_url)) {
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    setStatus(
      `Conectado: Cais ${info.version} (${info.commit.slice(0, 7)})` +
        (info.setup_required ? ' · primeiro acesso pendente' : ''),
      'ok',
    )
    await new Promise((resolve) => setTimeout(resolve, 220))
    setStatus('Abrindo o Cais…', 'info')
    await invoke('open_server', { url: info.base_url })
  } catch (error) {
    const message = typeof error === 'string' ? error : 'Não foi possível abrir o servidor.'
    setStatus(message, 'error')
    if (auto) {
      setStatus(`${message} Você pode corrigir o endereço e tentar de novo.`, 'error')
    }
    input.focus()
    input.select()
  } finally {
    setBusy(false)
  }
}

form.addEventListener('submit', (event) => {
  event.preventDefault()
  void connect(input.value, false)
})

const stored = localStorage.getItem(STORAGE_KEY)
if (stored) {
  input.value = stored
  void connect(stored, true)
}

const supportsQr =
  typeof window.BarcodeDetector === 'function' &&
  Boolean(navigator.mediaDevices?.getUserMedia)

if (supportsQr) {
  scanButton.hidden = false
}

function stopScanner() {
  scanning = false
  if (scanTimer !== null) {
    window.clearTimeout(scanTimer)
    scanTimer = null
  }
  if (scanStream) {
    for (const track of scanStream.getTracks()) {
      track.stop()
    }
    scanStream = null
  }
  scanVideo.srcObject = null
  scanner.hidden = true
}

async function scanFrame(detector) {
  if (!scanning) {
    return
  }
  try {
    const codes = await detector.detect(scanVideo)
    const value = codes.find((code) => code.rawValue)?.rawValue
    if (value) {
      stopScanner()
      input.value = value
      await connect(value, false)
      return
    }
  } catch {
    // Quadro sem QR; tenta de novo.
  }
  scanTimer = window.setTimeout(() => void scanFrame(detector), 250)
}

async function startScanner() {
  if (!supportsQr) {
    setStatus('Este WebView não tem leitor de QR. Digite o endereço.', 'error')
    input.focus()
    return
  }

  try {
    scanStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' } },
      audio: false,
    })
    scanVideo.srcObject = scanStream
    await scanVideo.play()
    scanner.hidden = false
    scanning = true
    const detector = new window.BarcodeDetector({ formats: ['qr_code'] })
    void scanFrame(detector)
  } catch {
    stopScanner()
    setStatus('Não foi possível abrir a câmera. Digite o endereço do servidor.', 'error')
    input.focus()
  }
}

scanButton.addEventListener('click', () => void startScanner())
scanClose.addEventListener('click', stopScanner)
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !scanner.hidden) {
    stopScanner()
  }
})
