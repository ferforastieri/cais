#!/usr/bin/env node
/**
 * Mede a latência de transferência no app web (build em app/dist) e simula
 * o caminho do app nativo (foreground e background).
 *
 * Uso: node scripts/transfer-latency.mjs [--out=arquivo.json]
 *
 * Medição real (Playwright contra o build web + API mockada):
 *  - "remetente-servidor": transferência criada só no servidor (outro aparelho)
 *    deve aparecer no Histórico da aba Transferir;
 *  - "recebido-web": transferência `ready` com destino à conta atual deve
 *    aparecer no Histórico do navegador sem baixar os bytes.
 *
 * Simulação determinística (semente fixa, 2000 amostras) para o app nativo em
 * primeiro plano e para a tarefa periódica de 15 min: modela os timers e as
 * chamadas observadas no código (syncInbox a cada 30 s, download integral do
 * blob no sync antigo vs. metadados no Histórico sem download automático).
 */
import { createServer } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { existsSync, writeFileSync } from 'node:fs'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'

const rootDir = fileURLToPath(new URL('../app/dist/', import.meta.url))
const args = Object.fromEntries(
  process.argv.slice(2).map((arg) => {
    const [key, ...rest] = arg.replace(/^--/, '').split('=')
    return [key, rest.join('=') || 'true']
  }),
)
const outPath = args.out || ''
const SAMPLES_SENT = Number(args.sent ?? 8)
const SAMPLES_RECEIVED = Number(args.received ?? 4)
const POLL_MS = 12_000
const RECEIVED_TIMEOUT_MS = 14_500

const now = Date.now()
const devices = [
  {
    id: 'device-web', username: 'admin', name: 'Navegador', platform: 'web',
    app_version: '1.0.7', push_enabled: false, current: true,
    created_at_ms: now - 1000, last_seen_ms: now,
  },
  {
    id: 'device-phone', username: 'maria', name: 'Meu celular', platform: 'android',
    app_version: '1.0.7', push_enabled: true, current: false,
    created_at_ms: now - 2000, last_seen_ms: now - 60_000,
  },
  {
    id: 'device-tablet', username: 'maria', name: 'Tablet', platform: 'ios',
    app_version: '1.0.7', push_enabled: false, current: false,
    created_at_ms: now - 3000, last_seen_ms: now - 120_000,
  },
]
const users = [
  { id: 1, username: 'admin', role: 'admin', created_at_ms: now - 5000, current: true, devices: [] },
  { id: 2, username: 'maria', role: 'user', created_at_ms: now - 4000, current: false, devices: [] },
]
const transfers = []
const listRequestTimes = []
let listRequests = 0
let inboxRequests = 0
let downloadRequests = 0
let downloadBytes = 0
let sentSeq = 0
let receivedSeq = 0
const mime = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css',
  '.png': 'image/png', '.ico': 'image/x-icon', '.ttf': 'font/ttf', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json',
}

function json(res, data, status = 200) {
  const body = JSON.stringify(data)
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function baseTransfer(overrides) {
  const stamp = Date.now()
  return {
    id: `tr-${stamp}-${Math.random().toString(36).slice(2, 8)}`,
    role: 'sent',
    sender_device_id: 'device-phone',
    sender_name: 'maria',
    target_device_id: 'device-web',
    target_name: 'admin',
    file_name: 'arquivo.bin',
    mime_type: 'application/octet-stream',
    size: 8 * 1024 * 1024,
    offset: 8 * 1024 * 1024,
    status: 'ready',
    created_at_ms: stamp,
    updated_at_ms: stamp,
    expires_at_ms: stamp + 72 * 3600 * 1000,
    completed_at_ms: stamp,
    received_at_ms: null,
    ...overrides,
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  const path = url.pathname
  if (path === '/health') return json(res, { status: 'ok', version: '1.0.7' })
  if (path === '/api/auth/device-login' && req.method === 'POST') {
    return json(res, {
      token: 'cais_dt_bench',
      device: devices[0],
      user: { username: 'admin', role: 'admin' },
    })
  }
  if (path === '/api/roots') return json(res, { roots: [{ name: 'dados', read_only: false }] })
  if (path === '/api/storage') {
    return json(res, {
      roots: [{
        name: 'dados', total_bytes: 2 * 1024 ** 4, free_bytes: 1024 ** 4,
        used_percent: 50, status: 'ok',
      }],
    })
  }
  if (path === '/api/update/status') {
    return json(res, {
      enabled: true, current_version: '1.0.7', last_check_ms: now, last_attempt_ms: now,
      last_apply_ms: 0, last_error_ms: 0, last_status: 'up_to_date',
      available_version: null, last_error: null,
    })
  }
  if (path === '/api/devices' && req.method === 'GET') return json(res, { devices })
  if (path === '/api/devices/me' && req.method === 'GET') return json(res, devices[0])
  if (path === '/api/share/targets' && req.method === 'GET') {
    return json(res, {
      targets: users.map((user) => ({
        id: user.id,
        username: user.username,
        current: user.id === 1,
      })),
    })
  }
  if (path === '/api/share/transfers' && req.method === 'GET') {
    listRequests += 1
    listRequestTimes.push(Date.now())
    return json(res, { transfers })
  }
  if (path === '/api/share/transfers/inbox' && req.method === 'GET') {
    inboxRequests += 1
    return json(res, { transfers: [] })
  }
  const downloadMatch = path.match(/^\/api\/share\/transfers\/([^/]+)\/download$/)
  if (downloadMatch && req.method === 'GET') {
    downloadRequests += 1
    const transfer = transfers.find((item) => item.id === downloadMatch[1])
    downloadBytes += transfer?.size ?? 0
    const size = transfer?.size ?? 0
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': size })
    return res.end(Buffer.alloc(size))
  }
  if (/^\/api\/share\/transfers\/[^/]+\/ack$/.test(path) && req.method === 'POST') {
    return json(res, { transfer: baseTransfer({}) })
  }
  // Listagens de arquivos para a barra lateral do Transferir.
  if (/^\/api\/roots\/[^/]+\/entries$/.test(path)) {
    return json(res, {
      root: 'dados', path: '', sort: 'name', order: 'asc', entries: [], next_cursor: null,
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
const base = `http://127.0.0.1:${server.address().port}`
const executablePath =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ||
  (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined)
const browser = await chromium.launch({ args: ['--no-sandbox'], executablePath })

function percentile(values, ratio) {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  return Math.round(sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1)])
}
function median(values) {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return Math.round(sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2)
}

async function makePage() {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 }, locale: 'pt-BR', serviceWorkers: 'block',
  })
  const page = await context.newPage()
  await page.goto(base, { waitUntil: 'domcontentloaded' })
  await page.getByText('Entrar no Cais').first().waitFor({ timeout: 15_000 })
  await page.getByPlaceholder('https://cais.exemplo.com').fill(base)
  await page.getByPlaceholder('admin').fill('admin')
  await page.getByPlaceholder('Sua senha do Cais').fill('senha-de-teste-1234')
  await page.getByRole('button', { name: 'Entrar no Cais' }).click()
  await page.getByTestId('home-favorites-title').waitFor({ timeout: 15_000 })
  await page.getByRole('tab', { name: 'Transferir' }).click()
  await page.getByText('Histórico', { exact: true }).waitFor({ timeout: 10_000 })
  return { context, page }
}

async function runRealScenario(kind, samples) {
  const { context, page } = await makePage()
  const latencies = []
  const timeouts = []
  const perSampleCalls = []
  for (let index = 0; index < samples; index += 1) {
    // Espera uma listagem concluir e injeta a transferência numa fase aleatória
    // do ciclo de polling de 12 s (uniforme determinística por amostra).
    const beforeRequests = listRequests
    const deadline = Date.now() + POLL_MS + 2000
    while (listRequests === beforeRequests && Date.now() < deadline) {
      await page.waitForTimeout(25)
    }
    const phase = Math.floor(((index + 0.5) / samples) * (POLL_MS - 400))
    await page.waitForTimeout(phase)
    const stamp = Date.now()
    let transfer
    let fileName
    if (kind === 'sent') {
      sentSeq += 1
      fileName = `externo-${sentSeq}.txt`
      transfer = baseTransfer({
        role: 'sent',
        id: `sent-${sentSeq}`,
        sender_device_id: 'device-web',
        sender_name: 'admin',
        target_device_id: 'device-phone',
        target_name: 'maria',
        file_name: fileName,
        size: 1024,
        offset: 1024,
      })
    } else {
      receivedSeq += 1
      fileName = `recebido-${receivedSeq}.txt`
      transfer = baseTransfer({
        role: 'received',
        id: `received-${receivedSeq}`,
        sender_device_id: 'device-phone',
        sender_name: 'maria',
        target_device_id: 'device-web',
        target_name: 'admin',
        target_user_id: 1,
        file_name: fileName,
        size: 8 * 1024 * 1024,
        offset: 8 * 1024 * 1024,
      })
    }
    const callsBefore = listRequests
    const inboxBefore = inboxRequests
    const downloadsBefore = downloadRequests
    transfers.unshift(transfer)
    let elapsed = null
    try {
      await page.getByText(fileName, { exact: false }).first().waitFor({ timeout: RECEIVED_TIMEOUT_MS })
      elapsed = Date.now() - stamp
      latencies.push(elapsed)
    } catch {
      timeouts.push(Date.now() - stamp)
    }
    perSampleCalls.push({
      list: listRequests - callsBefore,
      inbox: inboxRequests - inboxBefore,
      downloads: downloadRequests - downloadsBefore,
    })
  }
  await context.close()
  const listCalls = perSampleCalls.reduce((total, item) => total + item.list, 0)
  const inboxCalls = perSampleCalls.reduce((total, item) => total + item.inbox, 0)
  const downloads = perSampleCalls.reduce((total, item) => total + item.downloads, 0)
  return {
    kind,
    samples,
    rendered: latencies.length,
    timeouts: timeouts.length,
    median_ms: median(latencies),
    p95_ms: percentile(latencies, 0.95),
    max_ms: latencies.length ? Math.max(...latencies) : null,
    calls_per_sample: {
      list_transfers: Math.round((listCalls / samples) * 100) / 100,
      inbox: Math.round((inboxCalls / samples) * 100) / 100,
      download: Math.round((downloads / samples) * 100) / 100,
    },
    bytes_downloaded_per_sample: Math.round((downloadBytes / samples) * 100) / 100,
  }
}

function seeded(seed) {
  let state = seed >>> 0
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 2 ** 32
  }
}

function simulateNative() {
  const random = seeded(20261230)
  const samples = 2000
  const size = 8 * 1024 * 1024
  const throughput = 2 * 1024 * 1024 // 2 MiB/s simulados
  const downloadMs = Math.ceil((size / throughput) * 1000) + 300 // + chamadas
  const listLatency = 120
  const oldPeriod = 30_000
  const newPeriod = POLL_MS
  const old = []
  const next = []
  let oldBytes = 0
  for (let index = 0; index < samples; index += 1) {
    const phaseOld = random() * oldPeriod
    old.push(Math.round(phaseOld + listLatency + downloadMs))
    oldBytes += size
    const phaseNew = random() * newPeriod
    // Metadados exibidos pela listagem do Histórico já existente (12 s),
    // sem download automático do blob.
    next.push(Math.round(phaseNew + listLatency))
  }
  const backgroundWindowMs = 60 * 60 * 1000
  const backgroundPeriodMs = 15 * 60 * 1000
  const backgroundActivations = backgroundWindowMs / backgroundPeriodMs
  return {
    note: 'simulação determinística (semente 20261230); timers do código, rede e throughput hipotéticos',
    samples,
    file_size_bytes: size,
    foreground: {
      baseline: {
        median_ms: median(old),
        p95_ms: percentile(old, 0.95),
        calls_per_transfer: 3,
        bytes_per_transfer: size,
      },
      after_expected: {
        median_ms: median(next),
        p95_ms: percentile(next, 0.95),
        calls_per_transfer: 1,
        bytes_per_transfer: 0,
      },
    },
    background_1h: {
      activations: backgroundActivations,
      baseline_downloads: 1,
      baseline_bytes: size,
      after_expected_downloads: 0,
      after_expected_bytes: 0,
    },
  }
}

try {
  const real = {
    sent: await runRealScenario('sent', SAMPLES_SENT),
    received_web: await runRealScenario('received', SAMPLES_RECEIVED),
  }
  const result = {
    measured_at: new Date().toISOString(),
    web: real,
    native_simulation: simulateNative(),
    counters: { listRequests, inboxRequests, downloadRequests, downloadBytes },
  }
  const text = JSON.stringify(result, null, 2)
  if (outPath) writeFileSync(outPath, `${text}\n`)
  console.log(text)
} finally {
  await browser.close()
  server.close()
}
