import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const index = fileURLToPath(new URL('../app/dist/index.html', import.meta.url))
let html = readFileSync(index, 'utf8')
html = html.replace('<html lang="en">', '<html lang="pt-BR">')
const head = `
    <meta name="description" content="Cais é um navegador de arquivos self-hosted leve para servidores." />
    <meta name="theme-color" content="#081221" media="(prefers-color-scheme: dark)" />
    <meta name="theme-color" content="#eef4fb" media="(prefers-color-scheme: light)" />
    <meta name="mobile-web-app-capable" content="yes" />
    <meta name="apple-mobile-web-app-capable" content="yes" />
    <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
    <meta name="apple-mobile-web-app-title" content="Cais" />
    <link rel="manifest" href="/manifest.webmanifest" />
    <link rel="apple-touch-icon" href="/icons/apple-touch-icon.png" />
    <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content" />
`
if (!html.includes('rel="manifest"')) {
  html = html.replace('</head>', `${head}</head>`)
}
writeFileSync(index, html)
console.log('index.html atualizado para PWA')
