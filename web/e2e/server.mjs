import { spawn } from 'node:child_process'
import { createWriteStream, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { startHarness } from './fake-harness.mjs'

/// Sobe a API real com um data_dir temporário e o harness falso na mesma
/// máquina. O Playwright usa este processo como `webServer`.

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const port = Number(process.env.E2E_PORT ?? 18887)
const harnessPort = Number(process.env.E2E_HARNESS_PORT ?? 18097)
const baseUrl = `http://127.0.0.1:${port}`
const binary = process.env.CAIS_BIN ?? join(root, 'target/debug/cais')
const storage = join(here, '.tmp')

if (!existsSync(binary)) {
  console.error(
    `binário não encontrado em ${binary}; rode \`cargo build -p cais-api\` antes do e2e`,
  )
  process.exit(1)
}

if (!existsSync(join(root, 'web/dist/index.html'))) {
  console.error('web/dist/index.html ausente; rode `npm run build` antes do e2e')
  process.exit(1)
}

rmSync(storage, { recursive: true, force: true })
const dataDir = join(storage, 'data')
const rootDir = join(storage, 'roots', 'dados')
mkdirSync(join(rootDir, 'subpasta'), { recursive: true })
writeFileSync(join(rootDir, 'ola.txt'), 'Olá do Cais\nSegunda linha\n')
writeFileSync(join(rootDir, 'nota.txt'), 'nota de teste\n')
writeFileSync(join(rootDir, 'subpasta', 'arquivo.txt'), 'dentro da subpasta\n')
writeFileSync(join(rootDir, 'relatorio-2026.txt'), 'relatório anual\n')

const configPath = join(storage, 'cais.toml')
writeFileSync(
  configPath,
  `bind = "127.0.0.1:${port}"
data_dir = "${dataDir}"
cookie_secure = "never"
allow_insecure_cookies = true
session_ttl_hours = 24
log_level = "warn"
log_format = "json"
max_upload_bytes = 1073741824

[[roots]]
name = "dados"
path = "${rootDir}"
read_only = false
`,
)

const log = createWriteStream(join(storage, 'server.log'), { flags: 'a' })
const child = spawn(binary, ['serve'], {
  cwd: root,
  env: { ...process.env, CAIS_CONFIG: configPath },
  stdio: ['ignore', 'pipe', 'pipe'],
})
child.stdout.pipe(log)
child.stderr.pipe(log)
child.stdout.on('data', (chunk) => process.stdout.write(chunk))
child.stderr.on('data', (chunk) => process.stderr.write(chunk))

let harness

async function waitForHealth(timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${baseUrl}/health`)
      if (response.ok) {
        return
      }
    } catch {
      // ainda subindo
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new Error(`a API não respondeu em ${baseUrl}/health`)
}

async function stop(code = 0) {
  child.kill('SIGTERM')
  await harness?.close()
  await new Promise((resolve) => setTimeout(resolve, 300))
  child.kill('SIGKILL')
  process.exit(code)
}

process.on('SIGTERM', () => void stop(0))
process.on('SIGINT', () => void stop(0))
child.on('exit', (code) => {
  console.error(`API encerrou com código ${code}; veja ${join(storage, 'server.log')}`)
  process.exit(code ?? 1)
})

harness = await startHarness(harnessPort)
await waitForHealth()
console.log(`e2e pronto em ${baseUrl} (harness falso em ${harness.url})`)
