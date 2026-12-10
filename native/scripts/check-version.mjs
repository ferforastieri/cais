import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..', '..')

const packageVersion = JSON.parse(
  readFileSync(join(repo, 'package.json'), 'utf8'),
).version
const cargo = readFileSync(join(repo, 'Cargo.toml'), 'utf8')
const workspaceVersion = cargo.match(
  /\[workspace\.package\][\s\S]*?^version = "([^"]+)"/m,
)?.[1]
const nativeCargo = readFileSync(
  join(repo, 'native', 'src-tauri', 'Cargo.toml'),
  'utf8',
)
const nativeVersion = nativeCargo.match(/^version = "([^"]+)"/m)?.[1]
const nativePackageVersion = JSON.parse(
  readFileSync(join(repo, 'native', 'package.json'), 'utf8'),
).version
const tauriVersion = JSON.parse(
  readFileSync(join(repo, 'native', 'src-tauri', 'tauri.conf.json'), 'utf8'),
).version

const versions = {
  'package.json': packageVersion,
  'Cargo.toml': workspaceVersion,
  'native/Cargo.toml': nativeVersion,
  'native/package.json': nativePackageVersion,
  'native/tauri.conf.json': tauriVersion,
}

const unique = new Set(Object.values(versions))
if (unique.size !== 1) {
  console.error('Versões desalinhadas:', versions)
  process.exit(1)
}

if (process.env.GITHUB_REF_TYPE === 'tag' && process.env.GITHUB_REF_NAME !== `v${packageVersion}`) {
  console.error(
    `Tag ${process.env.GITHUB_REF_NAME} não corresponde à versão v${packageVersion}.`,
  )
  process.exit(1)
}

console.log(`versão alinhada: ${packageVersion}`)
