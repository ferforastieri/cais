const MAX_EDGE = 1600
const MAX_DATA_LENGTH = 2_500_000

function loadImage(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const image = new Image()
    image.onload = () => {
      URL.revokeObjectURL(url)
      resolve(image)
    }
    image.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('Não foi possível ler essa imagem.'))
    }
    image.src = url
  })
}

async function encodeWallpaper(file: File): Promise<string> {
  if (!file.type.startsWith('image/')) {
    throw new Error('Escolha um arquivo de imagem.')
  }
  if (file.size > 25 * 1024 * 1024) {
    throw new Error('A imagem precisa ter até 25 MB.')
  }
  const image = await loadImage(file)
  const sourceWidth = image.naturalWidth || image.width
  const sourceHeight = image.naturalHeight || image.height
  if (!sourceWidth || !sourceHeight) throw new Error('A imagem não tem dimensões válidas.')
  const attempts: Array<[number, number]> = [
    [MAX_EDGE, 0.8],
    [1280, 0.7],
    [1000, 0.58],
  ]
  for (const [edge, quality] of attempts) {
    const scale = Math.min(1, edge / Math.max(sourceWidth, sourceHeight))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(sourceWidth * scale))
    canvas.height = Math.max(1, Math.round(sourceHeight * scale))
    const context = canvas.getContext('2d')
    if (!context) throw new Error('O navegador não conseguiu preparar a imagem.')
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    const data = canvas.toDataURL('image/jpeg', quality)
    if (data.length <= MAX_DATA_LENGTH) return data
  }
  throw new Error('A imagem é grande demais para ser usada como fundo.')
}

/** Abre o seletor de imagem do navegador, redimensiona e devolve um data URL local. */
export function pickWallpaperImage(): Promise<string | null> {
  return new Promise((resolve, reject) => {
    if (typeof document === 'undefined') {
      reject(new Error('Seletor de imagem indisponível.'))
      return
    }
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = 'image/*'
    input.style.display = 'none'
    let settled = false
    let focusTimer: ReturnType<typeof setTimeout> | null = null
    const finish = (value: string | null, failure?: unknown) => {
      if (settled) return
      settled = true
      if (focusTimer) clearTimeout(focusTimer)
      window.removeEventListener('focus', onWindowFocus)
      input.remove()
      if (failure) reject(failure)
      else resolve(value)
    }
    const onWindowFocus = () => {
      // Alguns navegadores não emitem "cancel" ao fechar o seletor sem arquivo.
      focusTimer = setTimeout(() => {
        if (!input.files || input.files.length === 0) finish(null)
      }, 500)
    }
    input.onchange = () => {
      const file = input.files?.[0]
      if (!file) {
        finish(null)
        return
      }
      encodeWallpaper(file)
        .then((data) => finish(data))
        .catch((error) => finish(null, error))
    }
    input.addEventListener('cancel', () => finish(null))
    window.addEventListener('focus', onWindowFocus, { once: true })
    document.body.appendChild(input)
    input.click()
  })
}

export async function discardWallpaperImage(_uri: string | null): Promise<void> {
  // No navegador o fundo fica no armazenamento local do Cais, não em arquivo.
}
