#!/usr/bin/env node
/**
 * Verifica um manifesto de update contra uma chave pública Ed25519.
 *
 * Usado no dry-run, onde a chave é efêmera e o binário embutido ainda tem a
 * chave de produção. A serialização canônica repete a ordem do struct Rust.
 */

import { createPublicKey, verify } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const args = new Map()
for (let index = 2; index < process.argv.length; index += 2) {
  args.set(process.argv[index], process.argv[index + 1])
}

const manifestPath = resolve(args.get('--manifest') ?? '')
const publicKeyHex = (args.get('--public-key') ?? '').trim().toLowerCase()
if (!/^[0-9a-f]{64}$/.test(publicKeyHex)) {
  throw new Error('--public-key precisa ter 64 dígitos hexadecimais')
}

const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
const payload = manifest.payload ?? {}
if (payload.schema !== 1) {
  throw new Error('schema do manifesto precisa ser 1')
}
if (!['x86_64', 'aarch64'].includes(payload.architecture)) {
  throw new Error('arquitetura do manifesto inválida')
}
if (!/^[0-9a-f]{64}$/i.test(String(payload.sha256 ?? ''))) {
  throw new Error('sha256 do manifesto inválido')
}
if (!Number.isSafeInteger(payload.size) || payload.size < 1 || payload.size > 64 * 1024 * 1024) {
  throw new Error('size do manifesto inválido')
}
if (typeof payload.version !== 'string' || !payload.version) {
  throw new Error('version do manifesto inválida')
}
if (typeof payload.url !== 'string' || !payload.url) {
  throw new Error('url do manifesto inválida')
}
const canonical = JSON.stringify({
  schema: payload.schema,
  version: payload.version,
  architecture: payload.architecture,
  sha256: payload.sha256,
  size: payload.size,
  url: payload.url,
  published_at: payload.published_at,
  notes_url: payload.notes_url,
})
const signature = Buffer.from(manifest.signature ?? '', 'hex')
if (signature.length !== 64) {
  throw new Error('assinatura do manifesto inválida')
}

const spki = Buffer.concat([
  Buffer.from('302a300506032b6570032100', 'hex'),
  Buffer.from(publicKeyHex, 'hex'),
])
const key = createPublicKey({ key: spki, format: 'der', type: 'spki' })
if (!verify(null, Buffer.from(canonical), key, signature)) {
  throw new Error('assinatura do manifesto não confere')
}

console.log(`manifesto ok: ${payload.version} (${payload.architecture})`)
