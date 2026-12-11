#!/usr/bin/env node
/**
 * Gera uma chave Ed25519 efêmera para o dry-run do release.
 * A privada vai para --out com modo 0600; a pública é impressa no stdout.
 */

import { createPublicKey, generateKeyPairSync } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const args = new Map()
for (let index = 2; index < process.argv.length; index += 2) {
  args.set(process.argv[index], process.argv[index + 1])
}
const out = args.get('--out')
if (!out) {
  throw new Error('faltou --out')
}
const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const seed = Buffer.from(
  privateKey.export({ format: 'der', type: 'pkcs8' }),
).subarray(-32)
const publicHex = Buffer.from(
  publicKey.export({ format: 'der', type: 'spki' }),
)
  .subarray(-32)
  .toString('hex')
writeFileSync(resolve(out), seed, { mode: 0o600 })
console.log(`public_key: ${publicHex}`)
