import AsyncStorage from '@react-native-async-storage/async-storage'

// One storage operation per page. Reuse vacant slots after a complete inventory.
type Entry = { id: string; version: string; digest?: string; pendingDigest?: string }
type Page = (Entry | null)[]
const width = 128
export class BackupIndex {
  private pages: Page[] = []
  private slots = new Map<string, number>()
  private free: number[] = []
  private dirty = new Set<number>()
  private storedPages = 0
  private prefix: string
  cursor = 0
  constructor(key: string) {
    this.prefix = key + ':index:'
  }
  async load() {
    const meta = JSON.parse((await AsyncStorage.getItem(this.prefix)) ?? '{}')
    this.storedPages = meta.pages ?? 0
    this.cursor = meta.cursor ?? 0
    for (let i = 0; i < meta.pages; i++) {
      const page: Page = JSON.parse((await AsyncStorage.getItem(this.prefix + i)) ?? '[]')
      this.pages.push(page)
      page.forEach((row, j) => {
        if (row) this.slots.set(row.id, i * width + j)
        else this.free.push(i * width + j)
      })
    }
  }
  private page(i: number) {
    const page = this.pages[i]
    if (!page) throw Error('Índice de backup incompleto.')
    return page
  }
  get(id: string) {
    const slot = this.slots.get(id)
    if (slot !== undefined) return this.pages[Math.floor(slot / width)]?.[slot % width]
  }
  put(row: Entry) {
    let slot = this.slots.get(row.id) ?? this.free.pop()
    if (slot === undefined) {
      if (!this.pages.length || this.pages.at(-1)?.length === width) this.pages.push([])
      slot = (this.pages.length - 1) * width + (this.pages.at(-1)?.length ?? 0)
    }
    this.slots.set(row.id, slot)
    const page = Math.floor(slot / width)
    this.page(page)[slot % width] = row
    this.dirty.add(page)
  }
  prune(seen: Set<string>) {
    for (const [id, slot] of this.slots)
      if (!seen.has(id)) {
        const page = Math.floor(slot / width)
        this.page(page)[slot % width] = null
        this.slots.delete(id)
        this.dirty.add(page)
      }
    while (this.pages.length && this.pages.at(-1)?.every((row) => !row)) {
      this.pages.pop()
      this.dirty.delete(this.pages.length)
    }
  }
  async flush() {
    try {
      for (const i of this.dirty)
        await AsyncStorage.setItem(this.prefix + i, JSON.stringify(this.pages[i]))
      await AsyncStorage.setItem(
        this.prefix,
        JSON.stringify({ pages: this.pages.length, cursor: this.cursor }),
      )
      for (let i = this.pages.length; i < this.storedPages; i++)
        await AsyncStorage.removeItem(this.prefix + i)
      this.storedPages = this.pages.length
      this.dirty.clear()
    } catch {
      throw Error('Sem espaço local para salvar a fila. Libere espaço e tente novamente.')
    }
  }
}

export function mediaExtension(name: string) {
  return name.match(/\.(mp4|mov|webm|m4v|avi|wmv|bmp|tiff?|jpe?g|png|webp|gif|heic|heif|avif)$/i)?.[1]?.toLowerCase()
}
