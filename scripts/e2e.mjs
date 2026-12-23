#!/usr/bin/env node
/**
 * Smoke e2e do app universal servido como build estático da Expo.
 * Sobe um servidor local com a API mockada, autentica com device-login e
 * exercita login, árvore, arquivos, tema, busca, lixeira, configurações, envio e recebidos.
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
const updateStatus = {
  enabled: true, current_version: '0.1.6', last_check_ms: now, last_attempt_ms: now,
  last_apply_ms: 0, last_error_ms: 0, last_status: 'up_to_date', available_version: null, last_error: null,
}
const transfers = []
let transferSeq = 0
const uploadChunks = []
let failNextUpload = false
let slowUpload = false
const mime = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css',
  '.png': 'image/png', '.ico': 'image/x-icon', '.ttf': 'font/ttf', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json',
}

function json(res, data, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(data))
}

function readRawBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks)))
  })
}

async function readJsonBody(req) {
  const raw = await readRawBody(req)
  try {
    return JSON.parse(raw.toString('utf8') || '{}')
  } catch {
    return {}
  }
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
    })
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {})
      } catch {
        resolve({})
      }
    })
  })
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
  if (path === '/api/devices/me' && req.method === 'PATCH') {
    const body = await readJsonBody(req)
    if (typeof body.name === 'string' && body.name.trim()) devices[0].name = body.name.trim()
    return json(res, devices[0])
  }
  if (path === '/api/share/transfers' && req.method === 'GET') return json(res, { transfers })
  if (path === '/api/share/transfers' && req.method === 'POST') {
    const body = await readJsonBody(req)
    transferSeq += 1
    const id = `tr-${transferSeq}`
    const target = devices.find((device) => device.id === body.target_device_id)
    const transfer = {
      id,
      role: 'sent',
      sender_device_id: devices[0].id,
      sender_name: devices[0].name,
      target_device_id: body.target_device_id,
      target_name: target?.name || 'Meu celular',
      file_name: body.file_name,
      mime_type: body.mime_type || 'application/octet-stream',
      size: body.size,
      offset: 0,
      status: 'uploading',
      created_at_ms: Date.now(),
      updated_at_ms: Date.now(),
      expires_at_ms: now + 72 * 3600 * 1000,
      completed_at_ms: null,
      received_at_ms: null,
    }
    transfers.unshift(transfer)
    return json(res, { transfer }, 201)
  }
  if (path === '/api/share/transfers/inbox') return json(res, { transfers: [] })
  const transferMatch = path.match(/^\/api\/share\/transfers\/([^/]+)$/)
  if (transferMatch && req.method === 'PUT') {
    const transfer = transfers.find((item) => item.id === transferMatch[1])
    if (!transfer) return json(res, { error: 'não encontrada', code: 'nao_encontrada' }, 404)
    if (transfer.status === 'canceled') {
      return json(res, { error: 'esta transferência não aceita mais dados', code: 'conflito' }, 409)
    }
    const raw = await readRawBody(req)
    if (failNextUpload) {
      failNextUpload = false
      return json(res, { error: 'falha simulada no envio', code: 'falha_simulada' }, 400)
    }
    if (slowUpload) {
      slowUpload = false
      await new Promise((resolve) => setTimeout(resolve, 800))
      if (transfer.status === 'canceled') {
        return json(res, { error: 'esta transferência não aceita mais dados', code: 'conflito' }, 409)
      }
    }
    const offset = Number(req.headers['upload-offset'] || 0)
    if (offset !== transfer.offset) {
      return json(res, { error: 'offset incorreto', code: 'offset_incorreto', offset: transfer.offset }, 409)
    }
    if (transfer.offset + raw.length > transfer.size) {
      return json(res, { error: 'arquivo maior que o total', code: 'requisicao_invalida' }, 400)
    }
    uploadChunks.push(raw)
    transfer.offset += raw.length
    transfer.updated_at_ms = Date.now()
    return json(res, { transfer })
  }
  if (transferMatch && req.method === 'DELETE') {
    const transfer = transfers.find((item) => item.id === transferMatch[1])
    if (transfer) {
      transfer.status = 'canceled'
      transfer.updated_at_ms = Date.now()
    }
    res.writeHead(204)
    return res.end()
  }
  const completeMatch = path.match(/^\/api\/share\/transfers\/([^/]+)\/complete$/)
  if (completeMatch && req.method === 'POST') {
    const transfer = transfers.find((item) => item.id === completeMatch[1])
    if (!transfer) return json(res, { error: 'não encontrada', code: 'nao_encontrada' }, 404)
    transfer.status = 'ready'
    transfer.offset = transfer.size
    transfer.updated_at_ms = Date.now()
    return json(res, { transfer })
  }
  if (path === '/api/update/status') return json(res, updateStatus)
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

  check(
    (await page.getByRole('button', { name: 'Chat', exact: true }).count()) === 0,
    'a tela Chat deveria ter saído da navegação',
  )
  check(
    (await page.getByRole('button', { name: 'Comandos', exact: true }).count()) === 0,
    'a paleta Comandos deveria ter saído da barra lateral',
  )
  await page.keyboard.press('Control+K')
  check(
    (await page.getByText('Comandos', { exact: true }).count()) === 0,
    'Ctrl+K não deveria abrir a paleta Comandos',
  )

  await page.getByRole('button', { name: 'Abrir menu do usuário' }).click()
  await page.getByRole('button', { name: 'Configurações', exact: true }).click()
  await page.getByText('Atualizações', { exact: true }).waitFor({ timeout: 10000 })
  await page.getByText('/srv/dados').waitFor({ timeout: 10000 })

  await page.getByRole('button', { name: 'Transferir', exact: true }).click()
  await page.getByText('Enviar', { exact: true }).waitFor({ timeout: 10000 })
  await page.getByText('Este aparelho', { exact: true }).waitFor({ timeout: 10000 })
  await page.getByText('Recebidos', { exact: true }).waitFor({ timeout: 10000 })
  check(
    (await page.getByText('Aparelhos', { exact: true }).count()) === 0,
    'o painel Aparelhos deveria ter saído da tela',
  )
  await page.getByText('Meu celular').first().waitFor({ timeout: 10000 })
  await page.getByText('Nenhum arquivo recebido').waitFor({ timeout: 10000 })

  await page.getByRole('button', { name: /Alterar nome do aparelho: Navegador/ }).click()
  await page.getByText('Nome do aparelho', { exact: true }).waitFor({ timeout: 5000 })
  await page.getByPlaceholder('Ex.: Notebook do trabalho').fill('Notebook da sala')
  await page.getByRole('button', { name: 'Salvar nome' }).click()
  await page
    .getByRole('button', { name: /Alterar nome do aparelho: Notebook da sala/ })
    .waitFor({ timeout: 10000 })
  check(
    devices[0].name === 'Notebook da sala',
    'o novo nome do aparelho deveria ser salvo no servidor',
  )

  const [transferChooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: 'Escolher arquivos' }).click(),
  ])
  await transferChooser.setFiles({
    name: 'relatorio.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('conteudo de teste'),
  })
  await page.getByText('relatorio.txt').first().waitFor({ timeout: 10000 })
  await page.getByRole('button', { name: 'Enviar para Meu celular' }).click()
  await page.getByText('Enviado', { exact: true }).first().waitFor({ timeout: 10000 })
  check(
    transfers.length === 1 && transfers[0].status === 'ready' && transfers[0].offset === 17,
    'o servidor mock deveria ter recebido a transferência completa',
  )
  check(
    Buffer.concat(uploadChunks).toString('utf8') === 'conteudo de teste',
    'os blocos enviados pelo navegador deveriam ter o conteúdo do arquivo',
  )

  failNextUpload = true
  const [retryChooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: 'Escolher arquivos' }).click(),
  ])
  await retryChooser.setFiles({
    name: 'reenviar.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('tentar de novo'),
  })
  await page.getByText('reenviar.txt').first().waitFor({ timeout: 10000 })
  await page.getByRole('button', { name: 'Enviar para Meu celular' }).click()
  await page.getByText('Falhou', { exact: true }).first().waitFor({ timeout: 10000 })
  await page.getByRole('button', { name: 'Tentar' }).click()
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (transfers.some((item) => item.file_name === 'reenviar.txt' && item.status === 'ready')) break
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  check(
    transfers.some((item) => item.file_name === 'reenviar.txt' && item.status === 'ready'),
    'o envio retentado deveria concluir no servidor',
  )
  await page.getByText('Enviado', { exact: true }).first().waitFor({ timeout: 10000 })

  slowUpload = true
  const [cancelChooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: 'Escolher arquivos' }).click(),
  ])
  await cancelChooser.setFiles({
    name: 'cancelar.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('cancelar este envio'),
  })
  await page.getByText('cancelar.txt').first().waitFor({ timeout: 10000 })
  await page.getByRole('button', { name: 'Enviar para Meu celular' }).click()
  await page.getByRole('button', { name: 'Cancelar' }).waitFor({ timeout: 10000 })
  await page.getByRole('button', { name: 'Cancelar' }).click()
  await page.getByText('Cancelado', { exact: true }).first().waitFor({ timeout: 10000 })
  check(
    transfers.some((item) => item.file_name === 'cancelar.txt' && item.status === 'canceled'),
    'o cancelamento deveria marcar a transferência como cancelada no servidor',
  )

  await page.setViewportSize({ width: 360, height: 800 })
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.getByText('notas.md').first().waitFor({ timeout: 15000 })
  await page.getByRole('tab', { name: 'Transferir' }).click()
  await page.getByText('Recebidos', { exact: true }).waitFor({ timeout: 10000 })
  const sendHeading = await page.getByText('Enviar', { exact: true }).boundingBox()
  const inboxHeading = await page.getByText('Recebidos', { exact: true }).boundingBox()
  check(
    Boolean(sendHeading && inboxHeading && inboxHeading.y > sendHeading.y),
    'no celular, Recebidos deveria ficar abaixo de Enviar',
  )
  const hasTransferOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth + 1,
  )
  check(!hasTransferOverflow, 'a tela Transferir não deveria estourar horizontalmente em 360 px')

  await page.getByRole('tab', { name: 'Mais' }).click()
  await page.getByText('Navegação', { exact: true }).waitFor({ timeout: 10000 })
  check(
    (await page.getByRole('button', { name: 'Arquivos', exact: true }).count()) > 0 &&
      (await page.getByRole('button', { name: 'Transferir', exact: true }).count()) > 0 &&
      (await page.getByRole('button', { name: 'Lixeira', exact: true }).count()) > 0,
    'o menu mobile deveria manter Arquivos, Transferir e Lixeira',
  )
  check(
    (await page.getByRole('button', { name: 'Chat', exact: true }).count()) === 0,
    'a tela Chat deveria ter saído do menu mobile',
  )
  check(
    (await page.getByRole('button', { name: 'Comandos', exact: true }).count()) === 0,
    'a opção Comandos deveria ter saído do menu mobile',
  )
  await page.getByRole('button', { name: 'Abrir menu do usuário' }).click()
  await page.getByRole('button', { name: 'Configurações', exact: true }).waitFor({ timeout: 5000 })
  await page.getByRole('button', { name: 'Sair deste aparelho' }).waitFor({ timeout: 5000 })
  const hasMenuOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth + 1,
  )
  check(!hasMenuOverflow, 'o menu mobile não deveria estourar horizontalmente em 360 px')

  const unexpectedErrors = errors.filter((message) => !message.includes('status of 400'))
  check(
    unexpectedErrors.length === 0,
    `erros de runtime: ${unexpectedErrors.slice(0, 3).join(' | ')}`,
  )
  console.log('e2e ok')
} finally {
  await browser.close()
  server.close()
}
