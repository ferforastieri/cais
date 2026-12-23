#!/usr/bin/env node
/**
 * Assina uma declaração de proveniência gerada no CI (sem assinatura).
 *
 * Uso local, na máquina de release:
 *   node scripts/sign-provenance.mjs --statement provenance.unsigned.json \
 *     --key /caminho/seguro/cais-update-signing-key \
 *     --output provenance.intoto.json
 */

import { createPrivateKey, createPublicKey, sign } from 'node:crypto'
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

const statementPath = required('--statement')
const keyPath = required('--key')
const output = resolve(args.get('--output') ?? 'provenance.intoto.json')
const statement = JSON.parse(readFileSync(statementPath, 'utf8'))
if (statement.signature) {
  throw new Error('a declaração já está assinada; use a original do CI')
}

const payload = {
  _type: statement._type,
  subject: statement.subject,
  predicateType: statement.predicateType,
  predicate: statement.predicate,
}
if (!payload._type || !Array.isArray(payload.subject) || !payload.predicateType) {
  throw new Error('declaração de proveniência incompleta')
}

const seed = readFileSync(keyPath)
if (seed.length !== 32) {
  throw new Error('a chave precisa ter 32 bytes (seed Ed25519)')
}
const der = Buffer.concat([
  Buffer.from('302e020100300506032b657004220420', 'hex'),
  seed,
])
const privateKey = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })
const publicKey = Buffer.from(
  createPublicKey(privateKey).export({ format: 'der', type: 'spki' }),
)
  .subarray(-32)
  .toString('hex')

const signature = sign(null, Buffer.from(JSON.stringify(payload)), privateKey).toString('hex')
writeFileSync(
  output,
  `${JSON.stringify({ ...payload, public_key: publicKey, signature }, null, 2)}\n`,
)
console.log(`proveniência assinada: ${output}`)
console.log(`public_key: ${publicKey}`)
