import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..')

const packageVersion = JSON.parse(
  readFileSync(join(repo, 'package.json'), 'utf8'),
).version
const cargo = readFileSync(join(repo, 'Cargo.toml'), 'utf8')
const workspaceVersion = cargo.match(
  /\[workspace\.package\][\s\S]*?^version = "([^"]+)"/m,
)?.[1]
const mobilePackageVersion = JSON.parse(
  readFileSync(join(repo, 'app', 'package.json'), 'utf8'),
).version
const mobileApp = JSON.parse(
  readFileSync(join(repo, 'app', 'app.json'), 'utf8'),
)
const mobileAppVersion = mobileApp.expo?.version

const desktopManifest = readFileSync(join(repo, 'app/src-tauri/Cargo.toml'), 'utf8')
const desktopLock = readFileSync(join(repo, 'app/src-tauri/Cargo.lock'), 'utf8')
const desktopVersion = desktopManifest.match(/^version = "([^"]+)"/m)?.[1]
const desktopLockVersion = desktopLock.match(/name = "cais-desktop"\r?\nversion = "([^"]+)"/)?.[1]

const versions = {
  'package.json': packageVersion,
  'Cargo.toml': workspaceVersion,
  'app/package.json': mobilePackageVersion,
  'app/app.json': mobileAppVersion,
  'app/src-tauri/Cargo.toml': desktopVersion,
  'app/src-tauri/Cargo.lock': desktopLockVersion,
}

const unique = new Set(Object.values(versions))
if (unique.size !== 1) {
  console.error('Versões desalinhadas:', versions)
  process.exit(1)
}

const tag = process.env.WINDOWS_RELEASE_TAG || (process.env.GITHUB_REF_TYPE === 'tag' ? process.env.GITHUB_REF_NAME : '')
if ((tag || process.env.GITHUB_REF_TYPE === 'tag') && tag !== `v${packageVersion}`) {
  console.error(
    `Tag ${tag} não corresponde à versão v${packageVersion}.`,
  )
  process.exit(1)
}

console.log(`versão alinhada: ${packageVersion}`)
