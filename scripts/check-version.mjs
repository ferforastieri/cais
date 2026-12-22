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

const versions = {
  'package.json': packageVersion,
  'Cargo.toml': workspaceVersion,
  'app/package.json': mobilePackageVersion,
  'app/app.json': mobileAppVersion,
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
