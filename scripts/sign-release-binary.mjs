#!/usr/bin/env node
/**
 * Assina um binário com a mesma chave Ed25519 do manifesto.
 *
 * A chave é o seed cru de 32 bytes (o mesmo arquivo lido por `cais update
 * sign`). O Node a envolve em PKCS#8 só em memória; o `.sig` é hex de 64 bytes.
 * A assinatura é independente do manifesto e serve para auditoria/checagem
 * externa; o updater continua validando o manifesto e o SHA-256.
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

const keyPath = required('--key')
const inputPath = required('--input')
const outputPath = required('--output')

const seed = readFileSync(keyPath)
if (seed.length !== 32) {
  throw new Error('a chave precisa ter 32 bytes (seed Ed25519)')
}

// Prefixo PKCS#8 para Ed25519: 302e020100300506032b657004220420 + seed.
const der = Buffer.concat([
  Buffer.from('302e020100300506032b657004220420', 'hex'),
  seed,
])
const privateKey = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })
const publicDer = createPublicKey(privateKey).export({ format: 'der', type: 'spki' })
const publicKey = Buffer.from(publicDer).subarray(-32).toString('hex')

const data = readFileSync(inputPath)
const signature = sign(null, data, privateKey)
if (!verify(null, data, createPublicKey(privateKey), signature)) {
  throw new Error('a assinatura não verificou')
}

writeFileSync(outputPath, `${signature.toString('hex')}\n`)
console.log(`assinatura: ${outputPath}`)
console.log(`public_key: ${publicKey}`)
