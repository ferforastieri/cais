// @vitest-environment node
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

function channel(value: string): number {
  const normalized = value / 255
  return normalized <= 0.03928 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4
}

function luminance(hex: string): number {
  const value = hex.replace('#', '')
  const full =
    value.length === 3
      ? value
          .split('')
          .map((part) => part + part)
          .join('')
      : value
  const [r, g, b] = [0, 2, 4].map((index) => channel(parseInt(full.slice(index, index + 2), 16)))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrast(foreground: string, background: string): number {
  const first = luminance(foreground)
  const second = luminance(background)
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05)
}

function tokens(block: string): Record<string, string> {
  const result: Record<string, string> = {}
  for (const match of block.matchAll(/--cais-([a-z-]+):\s*(#[0-9a-fA-F]{3,6})/g)) {
    result[match[1]] = match[2]
  }
  return result
}

const css = readFileSync(fileURLToPath(new URL('../src/index.css', import.meta.url)), 'utf8')
const lightBlock = css.slice(css.indexOf(':root'), css.indexOf("[data-theme='dark']"))
const darkBlock = css.slice(css.indexOf("[data-theme='dark']"), css.indexOf('@theme'))

describe('contraste dos temas', () => {
  const themes = [
    ['claro', tokens(lightBlock)],
    ['escuro', tokens(darkBlock)],
  ] as const

  for (const [name, theme] of themes) {
    it(`mantém texto normal em 4,5:1 no tema ${name}`, () => {
      const pairs: [string, string][] = [
        ['ink', 'panel'],
        ['ink', 'bg'],
        ['muted', 'panel'],
        ['muted', 'bg'],
        ['accent', 'panel'],
        ['accent-ink', 'accent'],
        ['danger-on', 'danger'],
        ['danger-ink', 'danger-soft'],
        ['warn-ink', 'warn-soft'],
      ]
      for (const [foreground, background] of pairs) {
        const ratio = contrast(theme[foreground], theme[background])
        expect(ratio, `${name}: ${foreground} sobre ${background}`).toBeGreaterThanOrEqual(4.5)
      }
    })

    it(`mantém foco e limites de componente em 3:1 no tema ${name}`, () => {
      const pairs: [string, string][] = [
        ['focus', 'panel'],
        ['focus', 'bg'],
        ['line-strong', 'panel'],
        ['line-strong', 'bg'],
      ]
      for (const [foreground, background] of pairs) {
        const ratio = contrast(theme[foreground], theme[background])
        expect(ratio, `${name}: ${foreground} sobre ${background}`).toBeGreaterThanOrEqual(3)
      }
    })
  }
})
