import type { PickedChatImage } from './api'

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(new Error('Não foi possível ler a imagem escolhida.'))
    reader.readAsDataURL(file)
  })
}

export async function pickChatImages(limit: number): Promise<PickedChatImage[]> {
  if (typeof document === 'undefined') return []
  return new Promise((resolve, reject) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = 'image/png,image/jpeg,image/webp,image/gif,image/heic,image/heif,image/avif,image/bmp'
    input.multiple = limit > 1
    input.style.position = 'fixed'
    input.style.left = '-9999px'
    input.style.top = '0'
    input.setAttribute('aria-hidden', 'true')
    document.body.appendChild(input)
    let settled = false
    const finish = (callback: () => void) => {
      if (settled) return
      settled = true
      input.remove()
      callback()
    }
    input.addEventListener('change', () => {
      const files = Array.from(input.files ?? [])
      if (files.length === 0) {
        finish(() => resolve([]))
        return
      }
      if (files.length > limit) {
        finish(() =>
          reject(new Error(`Escolha no máximo ${limit} ${limit === 1 ? 'imagem' : 'imagens'} por vez.`)),
        )
        return
      }
      void (async () => {
        try {
          const picked: PickedChatImage[] = []
          for (const file of files) {
            const previewUri = await readAsDataUrl(file)
            const comma = previewUri.indexOf(',')
            if (comma < 0) throw new Error('Não foi possível ler a imagem escolhida.')
            picked.push({
              name: file.name || 'imagem',
              mime: file.type || 'image/png',
              size: file.size,
              data: previewUri.slice(comma + 1),
              previewUri,
            })
          }
          finish(() => resolve(picked))
        } catch (error) {
          finish(() =>
            reject(error instanceof Error ? error : new Error('Não foi possível ler a imagem escolhida.')),
          )
        }
      })()
    })
    input.addEventListener('cancel', () => finish(() => resolve([])))
    input.click()
  })
}
