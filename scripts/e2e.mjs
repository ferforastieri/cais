#!/usr/bin/env node
/**
 * Smoke e2e do app universal servido como build estático da Expo.
 * Sobe um servidor local com a API mockada, autentica com device-login e
 * exercita login, árvore, arquivos, tema, busca, lixeira, chat/agente, configurações, envio e recebidos.
 */
import { createServer } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'

const rootDir = fileURLToPath(new URL('../app/dist/', import.meta.url))
const now = Date.now()
const devices = [
  { id: 'device-web', name: 'Navegador', platform: 'web', app_version: '0.1.6', push_enabled: false, current: true, created_at_ms: now - 1000, last_seen_ms: now },
  { id: 'device-phone', name: 'Meu celular', platform: 'android', app_version: '0.1.6', push_enabled: true, current: false, created_at_ms: now - 2000, last_seen_ms: now - 60000 },
]
const roots = [{ name: 'dados', read_only: false }]
const entries = [
  { name: 'notas.md', kind: 'file', size: 128, modified_ms: now - 1000, hidden: false },
  { name: 'Projetos', kind: 'directory', size: 0, modified_ms: now - 2000, hidden: false },
]
const textFile = {
  path: 'notas.md', size: 22, hash: 'sha256:demo', encoding: 'utf8', binary: false,
  editable: true, read_only: false, mime: 'text/markdown', content: '# Notas\n\nOlá Cais\n',
  start_line: 1, end_line: 4, total_lines: 4, truncated: false, warnings: [],
}
const trash = [
  { id: 'trash-1', root: 'dados', path: 'old/arquivo.txt', kind: 'file', size: 2048, mode: 420, deleted_at_ms: now - 3600000, expires_at_ms: now + 86400000, deleted_by: 'admin' },
]
let agentInstalled = false
let agentLoggedIn = false
const updateStatus = {
  enabled: true, current_version: '0.1.6', last_check_ms: now, last_attempt_ms: now,
  last_apply_ms: 0, last_error_ms: 0, last_status: 'up_to_date', available_version: null, last_error: null,
}
const transfers = []
const mime = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css',
  '.png': 'image/png', '.ico': 'image/x-icon', '.ttf': 'font/ttf', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json',
}

function json(res, data, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(data))
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  const path = url.pathname

  if (path === '/health') return json(res, { status: 'ok', version: '0.1.6' })
  if (path === '/api/auth/device-login' && req.method === 'POST') {
    return json(res, { token: 'cais_dt_teste', device: devices[0], user: { username: 'admin', role: 'admin' } })
  }
  if (path === '/api/roots') return json(res, { roots })
  if (path === '/api/devices' && req.method === 'GET') return json(res, { devices })
  if (path === '/api/share/transfers' && req.method === 'GET') return json(res, { transfers })
  if (path === '/api/share/transfers/inbox') return json(res, { transfers: [] })
  if (path === '/api/update/status') return json(res, updateStatus)
  if (path === '/api/agent/status') {
    return json(res, {
      phase: 'idle', operation: null, message: null, updated_at_ms: now,
      harness_url: 'http://127.0.0.1:4096',
      harness_installed: agentInstalled, harness_running: agentInstalled,
      configured: agentInstalled, mcp_installed: agentInstalled, mcp_configured: agentInstalled,
      authenticated: agentLoggedIn,
    })
  }
  if (path === '/api/agent/harness/install' && req.method === 'POST') {
    req.resume()
    agentInstalled = true
    return json(res, { phase: 'working', operation: 'harness', message: null, updated_at_ms: now })
  }
  if (path === '/api/agent/auth' && req.method === 'GET') {
    return json(res, {
      authenticated: agentLoggedIn,
      credentials: agentLoggedIn ? ['openai'] : [],
      methods: { openai: [{ type: 'api', label: 'Manually enter API Key' }] },
    })
  }
  if (path === '/api/agent/auth/api-key' && req.method === 'POST') {
    req.resume()
    agentLoggedIn = true
    res.writeHead(204)
    return res.end()
  }
  if (path === '/api/chat/config') return json(res, { harness_url: 'http://127.0.0.1:4096', last_error: null, updated_at_ms: now })
  if (path === '/api/chat/session') return json(res, { session: null, messages: [], has_more: false })
  if (path === '/api/trash' && req.method === 'GET') return json(res, { items: trash, next_cursor: null })
  if (path === '/api/settings/roots') {
    return json(res, { roots: [{ name: 'dados', path: '/srv/dados', read_only: false }] })
  }
  if (/^\/api\/roots\/[^/]+\/entries$/.test(path)) {
    const folder = url.searchParams.get('path') || ''
    return json(res, { root: 'dados', read_only: false, path: folder, sort: 'name', order: 'asc', entries: folder ? [] : entries, next_cursor: null })
  }
  if (/^\/api\/roots\/[^/]+\/file$/.test(path)) {
    if (req.method === 'PUT') {
      return json(res, { path: 'notas.md', size: 22, hash: 'sha256:novo', total_lines: 4, modified_ms: now })
    }
    return json(res, textFile)
  }
  if (/^\/api\/roots\/[^/]+\/search$/.test(path)) {
    return json(res, {
      root: 'dados', mode: 'name', query: url.searchParams.get('q') || '', path: '',
      items: [{ path: 'notas.md', name: 'notas.md', display_name: 'notas.md', unsafe_name: false, kind: 'file', size: 128, modified_ms: now, matches: [], matches_truncated: false }],
      next_cursor: null, truncated: false, reason: null, cancelled: false, elapsed_ms: 3,
      stats: { entries: 2, files_read: 0, skipped_binary: 0, files_capped: 0, skipped_ignored: 0, skipped_mounts: 0, skipped_symlinks: 0, skipped_depth: 0, skipped_errors: 0 },
    })
  }

  let pathName = decodeURIComponent(path)
  if (pathName === '/') pathName = '/index.html'
  const filePath = normalize(join(rootDir, pathName))
  if (!filePath.startsWith(rootDir)) return res.writeHead(403).end()
  try {
    const info = await stat(filePath)
    if (!info.isFile()) throw new Error('not file')
    const data = await readFile(filePath)
    res.writeHead(200, { 'content-type': mime[extname(filePath)] || 'application/octet-stream' })
    res.end(data)
  } catch {
    const index = await readFile(join(rootDir, 'index.html'))
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(index)
  }
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const address = server.address()
const base = `http://127.0.0.1:${address.port}`
const executablePath =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ||
  (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined)
const browser = await chromium.launch({ args: ['--no-sandbox'], executablePath })
const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, locale: 'pt-BR' })
const errors = []
page.on('pageerror', (error) => errors.push(String(error)))
page.on('console', (message) => {
  if (message.type() === 'error') errors.push(message.text())
})

function check(condition, message) {
  if (!condition) throw new Error(message)
}

try {
  await page.goto(base, { waitUntil: 'domcontentloaded' })
  await page.getByText('Entrar no Cais').first().waitFor({ timeout: 15000 })
  await page.getByPlaceholder('https://cais.exemplo.com').fill(base)
  await page.getByPlaceholder('admin').fill('admin')
  await page.getByPlaceholder('Sua senha do Cais').fill('senha-de-teste-1234')
  await page.getByRole('button', { name: 'Entrar no Cais' }).click()
  await page.getByText('notas.md').first().waitFor({ timeout: 15000 })
  check((await page.getByText('Projetos').count()) > 0, 'árvore/listagem deveria mostrar Projetos')

  await page.getByText('notas.md').first().dblclick()
  await page.getByText('# Notas').waitFor({ timeout: 10000 })
  await page.getByRole('button', { name: 'Fechar' }).last().click()

  await page.getByText('notas.md').first().click({ button: 'right' })
  await page.getByText('Visualizar', { exact: true }).waitFor({ timeout: 5000 })
  await page.keyboard.press('Escape')

  await page.getByPlaceholder('Buscar arquivos por nome…').fill('notas')
  await page.getByText('notas.md').first().waitFor({ timeout: 10000 })
  await page.getByRole('button', { name: 'Limpar busca' }).click()

  await page.getByRole('button', { name: 'Lixeira', exact: true }).click()
  await page.getByText('old/arquivo.txt').waitFor({ timeout: 10000 })

  await page.getByRole('button', { name: 'Chat', exact: true }).click()
  await page.getByRole('button', { name: 'Instalar e conectar' }).click()
  await page.getByRole('button', { name: 'Entrar com chave' }).waitFor({ timeout: 10000 })
  await page.getByPlaceholder('Cole a chave do provedor').fill('sk-teste')
  await page.getByRole('button', { name: 'Entrar com chave' }).click()
  await page.getByPlaceholder('Peça algo sobre esta pasta…').waitFor({ timeout: 10000 })

  await page.getByRole('button', { name: 'Abrir menu do usuário' }).click()
  await page.getByRole('button', { name: 'Configurações', exact: true }).click()
  await page.getByText('Atualizações', { exact: true }).waitFor({ timeout: 10000 })
  await page.getByText('/srv/dados').waitFor({ timeout: 10000 })

  await page.getByRole('button', { name: 'Transferir', exact: true }).click()
  await page.getByText('Meu celular').first().waitFor({ timeout: 10000 })
  await page.getByText('Nenhum arquivo recebido').waitFor({ timeout: 10000 })
  await page.getByText('Este aparelho', { exact: true }).waitFor({ timeout: 10000 })

  check(errors.length === 0, `erros de runtime: ${errors.slice(0, 3).join(' | ')}`)
  console.log('e2e ok')
} finally {
  await browser.close()
  server.close()
}
