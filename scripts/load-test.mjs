#!/usr/bin/env node
/**
 * Teste de carga do Cais contra o binário real.
 *
 * Cria uma pasta com 100 mil arquivos, mede listagem e busca, exercita o
 * endpoint MCP com um token de leitura e envia um arquivo de 2 GiB em blocos
 * de 4 MiB. Mede latência, throughput e RSS do processo do servidor.
 *
 * Uso:
 *   npm run build && cargo build -p cais-api
 *   node scripts/load-test.mjs
 *
 * Variáveis: LOAD_FILES, LOAD_UPLOAD_MIB, LOAD_PORT, CAIS_BIN, LOAD_DIR,
 * LOAD_REPORT. O diretório temporário é removido no fim.
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const FILES = Number(process.env.LOAD_FILES ?? 100_000)
const UPLOAD_MIB = Number(process.env.LOAD_UPLOAD_MIB ?? 2_048)
const PORT = Number(process.env.LOAD_PORT ?? 18888)
const BASE = `http://127.0.0.1:${PORT}`
const WORK = process.env.LOAD_DIR ?? join(tmpdir(), 'cais-load')
const REPORT = process.env.LOAD_REPORT ?? join(WORK, 'load-report.json')
const BIN = process.env.CAIS_BIN ?? join(ROOT, 'target/debug/cais')
const CHUNK = 4 * 1024 * 1024
const ADMIN = { username: 'admin', password: 'senha-load-123456' }

if (!existsSync(BIN)) {
  console.error(`binário ausente em ${BIN}; rode cargo build -p cais-api`)
  process.exit(1)
}
if (!existsSync(join(ROOT, 'web/dist/index.html'))) {
  console.error('web/dist ausente; rode npm run build')
  process.exit(1)
}

rmSync(WORK, { recursive: true, force: true })
const dataDir = join(WORK, 'data')
const rootsDir = join(WORK, 'roots')
const bigDir = join(rootsDir, 'dados', 'big')
const smallDir = join(rootsDir, 'dados', 'small')
mkdirSync(bigDir, { recursive: true })
mkdirSync(smallDir, { recursive: true })
for (let index = 0; index < 100; index += 1) {
  writeFileSync(join(smallDir, `small-${String(index).padStart(3, '0')}.txt`), 'x')
}

const configPath = join(WORK, 'cais.toml')
writeFileSync(
  configPath,
  `bind = "127.0.0.1:${PORT}"
data_dir = "${dataDir}"
cookie_secure = "never"
allow_insecure_cookies = true
log_level = "warn"
log_format = "json"
max_upload_bytes = ${Math.max(10 * 1024 * 1024 * 1024, UPLOAD_MIB * 1024 * 1024 + 1024)}
search_timeout_ms = 30000
search_max_dir_entries = 200000
search_max_results = 1000
search_max_concurrent = 4
search_max_concurrent_per_session = 4

[[roots]]
name = "dados"
path = "${join(rootsDir, 'dados')}"
read_only = false
`,
)

const logPath = join(WORK, 'server.log')
const server = spawn(BIN, ['serve'], {
  cwd: ROOT,
  env: { ...process.env, CAIS_CONFIG: configPath },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let serverLog = ''
server.stdout.on('data', (chunk) => (serverLog += chunk))
server.stderr.on('data', (chunk) => (serverLog += chunk))

let cookies = new Map()
function cookieHeader() {
  return [...cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ')
}
function absorbCookies(response) {
  for (const raw of response.headers.getSetCookie()) {
    const [pair] = raw.split(';')
    const [name, value] = pair.split('=')
    if (name && value) {
      cookies.set(name.trim(), value.trim())
    }
  }
}
function csrf() {
  return cookies.get('cais_csrf') ?? ''
}

async function api(path, options = {}) {
  const method = options.method ?? 'GET'
  const headers = { ...(options.headers ?? {}) }
  if (cookies.size > 0) {
    headers.cookie = cookieHeader()
  }
  if (!['GET', 'HEAD'].includes(method)) {
    headers['x-csrf-token'] = csrf()
  }
  const response = await fetch(`${BASE}${path}`, { ...options, method, headers })
  absorbCookies(response)
  return response
}

async function waitForHealth(timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${BASE}/health`)
      if (response.ok) {
        return
      }
    } catch {
      // ainda subindo
    }
    await new Promise((done) => setTimeout(done, 150))
  }
  throw new Error('a API não respondeu em /health')
}

function rssMiB() {
  try {
    const status = readFileSync(`/proc/${server.pid}/status`, 'utf8')
    const match = status.match(/^VmRSS:\s+(\d+)\s+kB$/m)
    return match ? Number(match[1]) / 1024 : null
  } catch {
    return null
  }
}

function percentile(values, ratio) {
  if (values.length === 0) {
    return 0
  }
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1)]
}

async function timed(label, fn) {
  const start = performance.now()
  const value = await fn()
  return { label, ms: Math.round((performance.now() - start) * 10) / 10, value }
}

function mib(bytes) {
  return Math.round((bytes / 1024 / 1024) * 10) / 10
}

async function shutdown(code) {
  server.kill('SIGTERM')
  await new Promise((done) => setTimeout(done, 500))
  server.kill('SIGKILL')
  process.exit(code)
}

process.on('SIGINT', () => void shutdown(130))

try {
  await waitForHealth()
  const baselineRss = rssMiB()

  const csrfResponse = await fetch(`${BASE}/api/auth/csrf`)
  absorbCookies(csrfResponse)
  const setup = await api('/api/setup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(ADMIN),
  })
  if (!setup.ok) {
    throw new Error(`setup falhou: HTTP ${setup.status} ${await setup.text()}`)
  }

  const createStart = performance.now()
  for (let index = 0; index < FILES; index += 1) {
    writeFileSync(join(bigDir, `file-${String(index).padStart(6, '0')}.txt`), 'x')
  }
  const createMs = Math.round(performance.now() - createStart)

  const listTimes = []
  let listEntries = 0
  let listHasMore = false
  for (let run = 0; run < 3; run += 1) {
    const result = await timed('list', async () => {
      const response = await api('/api/roots/dados/entries?path=big&limit=500')
      if (!response.ok) {
        throw new Error(`listagem falhou: HTTP ${response.status} ${await response.text()}`)
      }
      return response.json()
    })
    listTimes.push(result.ms)
    listEntries = result.value.entries?.length ?? 0
    listHasMore = Boolean(result.value.next_cursor)
  }

  const search = await timed('search', async () => {
    const response = await api(
      `/api/roots/dados/search?q=file-${String(FILES - 1).padStart(6, '0')}&mode=name&path=big&search_id=load-test-1&generation=1&limit=100`,
    )
    return { status: response.status, body: await response.json() }
  })
  const searchItems = search.value.body.items?.length ?? 0

  const tokenResponse = await api('/api/mcp/tokens', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: 'load-test',
      roots: ['dados'],
      operations: ['read'],
      denied_globs: [],
      expires_hours: 1,
      max_bytes: 1024 * 1024,
      rate_per_minute: 600,
    }),
  })
  if (!tokenResponse.ok) {
    throw new Error(`token MCP falhou: HTTP ${tokenResponse.status} ${await tokenResponse.text()}`)
  }
  const token = (await tokenResponse.json()).token

  const mcpTimes = []
  let mcpErrors = 0
  const mcpCalls = 200
  const mcpConcurrency = 2
  const mcpStart = performance.now()
  await Promise.all(
    Array.from({ length: mcpConcurrency }, async (_, worker) => {
      for (let index = worker; index < mcpCalls; index += mcpConcurrency) {
        const start = performance.now()
        const response = await fetch(`${BASE}/mcp`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: index,
            method: 'tools/call',
            params: { name: 'fs_list', arguments: { root: 'dados', path: 'small', limit: 100 } },
          }),
        })
        mcpTimes.push(performance.now() - start)
        const body = await response.json().catch(() => ({}))
        if (!response.ok || body?.result?.isError) {
          mcpErrors += 1
        }
      }
    }),
  )
  const mcpSeconds = (performance.now() - mcpStart) / 1000
  const peakDuringMcp = rssMiB()

  // Rajada acima do teto por token: as recusas esperadas viram número, não
  // falha do teste.
  const burst = await Promise.all(
    Array.from({ length: 16 }, () =>
      fetch(`${BASE}/mcp`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'fs_list', arguments: { root: 'dados', path: 'small', limit: 10 } },
        }),
      }),
    ),
  )
  const burstLimited = burst.filter((response) => response.status === 429).length
  await Promise.all(burst.map((response) => response.arrayBuffer()))

  const uploadBytes = UPLOAD_MIB * 1024 * 1024
  const uploadResponse = await api('/api/roots/dados/uploads', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      path: 'load-2gb.bin',
      size: uploadBytes,
      on_conflict: 'refuse',
    }),
  })
  if (!uploadResponse.ok) {
    throw new Error(`criação do upload falhou: HTTP ${uploadResponse.status}`)
  }
  const upload = await uploadResponse.json()

  const healthTimes = []
  let healthTimer = null
  let maxRss = rssMiB() ?? 0
  const rssTimer = setInterval(() => {
    maxRss = Math.max(maxRss, rssMiB() ?? 0)
  }, 500)
  healthTimer = setInterval(async () => {
    const start = performance.now()
    try {
      const response = await fetch(`${BASE}/health`)
      await response.arrayBuffer()
      healthTimes.push(performance.now() - start)
    } catch {
      healthTimes.push(performance.now() - start)
    }
  }, 1_000)

  const chunk = Buffer.alloc(CHUNK, 0x61)
  const uploadStart = performance.now()
  let offset = upload.offset ?? 0
  while (offset < uploadBytes) {
    const length = Math.min(CHUNK, uploadBytes - offset)
    const response = await api(`/api/uploads/${upload.upload_id}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/octet-stream',
        'upload-offset': String(offset),
      },
      body: chunk.subarray(0, length),
    })
    if (!response.ok) {
      throw new Error(`chunk em ${offset} falhou: HTTP ${response.status} ${await response.text()}`)
    }
    const status = await response.json()
    offset = status.offset
  }
  const complete = await api(`/api/uploads/${upload.upload_id}/complete`, { method: 'POST' })
  if (!complete.ok) {
    throw new Error(`complete falhou: HTTP ${complete.status} ${await complete.text()}`)
  }
  const uploadSeconds = (performance.now() - uploadStart) / 1000
  clearInterval(rssTimer)
  clearInterval(healthTimer)

  const metricsResponse = await api('/api/metrics')
  const metrics = await metricsResponse.json()

  const report = {
    generated_at: new Date().toISOString(),
    binary: BIN,
    files: FILES,
    create_files_ms: createMs,
    listing: {
      runs_ms: listTimes,
      entries_first_page: listEntries,
      has_more: listHasMore,
      p95_ms: percentile(listTimes, 0.95),
    },
    search: {
      status: search.value.status,
      ms: search.ms,
      items: searchItems,
    },
    mcp: {
      calls: mcpCalls,
      concurrency: mcpConcurrency,
      errors: mcpErrors,
      burst_16_limited_429: burstLimited,
      seconds: Math.round(mcpSeconds * 100) / 100,
      calls_per_second: Math.round((mcpCalls / mcpSeconds) * 10) / 10,
      p50_ms: Math.round(percentile(mcpTimes, 0.5) * 10) / 10,
      p95_ms: Math.round(percentile(mcpTimes, 0.95) * 10) / 10,
    },
    upload: {
      bytes: uploadBytes,
      seconds: Math.round(uploadSeconds * 100) / 100,
      throughput_mib_s: Math.round((UPLOAD_MIB / uploadSeconds) * 10) / 10,
      health_p50_ms:
        Math.round(percentile(healthTimes, 0.5) * 10) / 10,
      health_p95_ms:
        Math.round(percentile(healthTimes, 0.95) * 10) / 10,
    },
    rss_mib: {
      baseline: baselineRss,
      after_files: peakDuringMcp,
      peak: Math.round(maxRss * 10) / 10,
      after_upload: rssMiB(),
    },
    metrics_after: {
      requests_total: metrics.requests?.total,
      errors_5xx: metrics.requests?.status_5xx,
      p95_ms: metrics.latency_ms?.p95,
      routes: metrics.routes?.length,
    },
    disk: {
      data_dir_free_gib: metrics.disk?.data_dir
        ? Math.round((metrics.disk.data_dir.free_bytes / 1024 / 1024 / 1024) * 10) / 10
        : null,
    },
    server_log_tail: serverLog.split('\n').slice(-5).join('\n'),
  }

  writeFileSync(REPORT, `${JSON.stringify(report, null, 2)}\n`)
  console.log(JSON.stringify(report, null, 2))
  console.log(`relatório: ${REPORT}`)
  await shutdown(0)
} catch (error) {
  console.error(`falha no teste de carga: ${error.message}`)
  console.error(serverLog.split('\n').slice(-20).join('\n'))
  await shutdown(1)
}
