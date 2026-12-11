#!/usr/bin/env node
/**
 * Gera o manifesto de update com assinatura vazia.
 *
 * O workflow de release chama `cais update sign` depois; este script só monta
 * o JSON na ordem canônica e valida o básico para evitar URL/arquitetura errada.
 */

import { writeFileSync } from 'node:fs'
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
  return value
}

const version = required('--version')
const architecture = required('--arch')
const sha256 = required('--sha256')
const size = Number(required('--size'))
const repository = required('--repository')
const tag = required('--tag')
const output = resolve(required('--output'))

if (!['x86_64', 'aarch64'].includes(architecture)) {
  throw new Error(`arquitetura inválida: ${architecture}`)
}
if (!/^[0-9a-f]{64}$/i.test(sha256)) {
  throw new Error('sha256 precisa ter 64 dígitos hexadecimais')
}
if (!Number.isSafeInteger(size) || size < 1 || size > 64 * 1024 * 1024) {
  throw new Error('size precisa ficar entre 1 byte e 64 MiB')
}
if (!/^v[0-9]+\.[0-9]+\.[0-9]+/.test(tag)) {
  throw new Error(`tag inválida: ${tag}`)
}

const asset = `cais-${architecture}-unknown-linux-musl`
const payload = {
  schema: 1,
  version,
  architecture,
  sha256: sha256.toLowerCase(),
  size,
  url: `https://github.com/${repository}/releases/download/${tag}/${asset}`,
  published_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
  notes_url: `https://github.com/${repository}/releases/tag/${tag}`,
}

writeFileSync(output, `${JSON.stringify({ payload, signature: '' }, null, 2)}\n`)
console.log(`manifesto: ${output}`)
