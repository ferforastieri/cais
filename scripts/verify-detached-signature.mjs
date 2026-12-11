#!/usr/bin/env node
/**
 * Verifica uma assinatura Ed25519 destacada (hex) de um arquivo.
 *
 * Uso:
 *   node scripts/verify-detached.mjs --file SHA256SUMS \
 *     --signature SHA256SUMS.sig --public-key <64 hex>
 */

import { createPublicKey, verify } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const args = new Map()
for (let index = 2; index < process.argv.length; index += 2) {
  args.set(process.argv[index], process.argv[index + 1])
}

const file = resolve(args.get('--file') ?? '')
const signaturePath = resolve(args.get('--signature') ?? '')
const publicKeyHex = (args.get('--public-key') ?? '').trim().toLowerCase()
if (!/^[0-9a-f]{64}$/.test(publicKeyHex)) {
  throw new Error('--public-key precisa ter 64 dígitos hexadecimais')
}

const signature = Buffer.from(readFileSync(signaturePath, 'utf8').trim(), 'hex')
if (signature.length !== 64) {
  throw new Error('assinatura destacada inválida')
}
const spki = Buffer.concat([
  Buffer.from('302a300506032b6570032100', 'hex'),
  Buffer.from(publicKeyHex, 'hex'),
])
const key = createPublicKey({ key: spki, format: 'der', type: 'spki' })
if (!verify(null, readFileSync(file), key, signature)) {
  throw new Error('assinatura destacada não confere')
}
console.log(`assinatura ok: ${file}`)
