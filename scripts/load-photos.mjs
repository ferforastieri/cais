// Linux. Use somente material sintético. Ex.: node scripts/load-photos.mjs arquivo.jpg
import {createHash} from 'node:crypto'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
const ROOT = resolve(import.meta.dirname, '..')
const WORK = mkdtempSync(join(tmpdir(), 'cais-photo-'))
const PORT = Number(process.env.LOAD_PORT ?? 18983)
const BASE = 'http://127.0.0.1:' + PORT
const BIN = process.env.CAIS_BIN ?? join(ROOT, 'target/debug/cais')
const ADMIN = { username: 'admin', password: 'synthetic-cais-8829' }
const folder = join(WORK, 'hd')
const configPath = join(WORK, 'cais.toml')
// Servidor descartável de metadados. O teste nunca consulta o Immich real.
const remote = process.env.LOAD_IMMICH === '1'
let totalFiles = 0
const mock = createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json')
  if (req.url === '/api/users/me') return res.end(JSON.stringify({ id: 'owner' }))
  if (req.url === '/api/albums')
    return res.end(
      JSON.stringify([
        { id: 'a', ownerId: 'owner', albumName: 'Acervo', albumThumbnailAssetId: '0' },
      ]),
    )
  if (req.url !== '/api/search/metadata') return res.writeHead(404).end()
  let body = ''
  for await (const chunk of req) body += chunk
  const { page, size } = JSON.parse(body)
  const items = []
  for (let i = (page - 1) * size; i < Math.min(page * size, totalFiles); i++) {
    const name =
      i === totalFiles - 1 && process.argv[3]
        ? 'large.jpg'
        : i + (process.argv[2] ? '.jpg' : '.png')
    items.push({
      id: String(i),
      ownerId: 'owner',
      visibility: 'timeline',
      isArchived: false,
      isOffline: false,
      isTrashed: false,
      originalPath: '/hd/' + name,
      originalFileName: name,
      exifInfo: { city: 'Santos', description: 'Teste de importação' },
    })
  }
  res.end(
    JSON.stringify({
      assets: { items, nextPage: page * size < totalFiles ? String(page + 1) : null },
    }),
  )
})
if (remote) await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve))
mkdirSync(folder)
mkdirSync(join(WORK,"backup"))
writeFileSync(
  configPath,
  `bind = "127.0.0.1:${PORT}"
data_dir = "${WORK}/db"
allow_insecure_cookies = true
cookie_secure = "never"
log_level="warn"
[[photo_sources]]
name="Destino"
owner=1
path="${WORK}/backup"
backup=true
[[photo_sources]]
name="HD"
owner=1
path="${folder}"
${
  remote
    ? `[photo_sources.immich]
origin="http://127.0.0.1:${mock.address().port}"
prefix="/hd"
user="owner"`
    : ''
}
`,
)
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

async function measured(action) {
  let peak = rssMiB()
  const timer = setInterval(() => {
    peak = Math.max(peak, rssMiB())
  }, 10)
  const start = performance.now()
  try {
    await action()
  } finally {
    clearInterval(timer)
  }
  return { ms: Math.round(performance.now() - start), peakMiB: Math.max(peak, rssMiB()) }
}
async function json(path) {
  const res = await api(path)
  if (!res.ok) throw Error(path + ' ' + res.status)
  return res.json()
}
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

  const image = readFileSync(process.argv[2] ?? join(ROOT, 'app/dist/icons/icon-192.png'))
  const large = process.argv[3] && readFileSync(process.argv[3])
  let count = 0
  for (const total of [128, 1024, 4096]) {
    for (; count < total; count++)
      writeFileSync(join(folder, count + '.' + (process.argv[2] ? 'jpg' : 'png')), image)
    if (large) writeFileSync(join(folder, 'large.jpg'), large)
    totalFiles = count + Number(Boolean(large))
    const idle = rssMiB()
    let status
    const scan = await measured(async () => {
      const started = await api('/api/photos/scan', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'HD', key: remote ? 'synthetic' : undefined }),
      })
      if (!started.ok) throw Error('scan ' + started.status + ' ' + (await started.text()))
      do {
        await pause(15)
        status = (await json('/api/photos/sources')).job
      } while (['indexando', 'sincronizando'].includes(status.phase))
      if (
        status.phase !== 'concluído' ||
        status.errors ||
        (remote && status.matched !== totalFiles)
      )
        throw Error(JSON.stringify(status))
    })
    const pages = [],
      thumbs = []
    let cursor = ''
    const browse = await measured(async () => {
      for (let i = 0; i < 60; i++) {
        const t = performance.now()
        const rows = await json('/api/photos' + cursor)
        pages.push(performance.now() - t)
        const last = rows.at(-1)
        cursor =
          rows.length === 100
            ? '?taken=' + encodeURIComponent(last.taken) + '&after=' + last.id
            : ''
        if (i < 24) {
          const start = performance.now()
          const res = await api('/api/photos/' + rows[i % rows.length].id + '/thumbnail')
          if (!res.ok) throw Error('thumbnail ' + res.status)
          await res.arrayBuffer()
          thumbs.push(performance.now() - start)
        }
      }
    })
    await pause(1000)
    console.log(
      JSON.stringify({
        total,
        bytes: image.length,
        large: large?.length,
        baselineRss,
        idle,
        scan,
        status,
        browse,
        p95PageMs: percentile(pages, 0.95),
        p95ThumbMs: percentile(thumbs, 0.95),
        after: rssMiB(),
      }),
    )
  }
  const block=Buffer.alloc(1024*1024)
  readFileSync(join(ROOT,'scripts/fixtures/video.webm')).copy(block)
  const hash=createHash('sha256')
  for(let n=0;n<64;n++)hash.update(block)
  const digest=hash.digest('hex')
  const size=64*block.length
  let transferred=0
  async function upload(offset,body){
    const result=await api('/api/photos/backup?owner=1&ext=webm&digest='+digest+'&size='+size+'&offset='+offset,{method:'POST',body})
    if(!result.ok)throw Error('backup '+result.status)
    transferred+=body?.length??0
    return result.json()
  }
  const idle=rssMiB()
  const backup=await measured(async()=>{
    let cursor=await upload(0)
    for(let n=0;n<4;n++)cursor=await upload(cursor.offset,block)
    cursor=await upload(0)
    if(cursor.offset!==4*block.length)throw Error('offset inválido')
    while(!cursor.saved)cursor=await upload(cursor.offset,block)
    if(!(await upload(0)).saved||transferred!==size)throw Error('deduplicação')
  })
  console.log(JSON.stringify({idle,backup,transferred,repeatBytes:transferred-size,after:rssMiB()}))
} catch (e) {
  console.error(serverLog.slice(-800))
  throw e
} finally {
  if (remote) mock.close()
  server.kill('SIGTERM')
  await pause(500)
  rmSync(WORK, { recursive: true, force: true })
}
