// @vitest-environment node
import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

const read = (path: string) =>
  readFileSync(new URL(`../public/${path}`, import.meta.url), 'utf8')

describe('manifest e metadados PWA', () => {
  it('declara nome, tema, modo standalone e ícones instaláveis', () => {
    const manifest = JSON.parse(read('manifest.webmanifest'))
    expect(manifest.name).toContain('Cais')
    expect(manifest.short_name).toBe('Cais')
    expect(manifest.display).toBe('standalone')
    expect(manifest.start_url).toBe('/')
    expect(manifest.theme_color).toMatch(/^#[0-9a-f]{6}$/i)
    const sizes = manifest.icons.map((icon: { sizes: string }) => icon.sizes)
    expect(sizes).toContain('192x192')
    expect(sizes).toContain('512x512')
    expect(
      manifest.icons.some((icon: { purpose?: string }) => icon.purpose === 'maskable'),
    ).toBe(true)
  })

  it('liga o manifest, a área segura e o ícone do iOS no HTML', () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8')
    expect(html).toContain('rel="manifest" href="/manifest.webmanifest"')
    expect(html).toContain('viewport-fit=cover')
    expect(html).toContain('rel="apple-touch-icon"')
    expect(html).toContain('apple-mobile-web-app-capable')
    expect(html).toContain('name="theme-color"')
  })
})
