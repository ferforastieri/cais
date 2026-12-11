#!/usr/bin/env node
/**
 * Gera um SBOM CycloneDX mínimo a partir do Cargo.lock e do package-lock.
 *
 * Não substitui um scanner de vulnerabilidade: lista os componentes e versões
 * que entram no binário e no front, para o artefato de release.
 */

import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const args = new Map()
for (let index = 2; index < process.argv.length; index += 2) {
  args.set(process.argv[index], process.argv[index + 1])
}
const output = resolve(args.get('--output') ?? 'sbom.cdx.json')
const packageJson = JSON.parse(readFileSync('package.json', 'utf8'))

const metadata = JSON.parse(
  execFileSync('cargo', ['metadata', '--format-version', '1', '--locked'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  }),
)

const components = new Map()
for (const pkg of metadata.packages ?? []) {
  if (!pkg.name || !pkg.version) {
    continue
  }
  const purl = `pkg:cargo/${encodeURIComponent(pkg.name)}@${pkg.version}`
  components.set(purl, {
    type: 'library',
    name: pkg.name,
    version: pkg.version,
    purl,
  })
}

const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'))
for (const [path, pkg] of Object.entries(lock.packages ?? {})) {
  if (!path.startsWith('node_modules/') || !pkg.version) {
    continue
  }
  const name = path.slice('node_modules/'.length)
  const purl = `pkg:npm/${encodeURIComponent(name)}@${pkg.version}`
  if (!components.has(purl)) {
    components.set(purl, { type: 'library', name, version: pkg.version, purl })
  }
}

const bom = {
  bomFormat: 'CycloneDX',
  specVersion: '1.5',
  version: 1,
  metadata: {
    component: {
      type: 'application',
      name: packageJson.name,
      version: packageJson.version,
    },
  },
  components: [...components.values()].sort((left, right) =>
    left.purl.localeCompare(right.purl),
  ),
}

writeFileSync(output, `${JSON.stringify(bom, null, 2)}\n`)
console.log(`SBOM: ${output} (${bom.components.length} componentes)`)
