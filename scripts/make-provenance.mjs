#!/usr/bin/env node
/**
 * Gera uma declaração de proveniência no formato in-toto/SLSA e assina o
 * payload com a mesma chave Ed25519 do manifesto.
 *
 * O GitHub não oferece attestation para repositório privado de usuário, então
 * esta é a camada verificável pelo consumidor sem depender do plano do GitHub.
 */

import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'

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

const keyArg = args.get('--key')
const keyPath = keyArg ? resolve(keyArg) : ''
const output = resolve(required('--output'))
const repository = required('--repository')
const commit = required('--commit')
const workflow = required('--workflow')
const runId = required('--run-id')
const subjectArg = required('--subjects')

const subjects = subjectArg
  .split(',')
  .filter(Boolean)
  .map((entry) => {
    const [name, path] = entry.split('=')
    if (!name || !path) {
      throw new Error(`subject inválido: ${entry}`)
    }
    const bytes = readFileSync(resolve(path))
    return { name: basename(name), bytes }
  })

const computed = subjects.map((item) => ({
  name: item.name,
  digest: { sha256: createHash('sha256').update(item.bytes).digest('hex') },
}))

const payload = {
  _type: 'https://in-toto.io/Statement/v1',
  subject: computed,
  predicateType: 'https://slsa.dev/provenance/v1',
  predicate: {
    buildDefinition: {
      buildType: 'https://actions.github.io/buildtypes/workflow/v1',
      externalParameters: {
        workflow: { repository, path: workflow },
        repository,
        commit,
        run_id: runId,
      },
      resolvedDependencies: [
        { uri: `git+https://github.com/${repository}@${commit}` },
      ],
    },
    runDetails: {
      builder: { id: `https://github.com/${repository}/actions` },
      metadata: { invocationId: runId },
    },
  },
}

if (!keyArg) {
  writeFileSync(output, `${JSON.stringify({ ...payload, signature: '' }, null, 2)}\n`)
  console.log(`proveniência não assinada: ${output}`)
  process.exit(0)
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

const canonical = JSON.stringify(payload)
const signature = sign(null, Buffer.from(canonical), privateKey).toString('hex')
writeFileSync(
  output,
  `${JSON.stringify({ ...payload, public_key: publicKey, signature }, null, 2)}\n`,
)
console.log(`proveniência: ${output}`)
console.log(`public_key: ${publicKey}`)
