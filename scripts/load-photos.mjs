// Linux. Use somente material sintético. Ex.: node scripts/load-photos.mjs arquivo.jpg
import {createHash} from 'node:crypto'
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
const base = join(WORK, 'hd')
const folder = join(base, '1', 'originais')
const configPath = join(WORK, 'cais.toml')
mkdirSync(base)
writeFileSync(
  configPath,
  `bind = "127.0.0.1:${PORT}"
data_dir = "${WORK}/db"
allow_insecure_cookies = true
cookie_secure = "never"
log_level="info"
log_format="json"
photo_root="${base}"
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
  for(let i=0;;i++){
    try { mkdirSync(folder);break } catch(e){ if(i>150||e.code!=='ENOENT') throw e }
    await pause(100)
  }
  for (const total of [4096,4096,4097]) {
    const startLog=serverLog.length
    const countLarge=count>0
    const expected=total-count+Number(Boolean(large)&&!countLarge)
    if(count===total)writeFileSync(join(folder,'evento.txt'),'stable')
    for (; count < total; count++)
      writeFileSync(join(folder, count + '.' + (process.argv[2] ? 'jpg' : 'png')), image)
    if (large && !countLarge) writeFileSync(join(folder, 'large.jpg'), large)
    const totalFiles = count + Number(Boolean(large))
    const idle = rssMiB()
    let status
    const scan = await measured(async () => {
      for(let attempt=0;attempt<600;attempt++){
        await pause(100)
        for(const line of serverLog.slice(startLog).split('\n')){
          if(!line.includes('catálogo privado') || !line.endsWith('}'))continue
          const fields=JSON.parse(line)
          if(fields.processed===totalFiles && !fields.errors){status=fields;return}
        }
      }
      throw Error('indexação automática ausente')
    })
    if(status.updated!==expected)throw Error('alterações inesperadas: '+JSON.stringify(status))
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
  server.kill('SIGTERM')
  await pause(500)
  rmSync(WORK, { recursive: true, force: true })
}
