import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createOfflineHtml, createServiceWorkerSource } from './sw-source.mjs'

const dist = fileURLToPath(new URL('../app/dist/', import.meta.url))

function walk(directory) {
  const files = []
  for (const name of readdirSync(directory)) {
    const full = join(directory, name)
    const stat = statSync(full)
    if (stat.isDirectory()) {
      files.push(...walk(full))
    } else {
      files.push(full)
    }
  }
  return files
}

const files = walk(dist).filter((file) => !file.endsWith(`${sep}sw.js`))
const shellFiles = files
  .map((file) => '/' + relative(dist, file).split(sep).join('/'))
  .filter(
    (path) =>
      path.startsWith('/_expo/static/') ||
      path.startsWith('/assets/') ||
      path.startsWith('/icons/') ||
      path === '/favicon.svg' ||
      path === '/favicon.ico' ||
      path === '/manifest.webmanifest',
  )
const precache = ['/', ...shellFiles]

const offline = createOfflineHtml()

// A versão cobre os arquivos do build e também o texto do service worker.
// Assim uma mudança só na lógica do SW troca o nome do cache e não reaproveita
// entradas antigas. O hash identifica o build; ele não assina os assets.
const seed = createServiceWorkerSource({ version: '0', precache, offline })
const hash = createHash('sha256')
for (const file of files.sort()) {
  hash.update(relative(dist, file))
  hash.update(readFileSync(file))
}
hash.update(seed)
const version = hash.digest('hex').slice(0, 16)

writeFileSync(
  join(dist, 'sw.js'),
  createServiceWorkerSource({ version, precache, offline }),
)
console.log(`sw.js gerado: versão ${version}, ${precache.length} arquivos no shell`)
