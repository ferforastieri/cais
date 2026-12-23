#!/usr/bin/env node
/**
 * Assina um manifesto de update com a chave Ed25519 local.
 *
 * Este script substitui o binário de release no caminho da chave: ele só lê o
 * seed, monta o payload canônico e grava a assinatura. A validação de campos
 * segue o struct Rust de `api/src/update.rs`.
 */

import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const args = new Map()
for (let index = 2; index < process.argv.length; index += 2) {
  args.set(process.argv[index], process.argv[index + 1])
}

function required(name) {
  const value = args.get(name)
  if (!value) {
    throw new Error(`faltou ${name}`)
  }
  return resolve(value)
}

const manifestPath = required('--manifest')
const keyPath = required('--key')
const output = resolve(args.get('--output') ?? manifestPath)

const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
if (typeof manifest.signature !== 'string' || manifest.signature.trim() !== '') {
  throw new Error('o manifesto precisa ter signature vazia')
}

const payload = manifest.payload ?? {}
if (payload.schema !== 1) {
  throw new Error('schema do manifesto precisa ser 1')
}
if (!/^v?[0-9]+\.[0-9]+\.[0-9]+/.test(String(payload.version ?? ''))) {
  throw new Error('version do manifesto não é semver')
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
for (const field of ['url', 'published_at', 'notes_url']) {
  if (typeof payload[field] !== 'string' || !payload[field]) {
    throw new Error(`${field} do manifesto inválido`)
  }
}
if (!/^https:\/\//.test(payload.url) && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])/.test(payload.url)) {
  throw new Error('url do manifesto precisa usar https')
}

// Mesma ordem e mesma serialização compacta do struct Rust.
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

const keyBytes = readFileSync(keyPath)
const seed = keyBytes.length === 32
  ? keyBytes
  : /^[0-9a-f]{64}$/i.test(keyBytes.toString('utf8').trim())
    ? Buffer.from(keyBytes.toString('utf8').trim(), 'hex')
    : null
if (!seed) {
  throw new Error('a chave precisa ter 32 bytes ou 64 dígitos hexadecimais')
}

const der = Buffer.concat([
  Buffer.from('302e020100300506032b657004220420', 'hex'),
  seed,
])
const privateKey = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })
const signature = sign(null, Buffer.from(canonical), privateKey)
if (!verify(null, Buffer.from(canonical), createPublicKey(privateKey), signature)) {
  throw new Error('a assinatura do manifesto não verificou')
}
const publicKey = Buffer.from(
  createPublicKey(privateKey).export({ format: 'der', type: 'spki' }),
)
  .subarray(-32)
  .toString('hex')

writeFileSync(
  output,
  `${JSON.stringify({ payload, signature: signature.toString('hex') }, null, 2)}\n`,
)
console.log(`manifesto assinado: ${output}`)
console.log(`public_key: ${publicKey}`)
