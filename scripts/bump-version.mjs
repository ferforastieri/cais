#!/usr/bin/env node
/**
 * Calcula a próxima versão ou alinha a versão de todos os manifestos do
 * monorepo no mesmo valor.
 *
 * Uso:
 *   node scripts/bump-version.mjs --next <atual> [ultima-tag]
 *   node scripts/bump-version.mjs <nova-versao>
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

function parse(value) {
  if (!semver.test(value)) {
    throw new Error(`versão inválida: ${value}`)
  }
  return value.split('.').map(Number)
}

function compare(left, right) {
  const a = parse(left)
  const b = parse(right)
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index]
  }
  return 0
}

function nextVersion(current, latest) {
  parse(current)
  const candidateLatest = latest && semver.test(latest) ? latest : '0.0.0'
  if (compare(current, candidateLatest) > 0) {
    return current
  }
  const base = compare(current, candidateLatest) > 0 ? current : candidateLatest
  const [major, minor, patch] = parse(base)
  return `${major}.${minor}.${patch + 1}`
}

function update(path, transform) {
  const full = join(root, path)
  const before = readFileSync(full, 'utf8')
  const after = transform(before)
  if (after !== before) {
    writeFileSync(full, after)
    console.log(`atualizado: ${path}`)
  }
}

function updateJson(path, transform) {
  update(path, (raw) => {
    const data = JSON.parse(raw)
    transform(data)
    return `${JSON.stringify(data, null, 2)}\n`
  })
}

function updateText(path, pattern, version, expected = 1) {
  update(path, (raw) => {
    let count = 0
    const next = raw.replace(pattern, (match, prefix, suffix) => {
      count += 1
      return `${prefix}${version}${suffix}`
    })
    if (count !== expected) {
      throw new Error(`${path}: esperava ${expected} ocorrência(s), achei ${count}`)
    }
    return next
  })
}

function bumpCargoLock(raw, name, version) {
  const pattern = new RegExp(
    `(\\[\\[package\\]\\]\\nname = "${name}"\\nversion = ")[^"]+(")`,
  )
  let count = 0
  const next = raw.replace(pattern, (match, prefix, suffix) => {
    count += 1
    return `${prefix}${version}${suffix}`
  })
  if (count !== 1) {
    throw new Error(`Cargo.lock: entrada ${name} não encontrada`)
  }
  return next
}

const args = process.argv.slice(2)
if (args[0] === '--next') {
  if (!args[1] || args.length > 3) {
    throw new Error('uso: bump-version.mjs --next <atual> [ultima-tag]')
  }
  console.log(nextVersion(args[1], args[2]))
  process.exit(0)
}

if (args.length !== 1 || !semver.test(args[0])) {
  throw new Error('uso: bump-version.mjs <nova-versao>')
}
const version = args[0]

updateJson('package.json', (data) => {
  data.version = version
})
updateJson('package-lock.json', (data) => {
  data.version = version
  if (data.packages?.['']) data.packages[''].version = version
  if (data.packages?.['web']) data.packages['web'].version = version
})
updateJson('web/package.json', (data) => {
  data.version = version
})
updateJson('native/package.json', (data) => {
  data.version = version
})
updateJson('native/package-lock.json', (data) => {
  data.version = version
  if (data.packages?.['']) data.packages[''].version = version
})
updateJson('native/src-tauri/tauri.conf.json', (data) => {
  data.version = version
})
updateText(
  'Cargo.toml',
  /(\[workspace\.package\][\s\S]*?^version = ")[^"]+(")/m,
  version,
)
updateText('native/src-tauri/Cargo.toml', /^(version = ")[^"]+(")/m, version)
update('Cargo.lock', (raw) => bumpCargoLock(raw, 'cais-api', version))
update('native/src-tauri/Cargo.lock', (raw) => bumpCargoLock(raw, 'cais-native', version))

console.log(`versão alinhada em ${version}`)
