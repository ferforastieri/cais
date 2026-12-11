#!/usr/bin/env node
/**
 * Verifica a declaração de proveniência assinada e os hashes dos subjects.
 */

import { createHash, createPublicKey, verify } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const args = new Map()
for (let index = 2; index < process.argv.length; index += 2) {
  args.set(process.argv[index], process.argv[index + 1])
}

const statementPath = resolve(args.get('--statement') ?? '')
const baseDir = resolve(args.get('--base-dir') ?? '.')
const publicKeyHex = (args.get('--public-key') ?? '').trim().toLowerCase()
const statement = JSON.parse(readFileSync(statementPath, 'utf8'))
const keyHex = publicKeyHex || String(statement.public_key ?? '').toLowerCase()
if (!/^[0-9a-f]{64}$/.test(keyHex)) {
  throw new Error('chave pública da proveniência inválida')
}

const payload = {
  _type: statement._type,
  subject: statement.subject,
  predicateType: statement.predicateType,
  predicate: statement.predicate,
}
const signature = Buffer.from(statement.signature ?? '', 'hex')
if (signature.length !== 64) {
  throw new Error('assinatura da proveniência inválida')
}
const spki = Buffer.concat([
  Buffer.from('302a300506032b6570032100', 'hex'),
  Buffer.from(keyHex, 'hex'),
])
const key = createPublicKey({ key: spki, format: 'der', type: 'spki' })
if (!verify(null, Buffer.from(JSON.stringify(payload)), key, signature)) {
  throw new Error('assinatura da proveniência não confere')
}

for (const subject of statement.subject ?? []) {
  const path = join(baseDir, subject.name)
  const digest = createHash('sha256').update(readFileSync(path)).digest('hex')
  if (digest !== subject.digest?.sha256) {
    throw new Error(`hash do subject não confere: ${subject.name}`)
  }
}
console.log(`proveniência ok: ${statement.subject?.length ?? 0} subjects`)
