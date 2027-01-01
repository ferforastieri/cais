#!/usr/bin/env node
/**
 * Smoke e2e do app universal servido como build estático da Expo.
 * Sobe um servidor local com a API mockada, autentica com device-login e
 * exercita login, árvore, arquivos, tema, busca, lixeira, configurações, envio e recebidos.
 */
import { createServer } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { existsSync, mkdirSync } from 'node:fs'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'

const rootDir = fileURLToPath(new URL('../app/dist/', import.meta.url))
const now = Date.now()
const devices = [
  { id: 'device-web', username: 'admin', name: 'Navegador', platform: 'web', app_version: '0.1.6', push_enabled: false, current: true, created_at_ms: now - 1000, last_seen_ms: now },
  { id: 'device-phone', username: 'maria', name: 'Meu celular', platform: 'android', app_version: '0.1.6', push_enabled: true, current: false, created_at_ms: now - 2000, last_seen_ms: now - 60000 },
  { id: 'device-tablet', username: 'maria', name: 'Tablet', platform: 'ios', app_version: '0.1.6', push_enabled: false, current: false, created_at_ms: now - 3000, last_seen_ms: now - 120000 },
]
const users = [
  { id: 1, username: 'admin', role: 'admin', created_at_ms: now - 5000, current: true, devices: [{ id: 'device-web', name: 'Navegador', platform: 'web', last_seen_ms: now }] },
  { id: 2, username: 'maria', role: 'user', created_at_ms: now - 4000, current: false, devices: [{ id: 'device-phone', name: 'Meu celular', platform: 'android', last_seen_ms: now - 60000 }, { id: 'device-tablet', name: 'Tablet', platform: 'ios', last_seen_ms: now - 120000 }] },
]
let userSeq = 3
const userPasswords = { admin: 'senha-de-teste-1234', maria: 'senha-de-teste-1234' }
const roots = [{ name: 'dados', read_only: false }]
const defaultVideo = fileURLToPath(new URL('./fixtures/video.webm', import.meta.url))
const video = await readFile(process.env.CAIS_TEST_WEBM || defaultVideo)
const defaultDocx = fileURLToPath(new URL('./fixtures/documento.docx', import.meta.url))
const docx = await readFile(defaultDocx)
const pdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n')
const largeEntrySize = 70 * 1024 * 1024
let videoDelayMs = 25
let videoFault = null
let sent = 0
let ranges = 0
let videoRequests = 0
let videoCookie = ''
let activeVideoStreams = 0
const photoEntry = { name: 'foto.png', kind: 'file', size: 68, modified_ms: now - 2500, hidden: false }
const entries = [
  { name: 'Filme.webm', kind: 'file', size: video.length, modified_ms: now, hidden: false },
  { name: 'Grande.webm', kind: 'file', size: largeEntrySize, modified_ms: now - 500, hidden: false },
  { name: 'notas.md', kind: 'file', size: 128, modified_ms: now - 1000, hidden: false },
  { name: 'Projetos', kind: 'directory', size: 0, modified_ms: now - 2000, hidden: false },
  photoEntry,
  { name: 'Roteiro.pdf', kind: 'file', size: pdfBytes.length, modified_ms: now - 3500, hidden: false },
  { name: 'documento.docx', kind: 'file', size: docx.length, modified_ms: now - 3800, hidden: false },
  { name: 'arquivo.zip', kind: 'file', size: 256, modified_ms: now - 4000, hidden: false },
]
const projectEntries = Array.from({ length: 105 }, (_, index) => ({
  name: `projeto-${String(index).padStart(3, '0')}.txt`,
  kind: 'file',
  size: index + 1,
  modified_ms: now - 3000 - index * 1000,
  hidden: false,
}))
const entriesRequests = []
const recentRequests = []
const thumbnailRequests = []
const copyActions = []
const moveActions = []
const extractActions = []
const deleteActions = []
const restoreRequests = []
const emptyTrashRequests = []
let storageRequests = 0
const tinyImage = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)
const textFile = {
  path: 'notas.md', size: 22, hash: 'sha256:demo', encoding: 'utf8', binary: false,
  editable: true, read_only: false, mime: 'text/markdown', content: '# Notas\n\nOlá Cais\n',
  start_line: 1, end_line: 4, total_lines: 4, truncated: false, warnings: [],
}
const trash = [
  { id: 'trash-1', root: 'dados', path: 'old/arquivo.txt', kind: 'file', size: 2048, mode: 420, deleted_at_ms: now - 3600000, expires_at_ms: now + 86400000, deleted_by: 'admin' },
  { id: 'trash-home', root: 'dados', path: 'restaurado.txt', kind: 'file', size: 1024, mode: 420, deleted_at_ms: now - 1800000, expires_at_ms: now + 86400000, deleted_by: 'admin' },
]
const updateStatus = {
  enabled: true, current_version: '0.1.6', last_check_ms: now, last_attempt_ms: now,
  last_apply_ms: 0, last_error_ms: 0, last_status: 'up_to_date', available_version: null, last_error: null,
}
let swTestSuffix = ''
const transfers = []
let paginateTransferHistory = false
let historyTailDelay = 0
let historyTailRequests = 0
const transferContents = new Map()
const transferDownloadHits = []
const fileDownloadHits = []
const transferAckHits = []
let transferSeq = 0
const uploadChunks = []
const evidenceDir = process.env.CAIS_EVIDENCE_DIR || ''
async function snap(page, name) {
  if (!evidenceDir) return
  mkdirSync(evidenceDir, { recursive: true })
  await page.screenshot({ path: join(evidenceDir, name) })
}
let failNextUpload = false
let parallelUploads = 0
let peakParallelUploads = 0
let releaseParallelUploads
let slowDownload = false
let failDownloadAck = false
const downloadPlans = new Map()
const fileUploads = new Map()
const fileUploadStarts = []
const fileUploadCompletions = []
const fileUploadReleases = new Map()
let fileUploadSeq = 0
let releaseTransferSession
let oldTransferCompletionToken
const revokedTokens = new Set()

function handlePlannedDownload(key, res, content, contentType) {
  const plan = downloadPlans.get(key)
  if (!plan) return false
  downloadPlans.delete(key)
  setTimeout(() => {
    if (plan.error) {
      json(res, { error: 'falha simulada no download' }, 400)
      return
    }
    res.writeHead(200, {
      'content-type': contentType,
      ...(plan.unknown ? { 'content-encoding': 'identity' } : { 'content-length': content.length }),
    })
    const midpoint = Math.floor(content.length / 2)
    res.write(content.subarray(0, midpoint))
    setTimeout(() => res.end(content.subarray(midpoint)), plan.bodyDelay || 0)
  }, plan.headersDelay || 0)
  return true
}

let slowUpload = false
let expectCancelConflict = false
let failTransfersList = false
let failDeletePath = null
let simulatedDeleteFailure = false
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

let backupFault=true
let pendingDigest
let earlyReceipt=false
let olderPage=false
let timelineRequests=0
let releaseBackup
const backupDelay=new Promise(resolve=>{releaseBackup=resolve})
const backed=new Set()
let archived=false
let archiveWrites=0
const server = createServer(async (req, res) => {
  if (req.headers.origin === 'http://tauri.localhost') {
    res.setHeader('access-control-allow-origin', req.headers.origin)
    if (req.method === 'OPTIONS') {
      res.setHeader('access-control-allow-methods', 'GET, HEAD, POST, PATCH, DELETE')
      res.setHeader('access-control-allow-headers', req.headers['access-control-request-headers'] || 'authorization')
      res.writeHead(204)
      return res.end()
    }
  }
  const url = new URL(req.url, 'http://127.0.0.1')
  const path = url.pathname

  if (path === '/health') return json(res, { status: 'ok', version: '0.1.6' })
  if (path === '/api/auth/device-login' && req.method === 'POST') {
    const body = await readJsonBody(req)
    if (body.username === 'maria') {
      return json(res, {
        token: 'cais_dt_teste_maria', device: devices[1], user: { username: 'maria', role: 'user' },
      })
    }
    return json(res, { token: 'cais_dt_teste', device: devices[0], user: { username: 'admin', role: 'admin' } })
  }
  if (path === '/api/roots') return json(res, { roots })
  if (path === '/api/photos/1/archive' && req.method==='PUT') {
    const change=await readJsonBody(req)
    check(typeof change.archived==='boolean','estado explícito')
    archiveWrites++
    archived=change.archived
    res.writeHead(204)
    return res.end()
  }
  const photos = [{id:1,taken:'2026-12-31T22:10:00',video:false,archived}]
  if (path === '/api/photos' && archived && url.searchParams.get('include_archived')!=='true') photos.length=0
  if (path === '/api/photos' && archived && url.searchParams.get('include_archived')==='true')
    photos.push({id:101,taken:'2026-12-30T14:30:00',video:true,archived:false})
  if (path === '/api/photos' && backed.size) {
    timelineRequests++
    const hashes = [...backed]
    if (earlyReceipt && pendingDigest && !backed.has(pendingDigest)) hashes.push(pendingDigest)
    const items = hashes.map((digest,i) => ({digest,id:i+2,taken:'2027-01-01T10:00:00',video:false})).reverse()
    items.push(...photos)
    if (olderPage) {
      for (let id=103; id>=84; id--) items.push({id,taken:'2025-01-01T00:00:00',video:false})
    }
    const after = Number(url.searchParams.get('after'))
    const taken = url.searchParams.get('taken')
    return json(res, items.filter(p => !taken || p.taken < taken || (p.taken === taken && p.id < after)).slice(0,100))
  }
  if (path === '/api/photos' || path === '/api/albums/1/photos') return json(res,photos)
  if (path === '/api/photos/1/details') return json(res,{originalFileName:'praia.png',timeZone:'-03:00',city:'Santos'})
  if (/^\/api\/photos\/\d+\/thumbnail$/.test(path) || path === '/api/photos/1/original') {
    res.writeHead(200,{'content-type':'image/png'})
    return res.end(await readFile(join(rootDir,'icons/icon-192.png')))
  }
  if (path === '/api/albums') return json(res,[{id:1,title:'Viagens',owner:'admin',mine:true,cover:1,count:1,readers:[]}])
  if (path === '/api/albums/1/days' && req.method==='PUT') {
    const selection=await readJsonBody(req)
    check(!selection.include_archived && selection.days[0]==='2026-12-31','a seleção envia o dia completo')
    res.writeHead(204)
    return res.end()
  }
  if(path==='/api/photos/backup/check')return json(res,(await readJsonBody(req)).digests.filter(d=>backed.has(d)))
  if (path === '/api/photos/backup') {
    if(req.method==='GET')return json(res,{owner:1,enabled:true})
    let size=0
    for await(const part of req)size+=part.length
    const digest=url.searchParams.get('digest')
    if(size){
      if(backupFault && size<10){res.writeHead(409);return res.end()}
      if(!backupFault){pendingDigest=digest;await backupDelay}
      backed.add(digest)
    }
    return json(res,{saved:backed.has(digest),offset:backed.has(digest)?Number(url.searchParams.get('size')):0})
  }
  if (path === '/api/storage' && req.method === 'GET') {
    storageRequests += 1
    return json(res, {
      roots: [
        {
          name: 'dados',
          total_bytes: 2 * 1024 ** 4,
          free_bytes: 1024 ** 4,
          used_percent: 50,
          status: 'ok',
        },
      ],
    })
  }
  if (path === '/api/devices' && req.method === 'GET') return json(res, { devices })
  if (path === '/api/devices/me' && req.method === 'DELETE') {
    revokedTokens.add(req.headers.authorization)
    return res.writeHead(204).end()
  }
  if (path === '/api/devices/me' && req.method === 'PATCH') {
    const body = await readJsonBody(req)
    if (typeof body.name === 'string' && body.name.trim()) {
      devices[0].name = body.name.trim()
      const ownDevice = users[0].devices.find((device) => device.id === devices[0].id)
      if (ownDevice) ownDevice.name = devices[0].name
    }
    return json(res, devices[0])
  }
  if (path === '/api/users' && req.method === 'GET') return json(res, { users })
  if (path === '/api/users' && req.method === 'POST') {
    const body = await readJsonBody(req)
    const username = String(body.username || '').trim()
    if (users.some((user) => user.username.toLowerCase() === username.toLowerCase())) {
      return json(res, { error: 'já existe um usuário com esse nome', code: 'conflito' }, 409)
    }
    const created = {
      id: userSeq++,
      username,
      role: 'user',
      created_at_ms: Date.now(),
      current: false,
      devices: [],
    }
    users.push(created)
    userPasswords[username] = body.password
    return json(res, created, 201)
  }
  const userPasswordMatch = path.match(/^\/api\/users\/(\d+)\/password$/)
  if (userPasswordMatch && req.method === 'PUT') {
    const body = await readJsonBody(req)
    const target = users.find((user) => user.id === Number(userPasswordMatch[1]))
    if (!target) return json(res, { error: 'usuário não encontrado', code: 'usuario_nao_encontrado' }, 404)
    userPasswords[target.username] = body.password
    res.writeHead(204)
    return res.end()
  }
  const userMatch = path.match(/^\/api\/users\/(\d+)$/)
  if (userMatch && req.method === 'DELETE') {
    const index = users.findIndex((user) => user.id === Number(userMatch[1]))
    if (index < 0) return json(res, { error: 'usuário não encontrado', code: 'usuario_nao_encontrado' }, 404)
    if (users[index].current) return json(res, { error: 'você não pode excluir o próprio usuário', code: 'requisicao_invalida' }, 400)
    const removed = users.splice(index, 1)[0]
    for (const owned of removed.devices || []) {
      const deviceIndex = devices.findIndex((device) => device.id === owned.id)
      if (deviceIndex >= 0) devices.splice(deviceIndex, 1)
    }
    delete userPasswords[removed.username]
    res.writeHead(204)
    return res.end()
  }
  if (path === '/api/share/targets' && req.method === 'GET') {
    return json(res, {
      targets: [...users]
        .sort((left, right) => left.username.localeCompare(right.username))
        .map((user) => ({ id: user.id, username: user.username, current: user.current === true })),
    })
  }
  if (path === '/api/share/transfers' && req.method === 'GET') {
    if (failTransfersList) {
      return json(res, { error: 'falha simulada no histórico', code: 'falha_simulada' }, 500)
    }
    if (req.headers.authorization === 'Bearer cais_dt_teste_maria') {
      return json(res, { transfers: [], next_cursor: null })
    }
    if (paginateTransferHistory) {
      const offset = Number(url.searchParams.get('cursor') || 0)
      const limit = Number(url.searchParams.get('limit') || 100)
      const end = offset + limit
      if (offset) {
        historyTailRequests += 1
        if (historyTailDelay) await new Promise((resolve) => setTimeout(resolve, historyTailDelay))
      }
      return json(res, { transfers: transfers.slice(offset, end), next_cursor: end < transfers.length ? String(end) : null })
    }
    return json(res, { transfers, next_cursor: null })
  }
  if (path === '/api/share/transfers' && req.method === 'POST') {
    const body = await readJsonBody(req)
    transferSeq += 1
    const id = `tr-${transferSeq}`
    const targetUserId = Number(body.target_user_id)
    const targetUser = users.find((user) => user.id === targetUserId)
    if (!targetUser) {
      return json(res, { error: 'conta de destino inválida', code: 'requisicao_invalida' }, 400)
    }
    const transfer = {
      id,
      role: 'sent',
      sender_device_id: devices[0].id,
      sender_name: 'admin',
      target_device_id: '',
      target_user_id: targetUserId,
      target_name: targetUser.username,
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
  const downloadMatch = path.match(/^\/api\/share\/transfers\/([^/]+)\/download$/)
  if (downloadMatch && req.method === 'GET') {
    const transfer = transfers.find((item) => item.id === downloadMatch[1])
    if (!transfer) return json(res, { error: 'não encontrada', code: 'nao_encontrada' }, 404)
    if (transfer.status === 'canceled' || transfer.status === 'expired') {
      return json(res, { error: 'transferência expirada', code: 'conflito' }, 410)
    }
    transferDownloadHits.push(transfer.id)
    const content = transferContents.get(transfer.id) || Buffer.from(`conteúdo de ${transfer.file_name}`)
    if (handlePlannedDownload(transfer.id, res, content, transfer.mime_type || 'application/octet-stream')) return
    res.writeHead(200, {
      'content-type': transfer.mime_type || 'application/octet-stream',
      'content-length': content.length,
      'content-disposition': `attachment; filename="${transfer.file_name.replace(/[^a-zA-Z0-9._ -]/g, '_')}"`,
    })
    if (slowDownload && transfer.id === 'received-long') {
      const midpoint = Math.floor(content.length / 2)
      res.write(content.subarray(0, midpoint))
      setTimeout(() => res.end(content.subarray(midpoint)), 2000)
      return
    }
    return res.end(content)
  }
  const ackMatch = path.match(/^\/api\/share\/transfers\/([^/]+)\/ack$/)
  if (ackMatch && req.method === 'POST') {
    const transfer = transfers.find((item) => item.id === ackMatch[1])
    if (!transfer) return json(res, { error: 'não encontrada', code: 'nao_encontrada' }, 404)
    transferAckHits.push(transfer.id)
    if (failDownloadAck) return json(res, { error: 'falha simulada no ACK' }, 400)
    transfer.status = 'received'
    transfer.received_at_ms = Date.now()
    transfer.updated_at_ms = Date.now()
    return json(res, { transfer })
  }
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
    if (transfer.file_name === 'transferir-sessao.txt') {
      await new Promise((resolve) => { releaseTransferSession = resolve })
    }
    if (transfer.file_name === 'parallel-falha.txt') {
      return json(res, { error: 'falha isolada em Transferir' }, 400)
    }
    if (transfer.file_name.startsWith('parallel-')) {
      parallelUploads += 1
      peakParallelUploads = Math.max(peakParallelUploads, parallelUploads)
      if (parallelUploads === 1) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 3000)
          releaseParallelUploads = () => {
            clearTimeout(timer)
            resolve()
          }
        })
        releaseParallelUploads = undefined
      } else {
        releaseParallelUploads?.()
      }
      parallelUploads -= 1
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
    if (transfer.file_name === 'transferir-sessao.txt') {
      oldTransferCompletionToken = req.headers.authorization
      if (revokedTokens.has(oldTransferCompletionToken)) {
        return json(res, { error: 'sessão revogada' }, 400)
      }
    }
    transfer.status = 'ready'
    transfer.offset = transfer.size
    transfer.updated_at_ms = Date.now()
    return json(res, { transfer })
  }
  if (path === '/api/update/status') return json(res, updateStatus)
  if (path === '/api/trash' && req.method === 'GET') return json(res, { items: trash, next_cursor: null })
  if (path === '/api/trash' && req.method === 'DELETE') {
    const removed = trash.length
    const bytes = trash.reduce((total, item) => total + item.size, 0)
    trash.splice(0, trash.length)
    emptyTrashRequests.push({ removed, bytes })
    return json(res, { removed, failed: 0, bytes })
  }
  const restoreMatch = path.match(/^\/api\/trash\/([^/]+)\/restore$/)
  if (restoreMatch && req.method === 'POST') {
    const body = await readJsonBody(req)
    const index = trash.findIndex((item) => item.id === restoreMatch[1])
    if (index < 0) return json(res, { error: 'item não encontrado', code: 'nao_encontrada' }, 404)
    const [item] = trash.splice(index, 1)
    restoreRequests.push({ id: item.id, on_conflict: body.on_conflict })
    const parts = item.path.split('/')
    return json(res, {
      path: item.path,
      name: parts[parts.length - 1] || item.path,
      kind: item.kind,
      size: item.size,
      modified_ms: now,
    })
  }
  if (path === '/api/settings/roots') {
    return json(res, { roots: [{ name: 'dados', path: '/srv/dados', read_only: false }] })
  }
  if (path === '/api/recent') {
    recentRequests.push({
      limit: url.searchParams.get('limit'),
      cursor: url.searchParams.get('cursor'),
    })
    return json(res, { error: 'rota removida', code: 'nao_encontrada' }, 404)
  }
  const deleteMatch = path.match(/^\/api\/roots\/([^/]+)\/delete$/)
  if (deleteMatch && req.method === 'DELETE') {
    const root = decodeURIComponent(deleteMatch[1])
    const targetPath = url.searchParams.get('path') || ''
    if (failDeletePath && targetPath === failDeletePath) {
      failDeletePath = null
      return json(res, { error: 'falha simulada ao apagar', code: 'falha_simulada' }, 500)
    }
    deleteActions.push({ root, path: targetPath })
    const parts = targetPath.split('/')
    return json(res, {
      id: `trash-delete-${deleteActions.length}`,
      root,
      path: targetPath,
      kind: 'file',
      size: 68,
      mode: 420,
      deleted_at_ms: Date.now(),
      expires_at_ms: Date.now() + 86400000,
      deleted_by: 'admin',
    })
  }
  const copyMatch = path.match(/^\/api\/roots\/[^/]+\/(copy|move|extract)$/)
  if (copyMatch && req.method === 'POST') {
    const body = await readJsonBody(req)
    const action = copyMatch[1]
    if (action === 'copy') copyActions.push(body)
    else if (action === 'move') moveActions.push(body)
    else extractActions.push(body)
    if (action === 'extract') {
      return json(res, { path: 'arquivo', entries: 2, bytes: 42 })
    }
    const target = String(body.target_path || '')
    const name = target.split('/').filter(Boolean).pop() || 'item'
    return json(res, { path: target, name, kind: 'file', size: 68, modified_ms: now })
  }
  if (/^\/api\/roots\/[^/]+\/entries$/.test(path)) {
    const folder = url.searchParams.get('path') || ''
    const sort = url.searchParams.get('sort') || 'name'
    const order = url.searchParams.get('order') || 'asc'
    const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit') || '100') || 100))
    const cursor = url.searchParams.get('cursor')
    const ext = (url.searchParams.get('ext') || '').toLowerCase()
    entriesRequests.push({ folder, sort, order, limit, cursor, ext })
    const source = folder === '' ? entries : folder === 'Projetos' ? projectEntries : []
    const filteredEntries = source.filter(
      (entry) => !ext || entry.name.toLowerCase().endsWith(`.${ext}`),
    )
    const direction = order === 'desc' ? -1 : 1
    filteredEntries.sort((left, right) => {
      if (sort === 'size') {
        return (left.size - right.size) * direction || left.name.localeCompare(right.name)
      }
      if (sort === 'modified') {
        return (
          ((left.modified_ms || 0) - (right.modified_ms || 0)) * direction ||
          left.name.localeCompare(right.name)
        )
      }
      return left.name.localeCompare(right.name, 'pt-BR') * direction
    })
    const offset = cursor ? Number(cursor) || 0 : 0
    const page = filteredEntries.slice(offset, offset + limit)
    return json(res, {
      root: 'dados',
      read_only: false,
      path: folder,
      sort,
      order,
      entries: page,
      next_cursor: offset + limit < filteredEntries.length ? String(offset + limit) : null,
    })
  }
  if (/^\/api\/roots\/[^/]+\/thumbnail$/.test(path)) {
    const file = url.searchParams.get('path') || ''
    thumbnailRequests.push({ path: file, size: url.searchParams.get('size') })
    if (file !== 'foto.png') {
      return json(res, { error: 'sem miniatura', code: 'sem_miniatura' }, 415)
    }
    res.writeHead(200, {
      'content-type': 'image/png',
      'content-length': tinyImage.length,
      'cache-control': 'private, max-age=86400',
      etag: '"thumb-teste"',
    })
    return res.end(tinyImage)
  }
  if (/^\/api\/roots\/[^/]+\/file$/.test(path)) {
    if (req.method === 'PUT') {
      return json(res, { path: 'notas.md', size: 22, hash: 'sha256:novo', total_lines: 4, modified_ms: now })
    }
    return json(res, textFile)
  }
  if (/^\/api\/roots\/[^/]+\/uploads$/.test(path) && req.method === 'POST') {
    const body = await readJsonBody(req)
    const upload = {
      upload_id: `file-${++fileUploadSeq}`, root: 'dados', path: body.path,
      size: body.size, offset: 0, expires_at_ms: now + 100_000,
      authorization: req.headers.authorization,
    }
    fileUploads.set(upload.upload_id, upload)
    return json(res, upload, 201)
  }
  const fileUploadMatch = path.match(/^\/api\/uploads\/([^/]+)(\/complete)?$/)
  if (fileUploadMatch) {
    const upload = fileUploads.get(fileUploadMatch[1])
    if (!upload || upload.authorization !== req.headers.authorization) {
      return json(res, { error: 'sessão incorreta' }, 400)
    }
    if (req.method === 'GET' && !upload.failed) return json(res, upload)
    if (req.method === 'PATCH') {
      const raw = await readRawBody(req)
      if (upload.path.startsWith('qa-')) {
        fileUploadStarts.push(upload.path)
        await new Promise((resolve) => fileUploadReleases.set(upload.path, resolve))
        fileUploadReleases.delete(upload.path)
      }
      if (upload.path.includes('falha')) {
        upload.failed = true
        return json(res, { error: 'falha isolada em Arquivos' }, 400)
      }
      check(Number(req.headers['upload-offset']) === upload.offset, 'offset de Arquivos incorreto')
      upload.offset += raw.length
      return json(res, upload)
    }
    if (fileUploadMatch[2] && upload.offset === upload.size) {
      fileUploadCompletions.push(upload.path)
      return json(res, {
        path: upload.path, name: upload.path, kind: 'file', size: upload.size, modified_ms: now,
      })
    }
    return json(res, { error: 'falha isolada em Arquivos' }, 400)
  }
  if (/^\/api\/roots\/[^/]+\/raw$/.test(path)) {
    const rawPath = url.searchParams.get('path')
    fileDownloadHits.push(rawPath)
    if (handlePlannedDownload(rawPath, res, Buffer.from('conteúdo do teste de download'), 'text/plain')) return
    if (url.searchParams.get('path') === 'Roteiro.pdf') {
      res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': pdfBytes.length })
      return res.end(pdfBytes)
    }
    if (url.searchParams.get('path') === 'documento.docx') {
      res.writeHead(200, {
        'content-type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'content-length': docx.length,
      })
      return res.end(docx)
    }
    if (url.searchParams.get('path') === 'Filme.webm') {
      videoRequests += 1
      if (req.headers.authorization !== 'Bearer cais_dt_teste') return res.writeHead(401).end()
      videoCookie = String(req.headers.cookie || '')
      if (videoFault === 'fail') return res.writeHead(503).end()
      if (videoFault === 'stall') return
      const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '')
      let offset = match ? Number(match[1]) : 0
      const end = match ? Math.min(Number(match[2] || video.length - 1), video.length - 1) : video.length - 1
      if (offset >= video.length || end < offset) {
        res.writeHead(416, { 'content-range': `bytes */${video.length}` })
        return res.end()
      }
      if (match) ranges++
      activeVideoStreams += 1
      res.writeHead(match ? 206 : 200, {
        'content-type': 'video/webm', 'accept-ranges': 'bytes', 'content-length': end - offset + 1,
        ...(match ? { 'content-range': `bytes ${offset}-${end}/${video.length}` } : {}),
      })
      let timer
      const pump = () => {
        if (res.destroyed || res.writableEnded) return
        const chunk = video.subarray(offset, Math.min(offset + 65536, end + 1))
        offset += chunk.length
        sent += chunk.length
        res.write(chunk)
        if (offset > end) {
          res.end()
        } else {
          timer = setTimeout(pump, videoDelayMs)
        }
      }
      timer = setTimeout(pump, videoDelayMs)
      res.on('close', () => {
        clearTimeout(timer)
        activeVideoStreams -= 1
      })
      return
    }
    if (url.searchParams.get('path') === 'Grande.webm') {
      videoRequests += 1
      res.writeHead(500)
      return res.end()
    }
    res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' })
    return res.end(textFile.content)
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
    let data = await readFile(filePath)
    if (pathName === '/sw.js') {
      if (swTestSuffix) data = Buffer.concat([data, Buffer.from(swTestSuffix)])
      res.writeHead(200, {
        'content-type': 'application/javascript',
        'cache-control': 'no-store',
      })
      return res.end(data)
    }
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
await page.context().addCookies([
  { name: 'CF_Authorization', value: 'teste-access', url: base },
])
const errors = []
page.on('pageerror', (error) => errors.push(String(error)))
page.on('console', (message) => {
  if (message.type() !== 'error') return
  if (message.location().url.includes('/__cais_video/') &&
      /status of 503|net::ERR_(FAILED|ABORTED)/.test(message.text())) return
  if (failTransfersList && message.text().includes('status of 500')) return
  if (simulatedDeleteFailure && message.text().includes('status of 500')) return
  if (expectCancelConflict && message.text().includes('status of 409')) return
  errors.push(message.text())
})

function check(condition, message) {
  if (!condition) throw new Error(message)
}

async function controlMetrics(locator) {
  return locator.evaluate((element) => {
    const rect = element.getBoundingClientRect()
    const style = getComputedStyle(element)
    return { height: rect.height, width: rect.width, radius: parseFloat(style.borderRadius) }
  })
}

async function checkSearchClearAlignment(targetPage, label) {
  const input = targetPage.getByPlaceholder('Buscar arquivos…')
  const field = await input.evaluate((element) => {
    const rect = element.parentElement.getBoundingClientRect()
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
  })
  const [clearBox, dotBox, leadingBox] = await Promise.all([
    targetPage.getByTestId('search-clear').boundingBox(),
    targetPage.getByTestId('search-clear-dot').boundingBox(),
    targetPage.getByTestId('search-leading-icon').boundingBox(),
  ])
  check(
    Boolean(field && clearBox && dotBox && leadingBox),
    `${label}: o x da busca deveria estar visível`,
  )
  const fieldCenterY = field.y + field.height / 2
  const dotCenterX = dotBox.x + dotBox.width / 2
  const dotCenterY = dotBox.y + dotBox.height / 2
  const clearCenterX = clearBox.x + clearBox.width / 2
  const clearCenterY = clearBox.y + clearBox.height / 2
  check(
    Math.abs(dotCenterX - clearCenterX) <= 1 && Math.abs(dotCenterY - clearCenterY) <= 1,
    `${label}: o desenho do x deveria ficar centrado no botão de limpar`,
  )
  check(
    Math.abs(clearCenterY - fieldCenterY) <= 1.5 && Math.abs(dotCenterY - fieldCenterY) <= 1.5,
    `${label}: o x da busca deveria ficar alinhado ao centro vertical do campo`,
  )
  const leadingCenterX = leadingBox.x + leadingBox.width / 2
  const leftGap = leadingCenterX - field.x
  const rightGap = field.x + field.width - dotCenterX
  check(
    Math.abs(leftGap - rightGap) <= 2,
    `${label}: o x da busca deveria ter o mesmo respiro da lupa nas bordas (${leftGap.toFixed(1)} x ${rightGap.toFixed(1)})`,
  )
}

async function checkMobileFrame(targetPage, label, scrollTestId) {
  const metrics = await targetPage.evaluate((scrollTestId) => {
    const header = document
      .querySelector('[data-testid="mobile-header"]')
      ?.getBoundingClientRect()
    const mainEl = document.querySelector('[data-testid="app-main"]')
    const main = mainEl?.getBoundingClientRect()
    const tab = document.querySelector('[data-testid="tab-bar"]')?.getBoundingClientRect()
    const scrollEl = document.querySelector(`[data-testid="${scrollTestId}"]`)
    if (!header || !main || !tab || !mainEl || !scrollEl) return null
    const mainStyle = getComputedStyle(mainEl)
    const scrollStyle = getComputedStyle(scrollEl)
    const scroll = scrollEl.getBoundingClientRect()
    return {
      top: main.top - header.bottom,
      bottom: tab.top - main.bottom,
      mainRadius: parseFloat(mainStyle.borderRadius),
      mainOverflow: mainStyle.overflow,
      scrollRadius: parseFloat(scrollStyle.borderRadius),
      scrollOverflow: scrollStyle.overflow,
      scrollInside: scroll.top >= main.top - 1 && scroll.bottom <= main.bottom + 1,
    }
  }, scrollTestId)
  check(
    Boolean(metrics && metrics.top >= 8 && Math.abs(metrics.top - metrics.bottom) <= 1),
    `${label}: a distância ao topo e ao footer deveria ser igual: ${JSON.stringify(metrics)}`,
  )
  check(
    Boolean(
      metrics &&
        metrics.mainRadius >= 20 &&
        metrics.mainOverflow === 'hidden' &&
        metrics.scrollRadius >= 20 &&
        metrics.scrollOverflow.includes('hidden') &&
        metrics.scrollInside,
    ),
    `${label}: o conteúdo rolável deveria ficar clipado com cantos arredondados dentro da área: ${JSON.stringify(metrics)}`,
  )
}

async function checkThemeIsAlwaysLight(targetPage, label) {
  const state = await targetPage.evaluate(() => ({
    theme: document.documentElement.dataset.theme,
    colorScheme: document.documentElement.style.colorScheme,
    lamp: Boolean(document.querySelector('[data-testid="theme-lamp"]')),
    transition: Boolean(document.querySelector('[data-testid="theme-transition"]')),
    themeStorage: Object.keys(localStorage).filter((key) => key === 'cais.theme.v1'),
  }))
  check(
    state.theme === 'light' &&
      state.colorScheme === 'light' &&
      !state.lamp &&
      !state.transition &&
      state.themeStorage.length === 0,
    `${label}: o tema deveria ser sempre claro, sem controle manual (${JSON.stringify(state)})`,
  )
}

try {
  if(process.env.CAIS_BACKUP_QA)await page.addInitScript(()=>{
    let calls=0
    const interval=window.setInterval.bind(window)
    window.setInterval=(fn,time,...args)=>{
      if(time===900000)window.backupCycle=fn
      return interval(fn,time,...args)
    }
    window.showDirectoryPicker=async()=>{
      const root=await navigator.storage.getDirectory()
      const folder=await root.getDirectoryHandle('Câmera',{create:true})
      const child=await folder.getDirectoryHandle('Viagem',{create:true})
      for(const dir of [folder,child]){
        const file=await dir.getFileHandle('foto.png',{create:true})
        const writer=await file.createWritable()
        await writer.write(dir.name)
        await writer.close()
      }
      if(!calls)for(let i=0;i<80;i++){
        const writer=await (await folder.getFileHandle('arquivo-'+i+'.png',{create:true})).createWritable()
        const canvas=document.createElement('canvas')
        canvas.width=canvas.height=160
        const ctx=canvas.getContext('2d')
        ctx.fillStyle='hsl('+i*17+' 46% 58%)'
        ctx.fillRect(0,0,160,160)
        ctx.fillStyle='white'
        ctx.font='bold 32px sans-serif'
        ctx.fillText(String(i),56,92)
        await writer.write(await new Promise(resolve=>canvas.toBlob(resolve)))
        await writer.close()
      }
      return calls++?child:folder
    }
  })
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.goto(base, { waitUntil: 'domcontentloaded' })
  await page.getByText('Entrar no Cais').first().waitFor({ timeout: 15000 })
  check(
    (await page.getByText(/precisa ser HTTPS|HTTP só é aceito/).count()) === 0,
    'o login não deveria exibir o informativo de HTTP',
  )
  await page.getByPlaceholder('https://cais.exemplo.com').fill(base)
  await page.getByPlaceholder('admin').fill('admin')
  await page.getByPlaceholder('Sua senha do Cais').fill('senha-de-teste-1234')
  const loginControls = await Promise.all([
    controlMetrics(page.getByPlaceholder('admin')),
    controlMetrics(page.getByPlaceholder('Sua senha do Cais').locator('xpath=..')),
    controlMetrics(page.getByRole('button', { name: 'Entrar no Cais' })),
  ])
  check(
    loginControls.every(
      (box) =>
        box && Math.abs(box.height - 36) <= 1 && Math.abs(box.radius - 18) <= 1,
    ),
    `inputs e botão do login deveriam ter 36 px de altura e raio 18: ${JSON.stringify(loginControls)}`,
  )
  await page.getByRole('button', { name: 'Entrar no Cais' }).click()
  await page.getByTestId('photos-screen').waitFor({ timeout: 15000 })
  await page.getByLabel('Selecionar item 1').waitFor()
  await page.getByLabel('Selecionar dia 2026-12-31').click()
  await page.getByTestId('photo-selection').waitFor()
  await page.getByRole('button',{name:'Adicionar ao álbum'}).click()
  await page.getByRole('button',{name:'Viagens',exact:true}).click()
  await page.getByText('Itens adicionados ao álbum.').waitFor()
  const archiveToggle=page.getByRole('checkbox',{name:'Mostrar arquivados'})
  const archivedItem=page.getByRole('button',{name:'Abrir foto 1, arquivado',exact:true})
  async function archiveShots(name){
    const viewport=page.viewportSize()
    for(const width of [360,1280]){
      await page.setViewportSize({width,height:1000})
      await page.waitForTimeout(350)
      await snap(page,name+'-'+width+'.png')
    }
    await page.setViewportSize(viewport)
  }
  if(process.env.CAIS_BACKUP_QA){
    await page.getByRole('button',{name:'Dispensar'}).click()
    await page.getByRole('button',{name:'Abrir foto 1',exact:true}).click()
    const archive=page.getByRole('button',{name:'Arquivar',exact:true})
    await archive.waitFor()
    await archiveShots('arquivar')
    await archive.click()
    await page.getByText('Nenhuma foto ou vídeo').waitFor()
    check(!await archiveToggle.isChecked(),'inicia sem arquivados')
    await archiveShots('arquivados-desligado')
    await archiveToggle.click()
    await archivedItem.waitFor()
    check(await archiveToggle.isChecked(),'controle marcado')
    await page.getByRole('button',{name:'Abrir vídeo 101'}).waitFor()
    await archiveShots('arquivados-ligado')
    await page.getByLabel('Selecionar item 1',{exact:true}).click()
    await archiveToggle.click()
    await page.getByText('Nenhuma foto ou vídeo').waitFor()
    check(await page.getByTestId('photo-selection').count()===0 && archiveWrites===1,'alternar limpa seleção sem mutar')
  }
  await page.getByRole('tab',{name:'Álbuns'}).click()
  await page.getByTestId('album-list').waitFor()
  await page.getByRole('button',{name:'Ver em grade'}).click()
  await page.getByTestId('album-grid').waitFor()
  await page.getByRole('button',{name:'Abrir álbum Viagens'}).click()
  await page.getByTestId('album-detail').waitFor()
  if (process.env.CAIS_BACKUP_QA) {
    await archivedItem.waitFor()
    await archiveShots('album-arquivado')
    await archivedItem.click()
    const restore=page.getByRole('button',{name:'Desarquivar',exact:true})
    await restore.waitFor()
    await archiveShots('desarquivar')
    await restore.click()
    await page.getByRole('button',{name:'Abrir foto 1',exact:true}).waitFor()
    check(!archived && archiveWrites===2,'desarquivar no álbum')
    await page.getByRole('button',{name:'Compartilhar',exact:true}).click()
    await page.getByText(/Quem tiver acesso/).waitFor()
    for (const width of [360,1280]) {
      await page.setViewportSize({width,height:1000})
      await page.waitForTimeout(320)
      await snap(page,'compartilhar-'+width+'.png')
    }
    await page.getByRole('button',{name:'Fechar',exact:true}).last().click()
    await page.getByRole('button',{name:'Abrir álbum Viagens'}).click()
  }
  await page.getByRole('button',{name:'Abrir foto 1'}).click()
  await page.getByTestId('photo-details').waitFor()
  await page.getByRole('button',{name:'Fechar',exact:true}).last().click()
  await page.getByRole('tab',{name:'Fotos'}).click()
  await checkThemeIsAlwaysLight(page, 'desktop')
  const desktopProfileButton = page.getByRole('button', { name: 'Perfil', exact: true })
  check(
    (await page.getByRole('button', { name: 'Sair', exact: true }).count()) === 0 &&
      (await desktopProfileButton.count()) === 1 &&
      (await desktopProfileButton.innerText()).trim() === 'A',
    'o topo deveria ter o avatar com as iniciais no lugar do botão de sair',
  )
  check(recentRequests.length===0 && storageRequests===0, 'Fotos não deve carregar dados de Arquivos')
  check(
    (await page.getByRole('tab', { name: 'Fotos' }).count()) === 1 &&
      (await page.getByRole('tab', { name: 'Arquivos' }).count()) === 1 &&
      (await page.getByRole('tab', { name: 'Transferências' }).count()) === 1 &&
      (await page.getByRole('tab', { name: 'Perfil' }).count()) === 0,
    'o header web deveria mostrar só Fotos, Álbuns, Arquivos e Transferências; Perfil fica no avatar do topo',
  )
  check(
    (await page.getByPlaceholder('Filtrar arquivos').count()) === 0,
    'a biblioteca deveria ser uma tela à parte, sem a barra lateral do navegador',
  )

  const [
    desktopHeaderBox,
    desktopTopNavBox,
    photosTabBox,
    filesTabBox,
    transferTabBox,
    brandHeaderBox,
    profileHeaderBox,
  ] = await Promise.all([
    page.getByTestId('desktop-header').boundingBox(),
    page.getByTestId('desktop-top-nav').boundingBox(),
    page.getByRole('tab', { name: 'Fotos', exact: true }).boundingBox(),
    page.getByRole('tab', { name: 'Arquivos', exact: true }).boundingBox(),
    page.getByRole('tab', { name: 'Transferências', exact: true }).boundingBox(),
    page.getByRole('button', { name: 'Ir para Fotos', exact: true }).boundingBox(),
    page.getByRole('button', { name: 'Perfil', exact: true }).boundingBox(),
  ])
  check(
    Boolean(desktopTopNavBox && Math.abs(desktopTopNavBox.height - 36) <= 1),
    `o card de navegação do desktop deveria ter 36 px: ${JSON.stringify(desktopTopNavBox)}`,
  )
  const controlHeight = desktopTopNavBox.height
  const controlRadius = controlHeight / 2
  const desktopTabBoxes = [photosTabBox, filesTabBox, transferTabBox]
  check(
    Boolean(
      desktopHeaderBox &&
        desktopHeaderBox.height <= 66 &&
        desktopTopNavBox &&
        desktopTopNavBox.height <= 38 &&
        desktopTabBoxes.every(
          (box) =>
            box &&
            box.height <= 34 &&
            Math.abs(box.y + box.height / 2 - (desktopHeaderBox.y + desktopHeaderBox.height / 2)) <= 1,
        ) &&
        brandHeaderBox &&
        brandHeaderBox.height <= 32 &&
        profileHeaderBox &&
        Math.abs(profileHeaderBox.width - controlHeight) <= 1 &&
        Math.abs(profileHeaderBox.height - controlHeight) <= 1,
    ),
    `o topo e o card de navegação no desktop deveriam ser compactos e o avatar do tamanho dos controles: ${JSON.stringify({ desktopHeaderBox, desktopTopNavBox, desktopTabBoxes, brandHeaderBox, profileHeaderBox, controlHeight })}`,
  )

  const backupShortcut = page.getByRole('button', { name: /^Backup automático, / })
  if(process.env.CAIS_BACKUP_QA){
    for(const width of [360,1280]){
      await page.setViewportSize({width,height:1000})
      await page.waitForTimeout(320)
      const searchButton = page.getByRole('button', { name: 'Buscar arquivos' })
      const closeButton = page.getByRole('button', { name: 'Fechar busca' })
      const [searchBox, cloud, avatar] = await Promise.all(
        [searchButton, backupShortcut, desktopProfileButton].map(button => button.boundingBox()),
      )
      check(searchBox.x + searchBox.width <= cloud.x && cloud.x + cloud.width <= avatar.x &&
        avatar.x + avatar.width <= width, 'ordem busca, backup e perfil em ' + width)
      await snap(page,'fotos-'+width+'.png')
      await searchButton.click()
      await page.waitForTimeout(320)
      const field = await page.getByTestId('header-search-field').boundingBox()
      const close = await closeButton.boundingBox()
      check(field.x + field.width <= close.x + 1 && close.x + close.width <= width &&
        (width === 360 ? await backupShortcut.count() === 0 :
          close.x + close.width <= (await backupShortcut.boundingBox()).x), 'busca expandida em ' + width)
      await snap(page, 'busca-' + width + '.png')
      await closeButton.click()
      await page.waitForTimeout(320)
      await backupShortcut.click()
      await page.getByTestId('backup').getByText('Voltar').click()
      await page.getByTestId('photos-screen').waitFor()
    }
  }
  await desktopProfileButton.click()
  await page.getByTestId('storage-root-dados').waitFor()
  const storageText=await page.getByTestId('storage-card').innerText()
  check(storageText.includes('50.0% usado') && storageText.includes('1.0 TB livres de 2.0 TB'),'uso e capacidade devem aparecer em Configurações')
  check(await page.getByText(/Indexar biblioteca|^Backup automático$/).count() === 0, 'Perfil sem controles de catálogo e backup')
  if(process.env.CAIS_BACKUP_QA){
    const backup=page.getByTestId('backup')
    async function shots(target,name){
      for(const width of [360,1280]){
        await page.setViewportSize({width,height:1000})
        await target.evaluate(el=>el.scrollIntoView({block:'center'}))
        await page.waitForTimeout(320)
        await snap(page,name+'-'+width+'.png')
      }
    }
    await shots(page.getByTestId('profile-card'),'perfil')
    await backupShortcut.click()
    await shots(backup,'desativado')
    await backup.getByText('Selecionar').click()
    await backup.getByText('Câmera',{exact:true}).waitFor()
    await backup.getByText('Selecionar').click()
    await backup.getByText('Viagem',{exact:true}).waitFor()
    await shots(backup,'pastas')
    await backup.getByText('Voltar').click()
    await page.getByTestId('profile-card').waitFor()
    await page.getByRole('tab',{name:'Álbuns'}).click()
    await shots(page.getByTestId('albums-screen'),'albuns')
    await backupShortcut.click()
    await backup.getByText('Voltar').click()
    await page.getByTestId('albums-screen').waitFor()
    await page.getByRole('tab',{name:'Fotos'}).click()
    await page.getByText('Local',{exact:true}).first().waitFor()
    await shots(page.getByTestId('photos-screen'),'pendente')
    await page.getByRole('button',{name:/^Abrir foto -/}).first().click()
    const closePreview=page.getByRole('button',{name:'Fechar',exact:true}).last()
    await closePreview.waitFor({timeout:5000})
    await shots(closePreview,'previa-local')
    await closePreview.click()
    await backupShortcut.click()
    await backup.getByLabel('Ativar backup').click({force:true})
    await page.waitForTimeout(1200)
    console.log(await backup.innerText())
    await backup.getByText('Tentar de novo').waitFor({timeout:4000})
    await backup.getByText('Ver detalhes').click()
    await shots(backup,'falha')
    await backup.getByText('Ocultar detalhes').click()
    backupFault=false
    await backup.getByText('Tentar de novo').click()
    await backup.getByText(/Verificando… .*foto.png/).waitFor({timeout:5000})
    await shots(backup,'progresso')
    // FlatList mounts a window. Walk it and compare identities rather than DOM counts.
    async function inspectTimeline(name, remoteCount, pendingCount) {
      const screen = page.getByTestId('photos-screen')
      await screen.getByLabel('Selecionar item ' + remoteCount, { exact: true }).waitFor({timeout:5000})
      await shots(screen, name)
      const ids = await screen.evaluate(async root => {
        const selector = '[aria-label^="Abrir foto "]'
        let list = root.querySelector(selector)?.parentElement
        while (list && list.scrollHeight <= list.clientHeight) list = list.parentElement
        const seen = new Set()
        for (let i = 0; i < 40; i++) {
          await new Promise(resolve => setTimeout(resolve, 120))
          const visible = [...root.querySelectorAll(selector)].map(el => Number(el.getAttribute('aria-label').split(' ').at(-1)))
          if (new Set(visible).size !== visible.length) throw Error('ID duplicado na janela')
          visible.forEach(id => seen.add(id))
          if (!list || list.scrollTop + list.clientHeight >= list.scrollHeight - 1) break
          list.scrollTop += list.clientHeight * 0.7
        }
        if (list) list.scrollTop = 0
        return [...seen].sort((a,b) => a-b)
      })
      const pending = ids.filter(id => id < 0)
      console.log(name, 'IDs', JSON.stringify(ids))
      check(pending.length === pendingCount && ids.length === remoteCount + pendingCount &&
        ids.slice(pendingCount).every((id,i) => id === i+1), 'IDs locais e remotos em ' + name)
      return pending
    }
    await page.getByRole('tab', {name:'Fotos'}).click()
    const beforeReturn = timelineRequests
    const pendingIds = await inspectTimeline('enviando',81,2)
    await page.getByRole('tab', {name:'Álbuns'}).click()
    await page.getByRole('tab', {name:'Fotos'}).click()
    const returnedIds = await inspectTimeline('retorno',81,2)
    check(String(pendingIds) === String(returnedIds), 'mesmas pendências ao voltar')
    check(timelineRequests - beforeReturn <= 2, 'sem repetição da consulta por progresso')
    earlyReceipt = true
    async function returnToPhotos() {
      await page.getByRole('tab', {name:'Álbuns'}).click()
      await page.getByRole('tab', {name:'Fotos'}).click()
    }
    await returnToPhotos()
    const remaining = await inspectTimeline('antes-recibo',82,1)
    check(pendingIds.includes(remaining[0]),'homônimo ainda pendente')
    olderPage = true
    await returnToPhotos()
    await page.getByRole('button',{name:'Próxima página'}).click({timeout:5000})
    await page.getByLabel('Selecionar item 86',{exact:true}).waitFor({timeout:5000})
    const nextIds = await page.getByTestId('photos-screen').locator('[aria-label^="Abrir foto "]')
      .evaluateAll(nodes => nodes.map(node=>Number(node.getAttribute('aria-label').split(' ').at(-1))))
    check(String(nextIds)==='86,85,84','cursor combinado da segunda página')
    console.log('segunda página durante envio',nextIds)
    await shots(page.getByTestId('photos-screen'),'pagina-2')
    await page.getByRole('button',{name:'Anterior',exact:true}).click()
    await page.getByLabel('Selecionar item 82',{exact:true}).waitFor({timeout:5000})
    olderPage = false
    earlyReceipt = false
    releaseBackup()
    await inspectTimeline('apos-envio',83,0)
    await backupShortcut.click()
    await backup.getByText('Backup confirmado').waitFor({timeout:5000})
    check(backed.size===82,'82 mídias distintas')
    await backup.getByText('Ver detalhes').click()
    await shots(backup,'confirmado')
    await backup.getByText('Voltar').click()
    await page.getByLabel('Selecionar item 83',{exact:true}).waitFor()
    await shots(page.getByTestId('photos-screen'),'sincronizado')
    check(await page.getByText('Local',{exact:true}).count()===0,'nenhuma duplicata local')
    await backupShortcut.click()
    await page.evaluate(async()=>{
      const folder=await (await navigator.storage.getDirectory()).getDirectoryHandle('Câmera')
      await folder.removeEntry('foto.png')
      const file=await folder.getFileHandle('nova.png',{create:true})
      const writer=await file.createWritable()
      await writer.write('nova')
      await writer.close()
      window.dispatchEvent(new Event('online'))
    })
    await page.waitForTimeout(900)
    check(backed.size===83,'reconexão deve incluir nova mídia e preservar exclusão local')
    await page.evaluate(()=>{
      window.dispatchEvent(new Event('online'))
    })
    await page.waitForTimeout(500)
    check(backed.size===83,'reexecução deve ser idempotente')
    await backup.getByText('Voltar').click()
    await backup.waitFor({state:'detached'})
    await page.evaluate(async()=>{
      const folder=await (await navigator.storage.getDirectory()).getDirectoryHandle('Câmera')
      const writer=await (await folder.getFileHandle('nova.png')).createWritable()
      await writer.write('alterada')
      await writer.close()
      const other=await (await navigator.storage.getDirectory()).getFileHandle('fora.png',{create:true})
      const out=await other.createWritable()
      await out.write('nao enviar')
      await out.close()
      if(!window.FileSystemObserver)window.backupCycle()
    })
    await page.waitForTimeout(3200)
    console.log('FileSystemObserver',await page.evaluate(()=>!!window.FileSystemObserver))
    check(backed.size===84,'detecção da alteração somente na pasta selecionada')
    await backupShortcut.click()
    await page.evaluate(async()=>{
      const folder=await (await navigator.storage.getDirectory()).getDirectoryHandle('Câmera')
      const writer=await (await folder.getFileHandle('bloqueada.png',{create:true})).createWritable()
      await writer.write('bloqueada')
      await writer.close()
      const auth=localStorage.getItem('cais.auth.v1')
      window.restoreSession=()=>localStorage.setItem('cais.auth.v1',auth)
      localStorage.setItem('cais.auth.v1',JSON.stringify({...JSON.parse(auth),username:'maria',token:'synthetic-other'}))
      window.backupCycle()
    })
    await backup.getByText('Sessão alterada').waitFor({timeout:5000})
    check(backed.size===84,'troca de conta deve pausar')
    await page.evaluate(()=>{
      window.restoreSession()
      const enumerate=FileSystemDirectoryHandle.prototype.values
      window.restoreFolder=()=>{FileSystemDirectoryHandle.prototype.values=enumerate}
      FileSystemDirectoryHandle.prototype.values=()=>{throw Error('Acesso revogado')}
      window.backupCycle()
    })
    await backup.getByText(/Acesso revogado/).first().waitFor({timeout:5000})
    check(backed.size===84,'permissão revogada deve impedir leitura')
    await page.evaluate(()=>window.restoreFolder())
    await backup.getByLabel('Ativar backup').click({force:true})
    await backup.getByText('Pausado',{exact:true}).waitFor({timeout:4000})
    await page.evaluate(async()=>{
      const folder=await (await navigator.storage.getDirectory()).getDirectoryHandle('Câmera')
      const writer=await (await folder.getFileHandle('outra.png',{create:true})).createWritable()
      await writer.write('desativado')
      await writer.close()
      window.dispatchEvent(new Event('online'))
    })
    await page.waitForTimeout(600)
    check(backed.size===84,'desativado deve preservar o destino')
    console.log('backup qa ok')
    await browser.close()
    server.close()
    process.exit(0)
  }

  await page.getByRole('button', { name: 'Abrir pasta dados' }).click()
  await page.getByTestId('files-browser').waitFor({ timeout: 10000 })
  await page.getByTestId('files-item-notas.md').waitFor({ timeout: 10000 })
  check(
    (await page.getByRole('tab', { name: 'Arquivos', selected: true }).count()) === 1,
    'abrir uma raiz pelo card Armazenamento deveria levar para Arquivos nela',
  )
  await page.getByRole('tab', { name: 'Fotos' }).click()
  await page.getByTestId('photos-screen').waitFor({ timeout: 10000 })
  check(
    (await page.getByRole('button', { name: 'Chat', exact: true }).count()) === 0 &&
      (await page.getByRole('button', { name: 'Comandos', exact: true }).count()) === 0,
    'Chat e Comandos já saíram da navegação',
  )
  check(
    (await page.getByRole('button', { name: 'Buscar arquivos' }).count()) === 1 &&
      (await page.getByPlaceholder('Buscar arquivos…').count()) === 0 &&
      (await page.getByPlaceholder('Filtrar arquivos').count()) === 0 &&
      (await page.getByRole('button', { name: 'Aparência', exact: true }).count()) === 0,
    'o topo deveria mostrar a busca, sem Filtrar arquivos nem botão de Aparência/tema',
  )
  await page.getByRole('button', { name: 'Buscar arquivos' }).click()
  await page.waitForTimeout(320)
  const desktopHeaderSearch = page.getByPlaceholder('Buscar arquivos…')
  check(
    await desktopHeaderSearch.evaluate((element) => document.activeElement === element),
    'o ícone de pesquisa do topo deveria abrir o input em foco, sem modal',
  )
  check(
    (await page.getByRole('tab', { name: 'Fotos', selected: true }).count()) === 1 &&
      (await page.getByTestId('photos-screen').count()) === 1,
    'a busca do topo não deveria trocar a aba nem a tela atual',
  )
  check(
    (await page.getByLabel('Usuário atual: admin').count()) === 1,
    'o bloco do usuário deveria continuar visível com a busca aberta no desktop',
  )
  const [
    desktopSearchFieldBox,
    desktopSearchInputBox,
    desktopCloseSearchBox,
    desktopHeaderSearchOpenBox,
    desktopSearchSurface,
  ] = await Promise.all([
    page.getByTestId('header-search-field').boundingBox(),
    desktopHeaderSearch.boundingBox(),
    page.getByRole('button', { name: 'Fechar busca' }).boundingBox(),
    page.getByTestId('desktop-header').boundingBox(),
    desktopHeaderSearch.evaluate((element) => {
      const field = element.parentElement
      if (!field) return null
      const rect = field.getBoundingClientRect()
      const style = getComputedStyle(field)
      return { height: rect.height, radius: parseFloat(style.borderRadius) }
    }),
  ])
  check(
    Boolean(
      desktopSearchFieldBox &&
        desktopCloseSearchBox &&
        desktopSearchFieldBox.width >= 180 &&
        Math.abs(desktopSearchFieldBox.height - controlHeight) <= 1 &&
        desktopSearchFieldBox.x + desktopSearchFieldBox.width <= desktopCloseSearchBox.x + 1,
    ),
    `o input deveria se abrir ao lado do ícone de busca, no próprio topo, com a altura do card de navegação: ${JSON.stringify(desktopSearchFieldBox)}`,
  )
  check(
    Boolean(desktopSearchInputBox && desktopSearchInputBox.height >= 30),
    `o texto do campo de busca no desktop deveria ter altura utilizável: ${JSON.stringify(desktopSearchInputBox)}`,
  )
  check(
    Boolean(desktopHeaderSearchOpenBox && desktopHeaderSearchOpenBox.height <= 66),
    `o topo deveria continuar compacto com a busca aberta: ${JSON.stringify(desktopHeaderSearchOpenBox)}`,
  )
  check(
    Boolean(
      desktopSearchSurface &&
        Math.abs(desktopSearchSurface.height - controlHeight) <= 1 &&
        Math.abs(desktopSearchSurface.radius - controlRadius) <= 1,
    ),
    `o input de busca no desktop deveria ter ${controlHeight} px de altura e raio ${controlRadius}: ${JSON.stringify(desktopSearchSurface)}`,
  )
  await desktopHeaderSearch.fill('notas')
  await page.getByTestId('header-search-result-notas.md').waitFor({ timeout: 10000 })
  const desktopSearchPanel = await page.getByTestId('header-search-panel').boundingBox()
  check(
    Boolean(
      desktopSearchPanel &&
        desktopSearchFieldBox &&
        desktopSearchPanel.height < 520 &&
        desktopSearchPanel.x > 0 &&
        Math.abs(desktopSearchPanel.x - desktopSearchFieldBox.x) <= 2 &&
        Math.abs(desktopSearchPanel.width - desktopSearchFieldBox.width) <= 2 &&
        desktopSearchPanel.y >= desktopSearchFieldBox.y + desktopSearchFieldBox.height &&
        desktopSearchPanel.y <= desktopSearchFieldBox.y + desktopSearchFieldBox.height + 10,
    ),
    `os resultados deveriam abrir colados abaixo do input de busca, com a mesma largura: ${JSON.stringify({ desktopSearchPanel, desktopSearchFieldBox })}`,
  )
  await checkSearchClearAlignment(page, 'desktop')
  await page.getByTestId('search-clear').click()
  check(
    (await desktopHeaderSearch.inputValue()) === '' &&
      (await desktopHeaderSearch.evaluate((element) => document.activeElement === element)),
    'o x da busca deveria limpar o campo e manter o foco',
  )
  await page.getByRole('button', { name: 'Fechar busca' }).click()
  await page.getByTestId('photos-screen').waitFor({ timeout: 5000 })
  check(
    (await page.getByRole('tab', { name: 'Fotos', selected: true }).count()) === 1,
    'fechar a busca do topo deveria manter a aba atual',
  )

  await page.getByRole('tab', { name: 'Arquivos' }).click()
  await page.getByText('notas.md').first().waitFor({ timeout: 10000 })
  check((await page.getByText('Projetos').count()) > 0, 'árvore/listagem deveria mostrar Projetos')
  check(
    (await page.getByRole('button', { name: 'Lixeira', exact: true }).count()) === 1,
    'a Lixeira deveria ficar dentro de Arquivos, sem item na navegação principal',
  )
  check(
    (await page.getByText(/^dados · \d+ itens/).count()) === 0,
    'Arquivos não deveria repetir o título e o subtítulo da pasta',
  )
  check(
    (await page.getByRole('button', { name: 'Ver em lista' }).count()) === 1 &&
      (await page.getByRole('button', { name: 'Ver em grade' }).count()) === 1,
    'os controles de visualização deveriam ficar na barra de ferramentas',
  )
  check(
    (await page.getByPlaceholder('Filtrar arquivos').count()) === 0 &&
      (await page.getByRole('button', { name: 'Buscar arquivos' }).count()) === 1,
    'Arquivos no desktop deveria usar a busca do topo, sem Filtrar arquivos na barra lateral',
  )
  const desktopToolbarControls = await page.getByTestId('files-toolbar').evaluate((element) =>
    Array.from(element.querySelectorAll('[role="button"]'))
      .filter((button) => button.offsetParent !== null)
      .map((button) => {
        const rect = button.getBoundingClientRect()
        return { height: rect.height, radius: parseFloat(getComputedStyle(button).borderRadius) }
      }),
  )
  check(
    desktopToolbarControls.length >= 4 &&
      desktopToolbarControls.every(
        (box) =>
          Math.abs(box.height - controlHeight) <= 1 &&
          Math.abs(box.radius - controlRadius) <= 1,
      ),
    `botões e ícones da barra de Arquivos no desktop deveriam ter o tamanho do card de navegação (${controlHeight} px / raio ${controlRadius}): ${JSON.stringify(desktopToolbarControls)}`,
  )
  await page.getByRole('button', { name: 'Buscar arquivos' }).click()
  await page.getByPlaceholder('Buscar arquivos…').fill('notas')
  await page.getByTestId('header-search-result-notas.md').click()
  await page.getByText('# Notas').waitFor({ timeout: 10000 })
  check(
    (await page.getByRole('tab', { name: 'Arquivos', selected: true }).count()) === 1,
    'abrir um resultado da busca do topo deveria levar para Arquivos',
  )
  await page.getByRole('button', { name: 'Fechar' }).last().click()
  await page.getByText('notas.md').first().waitFor({ timeout: 10000 })

  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller))
  const openVideo = async (name = 'Filme.webm') => {
    await page.getByText(name, { exact: true }).last().click()
  }
  const waitVideoReady = () =>
    page.waitForFunction(() => {
      const el = document.querySelector('video')
      return Boolean(el && el.readyState >= 2 && el.videoWidth > 0)
    })
  const settleVideoStreams = async () => {
    const deadline = Date.now() + 3000
    while (activeVideoStreams > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    check(activeVideoStreams === 0, 'fechar a prévia deveria interromper a transmissão')
  }
  const closePreview = async () => {
    await page.getByRole('button', { name: 'Fechar' }).last().click()
    await page.locator('video').waitFor({ state: 'detached', timeout: 5000 })
    await settleVideoStreams()
  }

  // Vídeo por trechos com autenticação e avanço (service worker + Range).
  videoFault = null
  videoDelayMs = video.length > 1_000_000 ? 25 : 250
  sent = 0
  ranges = 0
  videoRequests = 0
  const firstStart = Date.now()
  await openVideo()
  await waitVideoReady()
  check(
    (await page.getByRole('button', { name: 'Fechar' }).count()) === 1 &&
      (await page.getByRole('button', { name: 'Baixar' }).count()) === 1,
    'a prévia deveria ter apenas o fechar do topo e o baixar ao lado',
  )
  const firstFrameMs = Date.now() - firstStart
  const firstBytes = sent
  const firstRanges = ranges
  console.log(
    `[vídeo] primeiro quadro: ${firstFrameMs} ms, ${firstBytes} de ${video.length} bytes, ${firstRanges} range(s)`,
  )
  check(
    firstBytes < video.length || video.length <= 128 * 1024,
    'o vídeo grande deveria abrir antes de baixar tudo',
  )
  check(firstRanges > 0, 'o navegador deveria pedir o vídeo por Range')
  check(
    videoRequests === firstRanges,
    'cada Range do vídeo deveria chegar autenticado ao servidor',
  )
  check(
    videoCookie.includes('CF_Authorization=teste-access'),
    'o service worker do vídeo deveria enviar o cookie same-origin do Cloudflare Access',
  )
  const videoSrc = await page.locator('video').evaluate((el) => el.currentSrc || el.src)
  check(
    videoSrc.includes('/__cais_video/') && !videoSrc.includes('cais_dt_teste'),
    'o vídeo deveria usar a rota autenticada do service worker sem token na URL',
  )
  const seekStart = Date.now()
  await page.locator('video').evaluate((el) => {
    el.muted = true
    el.currentTime = el.duration * 0.9
  })
  await page.waitForFunction(() => {
    const el = document.querySelector('video')
    return Boolean(el && !el.seeking && el.currentTime > el.duration * 0.89 && el.readyState >= 2)
  })
  const seekMs = Date.now() - seekStart
  console.log(
    `[vídeo] avanço até 90%: ${seekMs} ms, ${sent} bytes até agora, ${ranges} range(s) no total`,
  )
  check(
    ranges > firstRanges || sent >= video.length,
    'o avanço no vídeo deveria pedir um novo trecho por Range ou já ter recebido o arquivo',
  )
  const playedSeconds = await page.locator('video').evaluate(async (el) => {
    el.muted = true
    el.currentTime = 0
    await el.play()
    await new Promise((resolve) => setTimeout(resolve, 300))
    const time = el.currentTime
    el.pause()
    return time
  })
  check(playedSeconds > 0.05, 'o vídeo deveria avançar durante a reprodução')
  await closePreview()

  // Falha imediata do servidor: mensagem clara e nova tentativa.
  videoFault = 'fail'
  sent = 0
  ranges = 0
  await openVideo()
  await page.getByRole('button', { name: 'Tentar novamente' }).waitFor({ timeout: 10000 })
  check(
    (await page.getByText(/Não foi possível reproduzir/).count()) === 1,
    'a falha de reprodução deveria mostrar mensagem clara',
  )
  console.log('[vídeo] falha do servidor mostrou mensagem e botão Tentar novamente')
  videoFault = null
  await page.getByRole('button', { name: 'Tentar novamente' }).click()
  await waitVideoReady()
  check(sent > 0, 'a nova tentativa deveria buscar o vídeo autenticado')
  await closePreview()

  // Demora: mensagem após o limite e nova tentativa bem-sucedida.
  videoFault = 'stall'
  sent = 0
  ranges = 0
  const stallStart = Date.now()
  await openVideo()
  await page
    .getByRole('button', { name: 'Tentar novamente' })
    .waitFor({ timeout: 22000 })
  const stallMs = Date.now() - stallStart
  check(
    (await page.getByText(/demorou para responder/).count()) === 1,
    'a demora deveria explicar que o vídeo não respondeu a tempo',
  )
  console.log(`[vídeo] demora tratada após ${stallMs} ms com mensagem e nova tentativa`)
  videoFault = null
  await page.getByRole('button', { name: 'Tentar novamente' }).click()
  await waitVideoReady()
  await closePreview()

  // Rede lenta: primeiro quadro chega antes do download integral.
  videoFault = null
  videoDelayMs = 300
  sent = 0
  ranges = 0
  const slowStart = Date.now()
  await openVideo()
  await waitVideoReady()
  const slowFirstMs = Date.now() - slowStart
  console.log(
    `[vídeo] rede lenta (300 ms por bloco): primeiro quadro em ${slowFirstMs} ms, ${sent} de ${video.length} bytes, ${ranges} range(s)`,
  )
  check(
    sent < video.length,
    'na rede lenta o vídeo ainda deveria abrir antes de baixar tudo',
  )
  check(slowFirstMs >= 250, 'o atraso simulado da rede lenta deveria aparecer na medição')
  await closePreview()
  videoDelayMs = 25
  await page.getByText('notas.md').last().click()
  await page.getByText('# Notas').waitFor({ timeout: 10000 })
  await page.getByRole('button', { name: 'Fechar' }).last().click()

  check(await page.getByTestId('tree-file-dados-notas.md').count()===0,'Arquivos sem árvore lateral')
  await page.getByRole('button',{name:'Escolher pasta'}).click()
  await page.getByTestId('tree-file-dados-notas.md').click()
  await page.getByText('# Notas').waitFor({ timeout: 10000 })
  await page.getByRole('button', { name: 'Fechar' }).last().click()

  await page.getByText('notas.md').last().click({ button: 'right' })
  await page.getByText('Visualizar', { exact: true }).waitFor({ timeout: 5000 })
  await page.keyboard.press('Escape')

  check(
    (await page.getByPlaceholder('Buscar arquivos por nome…').count()) === 0 &&
      (await page.getByPlaceholder('Buscar arquivos', { exact: true }).count()) === 0,
    'Arquivos não deveria ter input de busca local; a busca global do topo atende',
  )

  // PDF e Word abrem dentro do modal do Cais, sem mandar para outro app.
  await page.getByTestId('files-list').getByText('Roteiro.pdf', { exact: true }).click()
  await page.getByTestId('pdf-embed-frame').waitFor({ timeout: 10000 })
  check(
    (await page.locator('[data-testid="pdf-embed-frame"] iframe').count()) === 1,
    'o PDF deveria ser exibido embutido no modal do Cais',
  )
  await page.getByRole('button', { name: 'Fechar' }).last().click()
  await page.getByTestId('files-list').getByText('documento.docx', { exact: true }).click()
  await page.getByText(/Olá Word do Cais/).first().waitFor({ timeout: 10000 })
  check(
    (await page.getByRole('button', { name: 'Abrir no aparelho' }).count()) === 0,
    'o documento do Word deveria abrir no visualizador do Cais sem abrir app externo',
  )
  await page.getByRole('button', { name: 'Fechar' }).last().click()

  // Extrair ZIP.
  await page.getByTestId('files-list').getByText('arquivo.zip', { exact: true }).click({ button: 'right' })
  await page.getByText('Extrair ZIP', { exact: true }).click()
  await page.getByText(/ZIP extraído em arquivo/).waitFor({ timeout: 10000 })
  check(
    extractActions.length === 1 && extractActions[0].path === 'arquivo.zip',
    'Extrair ZIP deveria chamar o endpoint de extração com o arquivo selecionado',
  )

  // Copiar e colar em outra pasta.
  await page.getByTestId('files-list').getByText('notas.md', { exact: true }).click({ button: 'right' })
  await page.getByText('Copiar', { exact: true }).click()
  await page.getByText('Item copiado. Abra a pasta de destino e use Colar.').waitFor({ timeout: 5000 })
  await page.getByTestId('files-list').getByText('Projetos', { exact: true }).click()
  await page.getByText('projeto-000.txt', { exact: true }).waitFor({ timeout: 10000 })
  await page.getByRole('button', { name: 'Colar', exact: true }).click()
  await page.getByText('Item colado.').waitFor({ timeout: 10000 })
  check(
    copyActions.length === 1 &&
      copyActions[0].path === 'notas.md' &&
      copyActions[0].target_root === 'dados' &&
      copyActions[0].target_path === 'Projetos/notas.md',
    `Copiar e Colar deveria copiar o item para a pasta atual: ${JSON.stringify(copyActions)}`,
  )
  await page.getByRole('button',{name:'Voltar à pasta anterior'}).click()
  await page.getByTestId('files-list').getByText('notas.md', { exact: true }).waitFor({ timeout: 10000 })

  const previousViewport = page.viewportSize()
  for(const width of [360,1280]){
    await page.setViewportSize({width,height:width===360?800:900})
    await page.waitForTimeout(350)
    await snap(page,'volta-'+width+'.png')
  }
  await page.setViewportSize(previousViewport)
  // Mover para… usa navegador de pastas, sem input de caminho.
  await page.getByTestId('files-list').getByText('foto.png', { exact: true }).click({ button: 'right' })
  await page.getByText('Mover para…', { exact: true }).click()
  await page.getByTestId('folder-picker').waitFor({ timeout: 5000 })
  check(
    (await page.getByTestId('folder-picker').locator('input').count()) === 0 &&
      (await page.getByPlaceholder('vazio = raiz').count()) === 0,
    'Mover para… não deveria pedir input de pasta de destino',
  )
  await page.getByTestId('folder-picker-current').getByText(/dados/).waitFor({ timeout: 5000 })
  await page.getByTestId('folder-picker-row-Projetos').click()
  await page.getByTestId('folder-picker-current').getByText(/Projetos/).waitFor({ timeout: 5000 })
  await page.getByRole('button', { name: 'Mover para esta pasta', exact: true }).click()
  await page.getByText('Item movido.').waitFor({ timeout: 10000 })
  check(
    moveActions.length === 1 &&
      moveActions[0].path === 'foto.png' &&
      moveActions[0].target_path === 'Projetos/foto.png',
    `Mover para… deveria mover para a pasta navegada: ${JSON.stringify(moveActions)}`,
  )

  await page.getByRole('button', { name: 'Lixeira', exact: true }).click()
  await page.getByText('old/arquivo.txt').waitFor({ timeout: 10000 })
  check(
    (await page.getByText('Itens recuperáveis até a data de expiração').count()) === 0 &&
      (await page.getByText('Conflito ao restaurar', { exact: true }).count()) === 0 &&
      (await page.getByRole('button', { name: 'Esvaziar tudo', exact: true }).count()) === 1 &&
      (await page.getByRole('button', { name: /^Restaurar / }).count()) === 2,
    'a Lixeira deveria ter um Restaurar por linha e Esvaziar tudo, sem Select de conflito nem título repetido',
  )
  const trashRow = page.getByTestId('trash-item-trash-1')
  const trashRestoreMetrics = await controlMetrics(
    trashRow.getByRole('button', { name: 'Restaurar arquivo.txt' }),
  )
  check(
    Boolean(
      trashRestoreMetrics &&
        Math.abs(trashRestoreMetrics.height - controlHeight) <= 1 &&
        Math.abs(trashRestoreMetrics.radius - controlRadius) <= 1,
    ),
    `o botão Restaurar da linha da Lixeira deveria ter o tamanho do card de navegação: ${JSON.stringify(trashRestoreMetrics)}`,
  )
  await page.getByRole('button', { name: 'Restaurar arquivo.txt' }).click()
  await trashRow.waitFor({ state: 'detached', timeout: 10000 })
  await page.getByTestId('trash-item-trash-home').waitFor({ timeout: 10000 })
  check(
    restoreRequests.length === 1 &&
      restoreRequests[0].id === 'trash-1' &&
      restoreRequests[0].on_conflict === 'refuse',
    `Restaurar na Lixeira deveria chamar a API com política refuse: ${JSON.stringify(restoreRequests)}`,
  )
  check(
    (await page.getByText('Conflito ao restaurar', { exact: true }).count()) === 0 &&
      (await page.getByRole('button', { name: 'Esvaziar tudo', exact: true }).count()) === 1,
    'a Lixeira deveria manter somente Restaurar por linha e Esvaziar tudo',
  )
  await page.getByRole('button', { name: 'Arquivos', exact: true }).click()
  await page.getByText('notas.md').first().waitFor({ timeout: 10000 })

  // Menu de contexto: clique direito perto do item, toque longo com o ponteiro
  // e coordenadas extremas ficam sempre dentro da tela e perto do ponto.
  const contextItem = page.getByTestId('files-item-notas.md')
  const contextItemBox = await contextItem.boundingBox()
  await contextItem.click({ button: 'right' })
  await page.getByTestId('files-context-menu').waitFor({ timeout: 5000 })
  await page.waitForTimeout(60)
  const contextMenuBox = await page.getByTestId('files-context-menu').boundingBox()
  const contextClickX = contextItemBox.x + contextItemBox.width / 2
  const contextClickY = contextItemBox.y + contextItemBox.height / 2
  check(
    Boolean(
      contextItemBox &&
        contextMenuBox &&
        contextMenuBox.x >= 7 &&
        contextMenuBox.y >= 7 &&
        contextMenuBox.x + contextMenuBox.width <= 1281 &&
        contextMenuBox.y + contextMenuBox.height <= 901 &&
        Math.abs(contextMenuBox.x - Math.min(contextClickX, 1280 - contextMenuBox.width - 8)) <= 3 &&
        Math.abs(contextMenuBox.y - Math.min(contextClickY, 900 - contextMenuBox.height - 8)) <= 3,
    ),
    `o menu de contexto do clique direito deveria abrir no ponto do clique: ${JSON.stringify({ contextItemBox, contextMenuBox })}`,
  )
  await page.keyboard.press('Escape')
  await page.getByTestId('files-context-menu').waitFor({ state: 'detached', timeout: 5000 })
  await page.mouse.move(contextItemBox.x + 40, contextItemBox.y + contextItemBox.height / 2)
  await page.mouse.down()
  await page.waitForTimeout(650)
  await page.mouse.up()
  await page.getByTestId('files-context-menu').waitFor({ timeout: 5000 })
  await page.waitForTimeout(60)
  const longPressBox = await page.getByTestId('files-context-menu').boundingBox()
  const pressX = contextItemBox.x + 40
  const pressY = contextItemBox.y + contextItemBox.height / 2
  check(
    Boolean(
      longPressBox &&
        longPressBox.x >= 7 &&
        longPressBox.y >= 7 &&
        longPressBox.x + longPressBox.width <= 1281 &&
        longPressBox.y + longPressBox.height <= 901 &&
        Math.abs(longPressBox.x - Math.min(pressX, 1280 - longPressBox.width - 8)) <= 3 &&
        Math.abs(longPressBox.y - Math.min(pressY, 900 - longPressBox.height - 8)) <= 3,
    ),
    `o menu de contexto do toque longo deveria abrir no ponto do ponteiro: ${JSON.stringify({ contextItemBox, longPressBox })}`,
  )
  await page.keyboard.press('Escape')
  await page.getByTestId('files-context-menu').waitFor({ state: 'detached', timeout: 5000 })
  await contextItem.evaluate((element) => {
    element.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: window.innerWidth - 8,
        clientY: window.innerHeight - 6,
        button: 2,
      }),
    )
  })
  await page.getByTestId('files-context-menu').waitFor({ timeout: 5000 })
  await page.waitForTimeout(60)
  const clampedMenuBox = await page.getByTestId('files-context-menu').boundingBox()
  check(
    Boolean(
      clampedMenuBox &&
        clampedMenuBox.x >= 7 &&
        clampedMenuBox.y >= 7 &&
        clampedMenuBox.x + clampedMenuBox.width <= 1281 &&
        clampedMenuBox.y + clampedMenuBox.height <= 901 &&
        clampedMenuBox.x >= 1000 &&
        clampedMenuBox.y > 400,
    ),
    `o menu de contexto deveria ser limitado para caber dentro da tela perto da borda: ${JSON.stringify(clampedMenuBox)}`,
  )
  await page.keyboard.press('Escape')
  await page.getByTestId('files-context-menu').waitFor({ state: 'detached', timeout: 5000 })

  // Seleção múltipla: entra pelo menu, seleciona, seleciona todos,
  // copia/cola, move e apaga em lote; falhas e cancelamento mantêm coerência.
  await page.getByTestId('files-item-foto.png').click({ button: 'right' })
  await page.getByText('Selecionar', { exact: true }).click()
  await page.getByTestId('files-selection-count').waitFor({ timeout: 5000 })
  check(
    (await page.getByTestId('files-selection-count').innerText()).trim() === '1 selecionado',
    'Selecionar no menu de contexto deveria entrar no modo de seleção com o item marcado',
  )
  await page.getByRole('button', { name: 'Cancelar seleção' }).click()
  await page.getByRole('button', { name: 'Selecionar itens' }).click()
  await page.getByTestId('files-selection-count').waitFor({ timeout: 5000 })
  const selectionToolbarBox = await page.getByTestId('files-toolbar').boundingBox()
  const selectionCountBox = await page.getByTestId('files-selection-count').boundingBox()
  const selectAllDesktopBox = await page.getByTestId('files-select-all').boundingBox()
  check(
    (await page.getByRole('checkbox', { name: 'Selecionar todos (8)' }).count()) === 1 &&
      (await page
        .getByTestId('files-select-all')
        .getByText('Selecionar todos', { exact: true })
        .count()) === 1 &&
      (await page.getByText('Selecionar todos (8)', { exact: true }).count()) === 0 &&
      Boolean(
        selectionToolbarBox &&
          selectionCountBox &&
          selectAllDesktopBox &&
          selectAllDesktopBox.x >= selectionToolbarBox.x - 1 &&
          selectAllDesktopBox.y >= selectionToolbarBox.y - 1 &&
          selectAllDesktopBox.y + selectAllDesktopBox.height <=
            selectionToolbarBox.y + selectionToolbarBox.height + 1 &&
          Math.abs(
            selectAllDesktopBox.y +
              selectAllDesktopBox.height / 2 -
              (selectionCountBox.y + selectionCountBox.height / 2),
          ) <= 2,
      ),
    'Selecionar todos deveria ficar na barra de seleção, ao lado do contador, com o rótulo visível no desktop',
  )
  await page.getByTestId('files-select-all').click()
  check(
    (await page.getByTestId('files-selection-count').innerText()).trim() === '8 selecionados',
    'Selecionar todos deveria marcar todos os itens carregados',
  )
  await page.getByTestId('files-select-all').click()
  check(
    (await page.getByTestId('files-selection-count').innerText()).trim() === '0 selecionados',
    'Selecionar todos novamente deveria desmarcar todos',
  )
  await page.keyboard.press('Escape')
  check(
    (await page.getByRole('button', { name: 'Selecionar itens' }).count()) === 1 &&
      (await page.getByTestId('files-selection-count').count()) === 0,
    'Escape deveria cancelar o modo de seleção',
  )
  await page.getByRole('button', { name: 'Selecionar itens' }).click()
  await page.getByTestId('files-item-notas.md').click()
  await page.getByTestId('files-item-Roteiro.pdf').click()
  check(
    (await page.getByTestId('files-selection-count').innerText()).trim() === '2 selecionados' &&
      (await page.getByRole('button', { name: 'Baixar' }).count()) === 0,
    'na seleção múltipla, clicar nos itens deveria marcar sem abrir a prévia',
  )
  check(await page.getByText(/Favoritar/).count()===0,'não deve existir ação de favorito')
  await page.getByRole('button',{name:'Cancelar seleção'}).click()

  const copyBeforeBatch = copyActions.length
  await page.getByRole('button', { name: 'Selecionar itens' }).click()
  await page.getByTestId('files-item-notas.md').click()
  await page.getByTestId('files-item-arquivo.zip').click()
  await page.getByRole('button', { name: 'Copiar selecionados' }).click()
  await page.getByText('2 itens copiados. Abra a pasta de destino e use Colar.').waitFor({ timeout: 5000 })
  await page.getByTestId('files-item-Projetos').click()
  await page.getByText('projeto-000.txt', { exact: true }).waitFor({ timeout: 10000 })
  await page.getByRole('button', { name: 'Colar (2)', exact: true }).click()
  await page.getByText('2 itens colados.').waitFor({ timeout: 10000 })
  check(
    copyActions.length === copyBeforeBatch + 2 &&
      copyActions.slice(copyBeforeBatch).some((item) => item.path === 'notas.md' && item.target_path === 'Projetos/notas.md') &&
      copyActions.slice(copyBeforeBatch).some((item) => item.path === 'arquivo.zip' && item.target_path === 'Projetos/arquivo.zip'),
    `Copiar selecionados e Colar deveria copiar os dois itens: ${JSON.stringify(copyActions.slice(copyBeforeBatch))}`,
  )
  await page.getByRole('button',{name:'Voltar à pasta anterior'}).click()
  await page.getByTestId('files-item-notas.md').waitFor({ timeout: 10000 })

  const moveBeforeBatch = moveActions.length
  await page.getByRole('button', { name: 'Selecionar itens' }).click()
  await page.getByTestId('files-item-foto.png').click()
  await page.getByTestId('files-item-documento.docx').click()
  await page.getByRole('button', { name: 'Mover selecionados' }).click()
  await page.getByTestId('folder-picker').waitFor({ timeout: 5000 })
  await page.getByTestId('folder-picker-row-Projetos').click()
  await page.getByRole('button', { name: 'Mover para esta pasta', exact: true }).click()
  await page.getByText('2 itens movidos.').waitFor({ timeout: 10000 })
  check(
    moveActions.length === moveBeforeBatch + 2 &&
      moveActions.slice(moveBeforeBatch).some((item) => item.path === 'foto.png' && item.target_path === 'Projetos/foto.png') &&
      moveActions.slice(moveBeforeBatch).some((item) => item.path === 'documento.docx' && item.target_path === 'Projetos/documento.docx'),
    `Mover selecionados deveria mover os dois itens para a pasta escolhida: ${JSON.stringify(moveActions.slice(moveBeforeBatch))}`,
  )

  const deleteBeforeBatch = deleteActions.length
  await page.getByRole('button', { name: 'Selecionar itens' }).click()
  await page.getByTestId('files-item-Roteiro.pdf').click()
  await page.getByTestId('files-item-arquivo.zip').click()
  await page.getByRole('button', { name: 'Apagar selecionados' }).click()
  await page.getByText('Mover para a lixeira', { exact: true }).waitFor({ timeout: 5000 })
  check(
    (await page.getByText(/2 itens vão para a lixeira/).count()) === 1,
    'a confirmação de apagar em lote deveria informar a quantidade de itens',
  )
  await page.getByRole('button', { name: 'Mover para lixeira', exact: true }).click()
  await page.getByText('2 itens movidos para a lixeira.').waitFor({ timeout: 10000 })
  check(
    deleteActions.length === deleteBeforeBatch + 2 &&
      deleteActions.slice(deleteBeforeBatch).some((item) => item.path === 'Roteiro.pdf') &&
      deleteActions.slice(deleteBeforeBatch).some((item) => item.path === 'arquivo.zip') &&
      (await page.getByRole('button', { name: 'Selecionar itens' }).count()) === 1,
    `Apagar selecionados deveria chamar o delete para os dois itens e sair da seleção: ${JSON.stringify(deleteActions.slice(deleteBeforeBatch))}`,
  )

  // Falha parcial: o item que falhou continua selecionado e o erro aparece.
  failDeletePath = 'Filme.webm'
  simulatedDeleteFailure = true
  await page.getByRole('button', { name: 'Selecionar itens' }).click()
  await page.getByTestId('files-item-Filme.webm').click()
  await page.getByTestId('files-item-foto.png').click()
  await page.getByRole('button', { name: 'Apagar selecionados' }).click()
  await page.getByRole('button', { name: 'Mover para lixeira', exact: true }).click()
  await page.getByText(/1 item não foi movido para a lixeira/).waitFor({ timeout: 10000 })
  check(
    (await page.getByText(/1 item não foi movido para a lixeira/).count()) === 1 &&
      (await page.getByTestId('files-selection-count').innerText()).trim() === '1 selecionado',
    'falha parcial no apagar em lote deveria manter o item falho selecionado e mostrar o erro',
  )
  await page.getByRole('button', { name: 'Cancelar', exact: true }).click()
  await page.getByRole('button', { name: 'Cancelar seleção' }).click()
  await page.getByRole('button', { name: 'Ver em lista' }).click()
  await page.getByRole('button', { name: 'Selecionar itens' }).click()
  await page.getByTestId('files-item-notas.md').click()
  check(
    (await page.getByTestId('files-selection-count').innerText()).trim() === '1 selecionado' &&
      (await page.getByTestId('files-item-notas.md').getAttribute('aria-checked')) === 'true' &&
      (await page.getByRole('button', { name: 'Baixar' }).count()) === 0,
    'na visão em lista, clicar no item em modo de seleção deveria marcar sem abrir a prévia',
  )
  const listToolbarBox = await page.getByTestId('files-toolbar').boundingBox()
  const listCountBox = await page.getByTestId('files-selection-count').boundingBox()
  const selectAllListBox = await page.getByTestId('files-select-all').boundingBox()
  const listHeadSelectAll = await page
    .getByTestId('files-table-head')
    .getByTestId('files-select-all')
    .count()
  check(
    listHeadSelectAll === 0 &&
      Boolean(
        listToolbarBox &&
          listCountBox &&
          selectAllListBox &&
          selectAllListBox.y >= listToolbarBox.y - 1 &&
          selectAllListBox.y + selectAllListBox.height <=
            listToolbarBox.y + listToolbarBox.height + 1 &&
          Math.abs(
            selectAllListBox.y +
              selectAllListBox.height / 2 -
              (listCountBox.y + listCountBox.height / 2),
          ) <= 2,
      ),
    `no desktop em lista, Selecionar todos deveria ficar na barra de seleção com o contador, não no cabeçalho da tabela: ${JSON.stringify({ listToolbarBox, listCountBox, selectAllListBox, listHeadSelectAll })}`,
  )
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Ver em grade' }).click()

  await page.getByRole('button', { name: 'Perfil', exact: true }).click()
  await page.getByText('Usuários', { exact: true }).waitFor({ timeout: 10000 })
  await page.getByText('Atualizações', { exact: true }).waitFor({ timeout: 10000 })
  check(
    (await page.getByText('Cloudflare Access', { exact: true }).count()) === 0 &&
      (await page.getByText(/O Cais não guarda token do Access no navegador/).count()) === 0 &&
      (await page.getByRole('button', { name: 'Configurar token' }).count()) === 0 &&
      (await page.getByPlaceholder('CF-Access-Client-Id: ...').count()) === 0,
    'o Perfil web não deveria exibir explicações nem campo do Cloudflare Access',
  )
  const cloudflareStorageKeys = await page.evaluate(() =>
    Object.keys(window.localStorage).filter((key) => /cloudflare/i.test(key)),
  )
  check(
    cloudflareStorageKeys.length === 0,
    'o navegador não deveria guardar token do Cloudflare no localStorage',
  )
  await page.getByText('/srv/dados').waitFor({ timeout: 10000 })
  await page.getByText('maria', { exact: true }).waitFor({ timeout: 10000 })
  check(
    (await page.getByText('Aparência', { exact: true }).count()) === 1 &&
      (await page.getByText('Imagem de fundo', { exact: true }).count()) === 1 &&
      (await page.getByText('Este aparelho', { exact: true }).count()) === 0 &&
      (await page.getByRole('button', { name: 'Sair deste aparelho' }).count()) === 0,
    'o Perfil deveria ter Aparência/fundo e não ter mais a seção Este aparelho',
  )
  const [sairPerfilBox, aparenciaBox] = await Promise.all([
    page.getByRole('button', { name: 'Sair', exact: true }).boundingBox(),
    page.getByText('Aparência', { exact: true }).boundingBox(),
  ])
  check(
    Boolean(sairPerfilBox && aparenciaBox && sairPerfilBox.y < aparenciaBox.y),
    'o botão Sair deveria ficar junto ao card de perfil, antes de Aparência',
  )
  const profileCard = page.getByTestId('profile-card')
  const [profileCardBox, renameProfileBox, sairIconBox, profileCardText] = await Promise.all([
    profileCard.boundingBox(),
    page.getByRole('button', { name: 'Renomear', exact: true }).boundingBox(),
    page.getByRole('button', { name: 'Sair', exact: true }).boundingBox(),
    profileCard.innerText(),
  ])
  check(
    Boolean(
      profileCardBox &&
        renameProfileBox &&
        sairIconBox &&
        profileCardBox.height <= 96 &&
        !profileCardText.includes('Renomear') &&
        !profileCardText.includes('Sair') &&
        renameProfileBox.x < sairIconBox.x &&
        Math.abs(
          renameProfileBox.y +
            renameProfileBox.height / 2 -
            (sairIconBox.y + sairIconBox.height / 2),
        ) <= 1 &&
        Math.abs(
          sairIconBox.y +
            sairIconBox.height / 2 -
            (profileCardBox.y + profileCardBox.height / 2),
        ) <= 2,
    ),
    `no desktop, o card de Perfil deveria ter ações só de ícone alinhadas e compactas: ${JSON.stringify({ profileCardBox, renameProfileBox, sairIconBox, profileCardText })}`,
  )
  const profileControlBoxes = await Promise.all([
    controlMetrics(page.getByRole('button', { name: 'Renomear', exact: true })),
    controlMetrics(page.getByRole('button', { name: 'Sair', exact: true })),
    controlMetrics(page.getByRole('button', { name: 'Escolher Imagem' })),
    controlMetrics(page.getByPlaceholder('Ex.: Sistema')),
    controlMetrics(page.getByPlaceholder('/ ou /home/usuario/Documentos')),
  ])
  check(
    profileControlBoxes.every(
      (box) =>
        box &&
        Math.abs(box.height - controlHeight) <= 1 &&
        Math.abs(box.radius - controlRadius) <= 1,
    ),
    `botões, inputs e pickers do Perfil deveriam ter o tamanho do card de navegação (${controlHeight} px / raio ${controlRadius}): ${JSON.stringify(profileControlBoxes)}`,
  )
  await page.getByRole('button', { name: 'Sair', exact: true }).click()
  await page.getByText('Sair da conta?', { exact: true }).waitFor({ timeout: 5000 })
  await page.getByRole('button', { name: 'Cancelar', exact: true }).click()
  await page.getByText('Usuários', { exact: true }).waitFor({ timeout: 5000 })
  check(
    (await page.getByText(/O Cais é um navegador de arquivos self-hosted/).count()) === 0 &&
      (await page.getByText(/Um mesmo usuário pode entrar em vários aparelhos/).count()) === 0 &&
      (await page.getByText(/Com push ativo, o aparelho é avisado/).count()) === 0 &&
      (await page.getByText(/No Android, o envio roda em um serviço/).count()) === 0 &&
      (await page.getByText(/A atualização é automática/).count()) === 0,
    'Perfil não deveria exibir os textos informativos de configuração',
  )
  check(
    (await page.getByText('Notificações', { exact: true }).count()) === 0 &&
      (await page.getByRole('button', { name: 'Ativar notificações' }).count()) === 0,
    'o Perfil não deveria ter o card de Notificações',
  )
  check(
    (await page.getByText('Versão atual', { exact: true }).count()) === 1 &&
      (await page.getByText('0.1.6', { exact: true }).count()) === 1 &&
      (await page.getByText('Situação', { exact: true }).count()) === 0 &&
      (await page.getByText('Versão disponível', { exact: true }).count()) === 0 &&
      (await page.getByText('Última checagem', { exact: true }).count()) === 0 &&
      (await page.getByText('Última aplicação', { exact: true }).count()) === 0,
    'o card de Atualizações deveria mostrar apenas a versão atual',
  )
  await page.getByText('2 aparelhos · Meu celular, Tablet').waitFor({ timeout: 10000 })
  await page.getByRole('button', { name: 'Renomear', exact: true }).click()
  await page.getByText('Nome do aparelho', { exact: true }).waitFor({ timeout: 5000 })
  await page.getByPlaceholder('Ex.: Notebook do trabalho').fill('Notebook da sala')
  await page.getByRole('button', { name: 'Salvar nome' }).click()
  await page.getByText('Notebook da sala', { exact: true }).first().waitFor({ timeout: 10000 })
  check(
    devices[0].name === 'Notebook da sala',
    'o novo nome do aparelho deveria ser salvo pelo Perfil no servidor',
  )

  await page.getByRole('button', { name: 'Novo usuário' }).click()
  await page.getByPlaceholder('Ex.: maria').fill('carlos')
  await page.getByPlaceholder('Mínimo de 12 caracteres').fill('senha-do-carlos-123')
  await page.getByPlaceholder('Repita a senha').fill('senha-do-carlos-123')
  await page.getByRole('button', { name: 'Criar usuário' }).click()
  await page.getByText('Usuário carlos criado.').waitFor({ timeout: 10000 })
  await page.getByText('carlos', { exact: true }).waitFor({ timeout: 10000 })
  check(users.some((user) => user.username === 'carlos'), 'o usuário criado deveria existir')
  check(
    users.find((user) => user.username === 'carlos').role === 'user',
    'conta nova deveria ser comum',
  )

  await page.getByRole('button', { name: 'Alterar senha' }).last().click()
  await page.getByText('Alterar senha de carlos', { exact: true }).waitFor({ timeout: 5000 })
  await page.getByPlaceholder('Nova senha (mínimo 12)').fill('nova-senha-carlos-123')
  await page.getByPlaceholder('Repita a nova senha').fill('nova-senha-carlos-123')
  await page.getByRole('button', { name: 'Salvar senha' }).click()
  await page.getByText('Senha de carlos alterada.').waitFor({ timeout: 10000 })
  check(
    userPasswords.carlos === 'nova-senha-carlos-123',
    'a nova senha do usuário deveria ser salva',
  )

  await page.getByRole('button', { name: 'Excluir', exact: true }).last().click()
  await page.getByText('Excluir usuário?', { exact: true }).waitFor({ timeout: 5000 })
  await page.getByRole('button', { name: 'Excluir usuário' }).click()
  await page.getByText('Usuário carlos excluído.').waitFor({ timeout: 10000 })
  check(!users.some((user) => user.username === 'carlos'), 'o usuário excluído deveria sair da lista')

  await page.getByText('Imagem padrão Nuvem', { exact: true }).waitFor({ timeout: 5000 })
  await checkThemeIsAlwaysLight(page, 'desktop perfil')
  const [wallpaperChooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: 'Escolher imagem', exact: true }).click(),
  ])
  await wallpaperChooser.setFiles({
    name: 'fundo-teste.png',
    mimeType: 'image/png',
    buffer: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    ),
  })
  await page.getByText('Imagem personalizada', { exact: true }).waitFor({ timeout: 10000 })
  check(
    await page.evaluate(() => Boolean(localStorage.getItem('cais.wallpaper.v1')?.startsWith('data:image/'))),
    'a imagem de fundo escolhida deveria ser salva localmente',
  )
  const backgroundUsesCustom = await page
    .waitForFunction(
      () =>
        Boolean(
          document
            .querySelector('[data-testid="app-background"]')
            ?.outerHTML.includes('data:image/'),
        ),
      null,
      { timeout: 5000 },
    )
    .then(() => true)
    .catch(() => false)
  check(
    backgroundUsesCustom,
    'o fundo do app deveria usar a imagem escolhida',
  )
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.getByTestId('photos-screen').waitFor({ timeout: 15000 })
  check(
    await page.evaluate(() => Boolean(localStorage.getItem('cais.wallpaper.v1')?.startsWith('data:image/'))),
    'a imagem de fundo deveria continuar salva depois de recarregar o app',
  )
  await page.getByRole('button', { name: 'Perfil', exact: true }).click()
  await page.getByText('Usuários', { exact: true }).waitFor({ timeout: 10000 })
  await page.getByText('Imagem personalizada', { exact: true }).waitFor({ timeout: 10000 })
  await page.getByRole('button', { name: 'Usar padrão', exact: true }).click()
  await page.getByText('Imagem padrão Nuvem', { exact: true }).waitFor({ timeout: 10000 })
  check(
    await page.evaluate(() => localStorage.getItem('cais.wallpaper.v1') === null),
    'usar padrão deveria remover a imagem personalizada salva',
  )

  await page.getByRole('tab', { name: 'Transferências' }).click()
  await page.getByText('Histórico', { exact: true }).waitFor({ timeout: 10000 })
  await page.getByTestId("transfer-card").waitFor({ timeout: 10000 })
  check(
    (await page.getByTestId('send-current-device').count()) === 0 &&
      (await page.getByRole('button', { name: /Alterar nome do aparelho/ }).count()) === 0 &&
      (await page.getByText(/Este aparelho ·/).count()) === 0,
    'Transferir não deveria mostrar o aparelho atual nem a edição de nome',
  )
  check(
    (await page.getByRole('button', { name: 'Novo envio' }).count()) === 1,
    'a tela de envio deveria ter o cartão Transferir com Novo envio',
  )
  check(
    (await page.getByText('Transferências', { exact: true }).count()) === 1,
    'Transferir não deveria repetir o título no conteúdo',
  )
  check(
    (await page.getByText('Enviar', { exact: true }).count()) === 0,
    'a seção Enviar não deveria ser um segundo header',
  )
  check(
    (await page.getByText('Aparelhos', { exact: true }).count()) === 0,
    'o painel Aparelhos deveria ter saído da tela',
  )
  check(
    (await page.getByPlaceholder('Filtrar arquivos').count()) === 0,
    'a barra lateral do Transferir não deveria ter o campo Filtrar arquivos',
  )
  await page.getByTestId('tree-file-dados-notas.md').waitFor({ timeout: 5000 })
  check(
    (await page.getByTestId('tree-file-dados-notas.md').count()) === 1,
    'a barra lateral do Transferir deveria listar arquivos para arrastar',
  )
  async function checkTransferCard(page) {
    const card = page.getByTestId('transfer-card')
    const send = card.getByTestId('send-panel-card')
    const history = card.getByTestId('transfer-history-column')
    const [submit, timeline, surface] = await Promise.all([
      send.boundingBox(), history.boundingBox(), card.boundingBox(),
    ])
    check(await card.count() === 1 && submit && timeline && surface &&
      timeline.y >= submit.y + submit.height && Math.abs(submit.x - timeline.x) <= 1 &&
      timeline.x + timeline.width <= surface.x + surface.width,
      'envio e histórico devem estar alinhados no mesmo cartão')
    for (const section of [send, history]) {
      check(await section.evaluate((node) => getComputedStyle(node).backgroundColor) === 'rgba(0, 0, 0, 0)',
        'nenhuma seção de Transferir deve ter cartão próprio')
    }
  }
  await checkTransferCard(page)
  await snap(page, `78-transferir-${page.viewportSize().width}.png`)
  check(
    (await page.getByText('Envios recentes', { exact: true }).count()) === 0 &&
      (await page.getByText('Recebidos', { exact: true }).count()) === 0 &&
      (await page.getByText('Histórico no servidor', { exact: true }).count()) === 0 &&
      (await page.getByText('Envio em andamento', { exact: true }).count()) === 0 &&
      (await page.getByText('Histórico', { exact: true }).count()) === 1,
    'a tela Transferir deveria omitir os títulos redundantes',
  )
  await page.getByRole('button', { name: 'Para qual conta enviar?' }).waitFor({ timeout: 10000 })
  check(
    (await page.getByText('maria · Meu celular').count()) === 0 &&
      (await page.getByText('maria · Tablet').count()) === 0,
    'o envio deveria ser por conta, não listar aparelhos separadamente',
  )
  const transferSelectBox = await controlMetrics(
    page.getByRole('button', { name: 'Para qual conta enviar?' }),
  )
  check(
    Math.abs(transferSelectBox.height - controlHeight) <= 1 &&
      Math.abs(transferSelectBox.radius - controlRadius) <= 1,
    `o select de aparelho no Transferir deveria ter o tamanho do card de navegação (${controlHeight} px / raio ${controlRadius}): ${JSON.stringify(transferSelectBox)}`,
  )
  await page.getByRole('button', { name: 'Para qual conta enviar?' }).click()
  await page.getByRole('radio', { name: 'maria', exact: true }).waitFor({ timeout: 5000 })
  check(
    (await page.getByRole('radio', { name: 'admin (você)', exact: true }).count()) === 1 &&
      (await page.getByRole('radio', { name: 'maria', exact: true }).count()) === 1,
    'o select deveria listar as contas, incluindo a própria conta (você)',
  )
  await page.getByRole('radio', { name: 'maria', exact: true }).click()
  await page.getByText('Nenhuma transferência ainda').waitFor({ timeout: 10000 })

  const [transferChooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: 'Novo envio' }).click(),
  ])
  await transferChooser.setFiles({
    name: 'relatorio.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('conteudo de teste'),
  })
  await page.getByText('relatorio.txt').first().waitFor({ timeout: 10000 })
  await page.getByRole('button', { name: 'Enviar para maria' }).click()
  await page.getByRole('img', { name: 'Enviado', exact: true }).first().waitFor({ timeout: 10000 })
  check(
    transfers.length === 1 && transfers[0].status === 'ready' && transfers[0].offset === 17,
    'o servidor mock deveria ter recebido a transferência completa',
  )
  check(
    transfers[0].target_name === 'maria' && transfers[0].target_user_id === 2,
    'o destino da transferência deveria ser a conta (user id)',
  )
  check(
    Buffer.concat(uploadChunks).toString('utf8') === 'conteudo de teste',
    'os blocos enviados pelo navegador deveriam ter o conteúdo do arquivo',
  )

  failNextUpload = true
  const [retryChooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: 'Novo envio' }).click(),
  ])
  await retryChooser.setFiles({
    name: 'reenviar.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('tentar de novo'),
  })
  await page.getByText('reenviar.txt').first().waitFor({ timeout: 10000 })
  await page.getByRole('button', { name: 'Enviar para maria' }).click()
  await page.getByText('Falhou', { exact: true }).first().waitFor({ timeout: 10000 })
  await page.getByText(/falha simulada no envio/).first().waitFor({ timeout: 5000 })
  check(
    (await page.getByText(/falha simulada no envio/).count()) > 0,
    'o histórico deveria mostrar o erro do envio que falhou',
  )
  await page.getByRole('button', { name: 'Tentar' }).click()
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (transfers.some((item) => item.file_name === 'reenviar.txt' && item.status === 'ready')) break
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  check(
    transfers.some((item) => item.file_name === 'reenviar.txt' && item.status === 'ready'),
    'o envio retentado deveria concluir no servidor',
  )
  await page.getByRole('img', { name: 'Enviado', exact: true }).first().waitFor({ timeout: 10000 })

  // O bloco lento em voo recebe 409 do mock por chegar após o cancelamento;
  // esse conflito é esperado pelo teste.
  expectCancelConflict = true
  slowUpload = true
  const [cancelChooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: 'Novo envio' }).click(),
  ])
  await cancelChooser.setFiles({
    name: 'cancelar.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('cancelar este envio'),
  })
  await page.getByText('cancelar.txt').first().waitFor({ timeout: 10000 })
  await page.getByRole('button', { name: 'Enviar para maria' }).click()
  await page.getByRole('button', { name: 'Cancelar' }).waitFor({ timeout: 10000 })
  await page.getByRole('button', { name: 'Cancelar' }).click()
  await page.getByText('Cancelado', { exact: true }).first().waitFor({ timeout: 10000 })
  check(
    transfers.some((item) => item.file_name === 'cancelar.txt' && item.status === 'canceled'),
    'o cancelamento deveria marcar a transferência como cancelada no servidor',
  )
  await page.waitForTimeout(1200)
  expectCancelConflict = false

  await page.getByTestId('tree-file-dados-notas.md').dragTo(page.getByTestId('transfer-drop-zone'))
  await page.getByRole('button', { name: 'Enviar para maria' }).waitFor({ timeout: 10000 })
  await page.getByRole('button', { name: 'Enviar para maria' }).click()
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (transfers.some((item) => item.file_name === 'notas.md' && item.status === 'ready')) break
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  const dragged = transfers.find((item) => item.file_name === 'notas.md')
  check(dragged?.status === 'ready', 'o arquivo arrastado da barra deveria ser enviado')
  check(
    dragged?.target_user_id === 2 && dragged?.target_device_id === '',
    'o arquivo arrastado deveria ir para a conta escolhida',
  )
  check(
    Buffer.concat(uploadChunks).toString('utf8').endsWith(textFile.content),
    'o arquivo arrastado da barra deveria chegar com o conteúdo do servidor',
  )

  const [parallelChooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: 'Novo envio' }).click(),
  ])
  const parallelFiles = [
    { name: 'parallel-small.txt', mimeType: 'text/plain', buffer: Buffer.from('primeiro') },
    { name: 'parallel-falha.txt', mimeType: 'text/plain', buffer: Buffer.from('falha') },
    { name: 'parallel-large.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(128 * 1024, 42) },
  ]
  await parallelChooser.setFiles(parallelFiles)
  await page.getByText('parallel-large.bin', { exact: true }).first().waitFor({ timeout: 10000 })
  await page.getByRole('button', { name: 'Enviar para maria' }).click()
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (transfers.filter((item) => item.file_name.startsWith('parallel-') && item.status === 'ready').length === 2) break
    await page.waitForTimeout(100)
  }
  check(peakParallelUploads === 2, 'os blocos de dois arquivos deveriam chegar simultaneamente')
  await page.getByText('falha isolada em Transferir', { exact: false }).first().waitFor({ timeout: 5000 })
  for (const file of parallelFiles.filter((item) => !item.name.includes('falha'))) {
    const record = transfers.find((item) => item.file_name === file.name)
    check(record?.status === 'ready' && record.offset === file.buffer.length, `envio paralelo incompleto: ${file.name}`)
  }

  const desktopHistoryRow = await page.evaluate(() => {
    const row = document.querySelector('[data-testid^="history-row-"]')
    if (!row) return null
    const badge = row.firstElementChild?.getBoundingClientRect()
    return {
      height: row.getBoundingClientRect().height,
      badgeWidth: badge?.width ?? null,
      badgeHeight: badge?.height ?? null,
    }
  })
  check(
    Boolean(
      desktopHistoryRow &&
        desktopHistoryRow.height <= 58 &&
        desktopHistoryRow.badgeWidth !== null &&
        desktopHistoryRow.badgeWidth <= 36 &&
        desktopHistoryRow.badgeHeight !== null &&
        desktopHistoryRow.badgeHeight <= 36,
    ),
    `no desktop, as linhas do Histórico deveriam ser compactas: ${JSON.stringify(desktopHistoryRow)}`,
  )

  // Recebido por conta: metadados no Histórico, Baixar separado de
  // Compartilhar, nome longo e ações sem sobreposição.
  const longReceivedName =
    'relatorio-final-de-auditoria-com-nome-muito-comprido-para-testar-quebra-de-linha-sem-cortar-controles-2026.pdf'
  const receivedBase = {
    role: 'received',
    sender_device_id: 'device-phone',
    sender_name: 'maria',
    target_device_id: '',
    target_user_id: 1,
    target_name: 'admin',
    mime_type: 'application/pdf',
    size: 18432,
    offset: 18432,
    status: 'ready',
    created_at_ms: Date.now(),
    updated_at_ms: Date.now(),
    expires_at_ms: Date.now() + 72 * 3600 * 1000,
    completed_at_ms: Date.now(),
    received_at_ms: null,
  }
  transfers.unshift(
    {
      ...receivedBase,
      id: 'received-long',
      file_name: longReceivedName,
      created_at_ms: Date.now() - 1000,
    },
    {
      ...receivedBase,
      id: 'received-cancel',
      file_name: 'cancelar-compartilhamento.pdf',
      created_at_ms: Date.now() - 500,
    },
  )
  transferContents.set('received-long', Buffer.from('%PDF-1.4\narquivo recebido de teste\n'))
  transferContents.set('received-cancel', Buffer.from('%PDF-1.4\nsegundo arquivo\n'))
  await page.getByRole('tab', { name: 'Fotos' }).click()
  await page.getByTestId('photos-screen').waitFor({ timeout: 10000 })
  await page.getByRole('tab', { name: 'Transferências' }).click()
  await page.getByText(longReceivedName).waitFor({ timeout: 10000 })
  check(
    (await page.getByTestId(/^history-row-received-received-/).getByText(/^maria · /).count()) === 2,
    'transferências recebidas pela conta deveriam aparecer no Histórico com metadados',
  )
  check(
    transferDownloadHits.length === 0,
    'os metadados recebidos não deveriam baixar bytes automaticamente',
  )
  const receivedRow = page.getByTestId('history-row-received-received-long')
  await receivedRow.getByRole('img', { name: 'Disponível' }).waitFor()
  check(
    (await receivedRow.getByRole('button', { name: 'Baixar' }).count()) === 1 &&
      (await receivedRow.getByRole('button', { name: 'Compartilhar' }).count()) === 1,
    'a linha recebida deveria separar Baixar de Compartilhar',
  )
  slowDownload = true
  failDownloadAck = true
  const downloadButton = receivedRow.getByRole('button', { name: 'Baixar' })
  const receivedDownloadEvent = page.waitForEvent('download', { timeout: 10000 })
  await downloadButton.dblclick()
  await receivedRow.getByTestId('download-status').filter({ hasText: /Preparando|Baixando/ }).waitFor({ timeout: 1500 })
  await snap(page, 'transfer-download-feedback-desktop.png')
  const receivedDownload = await receivedDownloadEvent
  slowDownload = false
  check(
    transferDownloadHits.filter((id) => id === 'received-long').length === 1,
    'dois toques durante o download deveriam emitir apenas uma requisição',
  )
  check(
    receivedDownload.suggestedFilename() === longReceivedName,
    `Baixar deveria entregar o arquivo com o nome original: ${receivedDownload.suggestedFilename()}`,
  )
  await page.waitForFunction(() => document.body.innerText.includes('Download iniciado pelo navegador.'))
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (transferAckHits.includes('received-long')) break
    await page.waitForTimeout(100)
  }
  check(transfers.find((item) => item.id === 'received-long')?.status === 'ready', 'falha simulada no ACK')
  await receivedRow.getByTestId('download-status').filter({ hasText: 'Download iniciado' }).waitFor()
  failDownloadAck = false
  await downloadButton.click()
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (transfers.find((item) => item.id === 'received-long')?.status === 'received') break
    await page.waitForTimeout(100)
  }
  check(
    transferDownloadHits.filter((id) => id === 'received-long').length === 1 &&
      transferAckHits.filter((id) => id === 'received-long').length === 2 && transfers.find((item) => item.id === 'received-long')?.status === 'received',
    'Baixar explicitamente deveria confirmar o recebimento no servidor',
  )
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'canShare', { configurable: true, value: () => true })
    Object.defineProperty(navigator, 'share', {
      configurable: true,
      value: async (data) => {
        window.__caisSharedFile = data?.files?.[0]?.name || ''
      },
    })
  })
  await receivedRow.getByRole('button', { name: 'Compartilhar' }).focus()
  await page.keyboard.press('Enter')
  await page.waitForFunction(
    (expected) => window.__caisSharedFile === expected,
    longReceivedName,
    { timeout: 10000 },
  )
  check(
    await page.evaluate((expected) => window.__caisSharedFile === expected, longReceivedName),
    'Compartilhar deveria usar a Web Share API com o arquivo e o nome corretos',
  )
  const receivedLayout = await page.evaluate(() => {
    const row = document.querySelector('[data-testid="history-row-received-received-long"]')
    const column = document.querySelector('[data-testid="transfer-history-column"]')
    if (!row || !column) return null
    const rowRect = row.getBoundingClientRect()
    const columnRect = column.getBoundingClientRect()
    const buttons = Array.from(row.querySelectorAll('[role="button"]')).map((button) => {
      const rect = button.getBoundingClientRect()
      return { text: (button.textContent || '').trim(), left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }
    })
    const overlaps = []
    for (let a = 0; a < buttons.length; a += 1) {
      for (let b = a + 1; b < buttons.length; b += 1) {
        const horizontal = Math.min(buttons[a].right, buttons[b].right) - Math.max(buttons[a].left, buttons[b].left)
        const vertical = Math.min(buttons[a].bottom, buttons[b].bottom) - Math.max(buttons[a].top, buttons[b].top)
        if (horizontal > 1 && vertical > 1) overlaps.push([buttons[a].text, buttons[b].text])
      }
    }
    return {
      rowLeft: rowRect.left,
      rowRight: rowRect.right,
      columnLeft: columnRect.left,
      columnRight: columnRect.right,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      buttons,
      overlaps,
    }
  })
  check(
    Boolean(
      receivedLayout &&
        receivedLayout.buttons.length === 2 &&
        receivedLayout.buttons[0].top === receivedLayout.buttons[1].top &&
        receivedLayout.buttons.every((button) => button.right - button.left >= 36) &&
        receivedLayout.overlaps.length === 0 &&
        receivedLayout.overflow <= 1 &&
        receivedLayout.buttons.every(
          (button) =>
            button.left >= receivedLayout.columnLeft - 1 &&
            button.right <= receivedLayout.columnRight + 1 &&
            button.left >= receivedLayout.rowLeft - 1 &&
            button.right <= receivedLayout.rowRight + 1,
        ),
    ),
    `as ações da linha recebida não deveriam sobrepor nem cortar controles: ${JSON.stringify(receivedLayout)}`,
  )
  await receivedRow.getByRole('img', { name: 'Recebido' }).waitFor()
  await snap(page, 'web-transfer-desktop-long-name.png')
  const rowBeforeConnection = await receivedRow.boundingBox()
  await page.evaluate(() => {
    window.dispatchEvent(new Event('offline'))
    window.dispatchEvent(new Event('offline'))
  })
  const signedInConnection = page.getByTestId('toast').filter({ hasText: 'Sem conexão com o Cais.' })
  const shareToast = page.getByTestId('toast').filter({ hasText: 'Arquivo compartilhado.' })
  await signedInConnection.waitFor()
  const connectionBox = await signedInConnection.boundingBox()
  const shareBox = await shareToast.boundingBox()
  check(await signedInConnection.count() === 1 && connectionBox && shareBox &&
    connectionBox.y + connectionBox.height <= shareBox.y &&
    rowBeforeConnection?.y === (await receivedRow.boundingBox())?.y,
  'o toast de conexão deve coexistir com outro aviso sem sobrepor nem deslocar o histórico')
  await snap(page, '74-visual-toast-sessao.png')
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await signedInConnection.waitFor({ state: 'hidden' })


  // Cancelar e falta de suporte no Compartilhar não confirmam nem baixam ACK.
  const cancelRow = page.getByTestId('history-row-received-received-cancel')
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'share', {
      configurable: true,
      value: async () => {
        throw Object.assign(new Error('cancelado'), { name: 'AbortError' })
      },
    })
  })
  await cancelRow.getByRole('button', { name: 'Compartilhar' }).click()
  await page.waitForTimeout(500)
  check(
    !transferAckHits.includes('received-cancel') &&
      (await page.getByText(/Não foi possível compartilhar:/).count()) === 0,
    'cancelar a folha de compartilhamento não deveria confirmar nem mostrar erro',
  )
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'share', { configurable: true, value: undefined })
  })
  await cancelRow.getByRole('button', { name: 'Compartilhar' }).click()
  await page.getByText(/Compartilhar arquivos não é suportado neste navegador/).waitFor({
    timeout: 10000,
  })
  check(
    !transferAckHits.includes('received-cancel'),
    'falha ou falta de suporte ao compartilhar não deveria confirmar o recebimento',
  )

  // Local jobs are deduplicated. Include a transfer known only to the server.
  transfers.push({ ...dragged, id: 'earlier-send', file_name: 'anterior.md' })
  await page.setViewportSize({ width: 360, height: 800 })
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.getByTestId('photos-screen').waitFor({ timeout: 15000 })
  await page.evaluate(() => {
    const event = new Event('beforeinstallprompt', { cancelable: true })
    Object.defineProperty(event, 'prompt', { value: async () => undefined })
    Object.defineProperty(event, 'userChoice', { value: Promise.resolve({ outcome: 'dismissed' }) })
    window.dispatchEvent(event)
  })
  await page.waitForTimeout(150)
  check(
    (await page.getByText(/Instale o Cais/).count()) === 0 &&
      (await page.getByRole('button', { name: 'Instalar', exact: true }).count()) === 0 &&
      (await page.getByRole('button', { name: 'Agora não', exact: true }).count()) === 0,
    'o app web não deveria mostrar convite de instalação do PWA, nem no celular',
  )
  check((await page.getByRole('tab').count()) === 4, 'o celular deveria ter 4 abas')
  check(await page.getByRole('tab').evaluateAll(tabs=>tabs.every(t=>t.scrollWidth<=t.clientWidth+1)), 'abas devem caber em 360 px')
  check(
    (await page.getByRole('tab', { name: 'Fotos' }).count()) === 1 &&
      (await page.getByRole('tab', { name: 'Arquivos' }).count()) === 1 &&
      (await page.getByRole('tab', { name: 'Transferências' }).count()) === 1 &&
      (await page.getByRole('tab', { name: 'Perfil' }).count()) === 0 &&
      (await page.getByRole('tab', { name: 'Mais' }).count()) === 0 &&
      (await page.getByRole('button', { name: 'Perfil', exact: true }).count()) === 1 &&
      (await page.getByRole('button', { name: 'Perfil', exact: true }).innerText()).trim() === 'A',
    'o footer do celular deveria mostrar Fotos, Álbuns, Arquivos e Transferências, com Perfil no avatar do topo',
  )
  const hasPhotosOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth + 1,
  )
  check(!hasPhotosOverflow, 'a biblioteca não deveria estourar horizontalmente em 360 px')
  const mobileTabBar = await page.getByTestId('tab-bar').evaluate((element) => {
    const style = getComputedStyle(element)
    return {
      borderTopWidth: style.borderTopWidth,
      borderTopStyle: style.borderTopStyle,
      height: element.getBoundingClientRect().height,
    }
  })
  check(
    (mobileTabBar.borderTopWidth === '0px' || mobileTabBar.borderTopStyle === 'none') &&
      mobileTabBar.height <= 64,
    `o rodapé não deveria ter divisória e deveria liberar espaço: ${JSON.stringify(mobileTabBar)}`,
  )
  check(
    (await page.getByTestId('keyboard-avoid-view').count()) === 1,
    'o app deveria envolver o conteúdo no KeyboardAvoidingView',
  )
  await page.getByRole('tab', { name: 'Arquivos' }).click()
  await page.getByTestId('files-browser').waitFor({ timeout: 10000 })
  await page.getByText('notas.md').first().waitFor({ timeout: 10000 })
  await page.getByTestId('files-item-notas.md').click()
  await page.getByRole('button', { name: 'Baixar' }).waitFor({ timeout: 10000 })
  await page.getByRole('button', { name: 'Fechar' }).last().click()
  await checkMobileFrame(page, 'Arquivos', 'files-list')
  await page.getByRole('button', { name: 'Escolher pasta' }).click()
  await page.getByText('Meus arquivos', { exact: true }).waitFor({ timeout: 5000 })
  const pickerBody = page.getByTestId('files-tree-modal-body')
  await pickerBody.getByText('dados', { exact: true }).waitFor({ timeout: 5000 })
  const pickerLayout = await pickerBody.evaluate((element) => {
    const rect = element.getBoundingClientRect()
    return { width: rect.width, height: rect.height, text: element.textContent || '' }
  })
  check(
    pickerLayout.height >= 220 && pickerLayout.width > 250 && pickerLayout.text.includes('dados'),
    'Meus arquivos deveria mostrar a árvore de pastas em vez de um painel vazio',
  )
  check(
    (await page.getByPlaceholder('Filtrar arquivos').count()) === 0,
    'Meus arquivos não deveria ter o campo Filtrar arquivos',
  )
  await pickerBody.getByText('dados', { exact: true }).click()
  await page.getByText('Meus arquivos', { exact: true }).waitFor({ state: 'detached', timeout: 5000 })
  await page.getByText('notas.md').first().waitFor({ timeout: 10000 })
  const hasFilesOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth + 1,
  )
  check(!hasFilesOverflow, 'a tela Arquivos não deveria estourar horizontalmente em 360 px')
  const sortButton = page.getByRole('button', { name: /Ordenar por Nome \(crescente\)/ })
  await sortButton.waitFor({ timeout: 5000 })
  check(
    (await page.getByPlaceholder('Buscar arquivos por nome…').count()) === 0 &&
      (await page.getByPlaceholder('Buscar arquivos', { exact: true }).count()) === 0,
    'no celular, Arquivos não deveria mostrar o input de busca local',
  )
  const [actionBox, filterBox, folderBox, toolbarFits, toolbarRow] = await Promise.all([
    page.getByRole('button', { name: 'Novo', exact: true }).boundingBox(),
    sortButton.boundingBox(),
    page.getByRole('button', { name: 'Escolher pasta' }).boundingBox(),
    page.getByTestId('files-toolbar').evaluate((element) => {
      const rect = element.getBoundingClientRect()
      const buttons = Array.from(element.querySelectorAll('[role="button"]')).map((button) =>
        button.getBoundingClientRect(),
      )
      return {
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
        fits:
          buttons.length > 0 &&
          buttons.every(
            (button) =>
              button.left >= rect.left - 1 &&
              button.right <= rect.right + 1 &&
              button.right <= window.innerWidth,
          ),
      }
    }),
    page.getByTestId('files-toolbar').evaluate((element) => {
      const row = element.getBoundingClientRect()
      const buttonElements = Array.from(element.querySelectorAll('[role="button"]')).filter(
        (button) => button.offsetParent !== null,
      )
      const buttons = buttonElements.map((button) => button.getBoundingClientRect())
      const centers = buttons.map((button) => button.top + button.height / 2)
      return {
        sameLine:
          buttons.length === 6 &&
          buttons.every(
            (button, index) => Math.abs(centers[index] - centers[0]) < 2,
          ) &&
          buttons.every(
            (button, index) =>
              index === 0 || button.left >= buttons[index - 1].right - 1,
          ),
        rowWidth: row.width,
        rightEdge: buttons.length ? buttons[buttons.length - 1].right : 0,
        heights: buttons.map((button) => button.height),
        radii: buttonElements.map((button) => parseFloat(getComputedStyle(button).borderRadius)),
      }
    }),
  ])
  check(
    Boolean(
      actionBox &&
        filterBox &&
        folderBox &&
        Math.abs(actionBox.y + actionBox.height / 2 - (filterBox.y + filterBox.height / 2)) < 2 &&
        Math.abs(folderBox.y + folderBox.height / 2 - (filterBox.y + filterBox.height / 2)) < 2,
    ),
    'no celular, pasta, Novo, seleção, lixeira, visualização e ordenação deveriam ficar na mesma linha',
  )
  check(
    toolbarRow.sameLine,
    `no celular, todos os controles da barra de Arquivos deveriam caber em uma única linha: ${JSON.stringify(toolbarRow)}`,
  )
  check(
    toolbarRow.heights.length === 6 &&
      toolbarRow.heights.every((height) => Math.abs(height - controlHeight) <= 1) &&
      toolbarRow.radii.every((radius) => Math.abs(radius - controlRadius) <= 1),
    `no celular, botões, pickers e ícones deveriam ter o tamanho do card de navegação do desktop (${controlHeight} px / raio ${controlRadius}): ${JSON.stringify(toolbarRow)}`,
  )
  check(
    Boolean(
      folderBox &&
        folderBox.x >= 0 &&
        folderBox.width >= 72 &&
        filterBox &&
        filterBox.x >= 0 &&
        filterBox.x + filterBox.width <= 360,
    ),
    `no celular, os botões da barra de Arquivos não deveriam ficar cortados: ${JSON.stringify({ folderBox, filterBox })}`,
  )
  check(
    toolbarFits.scrollWidth <= toolbarFits.clientWidth + 1 && toolbarFits.fits,
    'no celular, a barra de botões e ordenação deveria caber inteira sem corte',
  )

  // Toque longo no celular abre o menu no ponto do dedo/ponteiro.
  const mobileContextItem = page.getByTestId('files-item-notas.md')
  const mobileItemBox = await mobileContextItem.boundingBox()
  const mobilePressX = mobileItemBox.x + mobileItemBox.width - 18
  const mobilePressY = mobileItemBox.y + 18
  await page.mouse.move(mobilePressX, mobilePressY)
  await page.mouse.down()
  await page.waitForTimeout(650)
  await page.mouse.up()
  await page.getByTestId('files-context-menu').waitFor({ timeout: 5000 })
  await page.waitForTimeout(60)
  const mobileMenuBox = await page.getByTestId('files-context-menu').boundingBox()
  check(
    Boolean(
      mobileMenuBox &&
        mobileMenuBox.x >= 7 &&
        mobileMenuBox.y >= 7 &&
        mobileMenuBox.x + mobileMenuBox.width <= 361 &&
        mobileMenuBox.y + mobileMenuBox.height <= 801 &&
        Math.abs(
          mobileMenuBox.x -
            Math.max(8, Math.min(mobilePressX, 360 - mobileMenuBox.width - 8)),
        ) <= 3 &&
        Math.abs(
          mobileMenuBox.y -
            Math.max(8, Math.min(mobilePressY, 800 - mobileMenuBox.height - 8)),
        ) <= 3,
    ),
    `no celular, o toque longo deveria abrir o menu no ponto do ponteiro e dentro da tela: ${JSON.stringify({ mobileItemBox, mobilePressX, mobilePressY, mobileMenuBox })}`,
  )
  await page.keyboard.press('Escape')
  await page.getByTestId('files-context-menu').waitFor({ state: 'detached', timeout: 5000 })

  // Seleção múltipla no celular: barra compacta em uma linha e toque alterna
  // a seleção sem abrir a prévia.
  await page.getByRole('button', { name: 'Selecionar itens' }).click()
  await page.getByTestId('files-selection-count').waitFor({ timeout: 5000 })
  const mobileSelectionBar = await page.getByTestId('files-toolbar').evaluate((element) => {
    const rect = element.getBoundingClientRect()
    const buttonElements = Array.from(element.querySelectorAll('[role="button"]')).filter(
      (button) => button.offsetParent !== null,
    )
    const buttons = buttonElements.map((button) => button.getBoundingClientRect())
    const selectAll = element.querySelector('[data-testid="files-select-all"]')
    const selectAllBox = selectAll?.getBoundingClientRect() ?? null
    const allBoxes = selectAllBox ? [...buttons, selectAllBox] : buttons
    const centers = allBoxes.map((box) => box.top + box.height / 2)
    const sorted = [...allBoxes].sort((a, b) => a.left - b.left)
    return {
      count: buttons.length,
      hasSelectAll: Boolean(selectAllBox),
      selectAllText: selectAll?.innerText.trim() ?? null,
      selectAllHeight: selectAllBox?.height ?? null,
      sameLine:
        allBoxes.length === 5 &&
        centers.every((center) => Math.abs(center - centers[0]) < 2) &&
        sorted.every((box, index) => index === 0 || box.left >= sorted[index - 1].right - 1),
      fits: allBoxes.every(
        (box) => box.left >= rect.left - 1 && box.right <= window.innerWidth + 1,
      ),
      heights: buttons.map((box) => box.height),
      radii: buttonElements.map((button) => parseFloat(getComputedStyle(button).borderRadius)),
    }
  })
  const mobileSelectAllLabel = await page.getByTestId('files-select-all').getAttribute('aria-label')
  check(
    mobileSelectionBar.sameLine &&
      mobileSelectionBar.fits &&
      mobileSelectionBar.count === 4 &&
      mobileSelectionBar.hasSelectAll &&
      mobileSelectionBar.selectAllText === '' &&
      mobileSelectionBar.selectAllHeight !== null &&
      Math.abs(mobileSelectionBar.selectAllHeight - controlHeight) <= 1 &&
      mobileSelectionBar.heights.every((height) => Math.abs(height - controlHeight) <= 1) &&
      mobileSelectionBar.radii.every((radius) => Math.abs(radius - controlRadius) <= 1) &&
      Boolean(mobileSelectAllLabel?.startsWith('Selecionar todos (')),
    `no celular, a barra de seleção múltipla deveria caber em uma linha com Selecionar todos só com o checkbox padronizado: ${JSON.stringify({ ...mobileSelectionBar, mobileSelectAllLabel })}`,
  )
  const mobileAllCount = Number(mobileSelectAllLabel?.match(/\((\d+)\)/)?.[1] ?? 0)
  await page.getByTestId('files-select-all').click()
  check(
    (await page.getByTestId('files-selection-count').innerText()).trim() ===
      `${mobileAllCount} selecionados` &&
      (await page.getByTestId('files-select-all').getAttribute('aria-checked')) === 'true',
    'no celular, Selecionar todos na barra de seleção deveria marcar todos os itens',
  )
  await page.getByTestId('files-select-all').click()
  await mobileContextItem.click()
  await page.getByTestId('files-item-foto.png').click()
  const mobileSelectionDebug = {
    count: (await page.getByTestId('files-selection-count').innerText()).trim(),
    download: await page.getByRole('button', { name: 'Baixar' }).count(),
    checked: await mobileContextItem.getAttribute('aria-checked'),
    role: await mobileContextItem.getAttribute('role'),
  }
  check(
    mobileSelectionDebug.count === '2 selecionados' &&
      mobileSelectionDebug.download === 0 &&
      mobileSelectionDebug.checked === 'true',
    `no celular, tocar nos itens no modo de seleção deveria marcar sem abrir a prévia: ${JSON.stringify(mobileSelectionDebug)}`,
  )
  await page.getByRole('button', { name: 'Cancelar seleção' }).click()
  check(
    (await page.getByRole('button', { name: 'Selecionar itens' }).count()) === 1 &&
      (await page.getByTestId('files-selection-count').count()) === 0,
    'no celular, cancelar seleção deveria voltar à barra normal de Arquivos',
  )

  const activeTabIndicator = await page.getByTestId('tab-icon-files').evaluate((element) => {
    const style = getComputedStyle(element)
    return {
      radius: parseFloat(style.borderRadius),
      overflow: style.overflowY || style.overflow,
      background: style.backgroundColor,
    }
  })
  check(
    activeTabIndicator.radius >= 14 &&
      activeTabIndicator.overflow === 'hidden' &&
      activeTabIndicator.background !== 'rgba(0, 0, 0, 0)',
    `o indicador ativo do rodapé deveria ser arredondado: ${JSON.stringify(activeTabIndicator)}`,
  )
  const mobileToggle = page.getByRole('button', { name: 'Ver em lista' })
  check(
    (await mobileToggle.count()) === 1 &&
      (await page.getByRole('button', { name: 'Ver em grade' }).count()) === 0,
    'no celular, um único botão deveria alternar entre grade e lista',
  )
  await mobileToggle.click()
  await page.getByRole('button', { name: 'Ver em grade' }).click()
  await sortButton.click()
  await page.getByText('Ordenar arquivos', { exact: true }).waitFor({ timeout: 5000 })
  check(
    (await page.getByRole('radio', { name: 'Nome' }).count()) === 1 &&
      (await page.getByRole('radio', { name: 'Modificado' }).count()) === 1 &&
      (await page.getByRole('radio', { name: 'Tamanho' }).count()) === 1,
    'o seletor de ordenação deveria oferecer Nome, Modificado e Tamanho',
  )
  await page.getByRole('radio', { name: 'Modificado' }).click()
  await page
    .getByRole('button', { name: /Ordenar por Modificado \(crescente\)/ })
    .waitFor({ timeout: 5000 })
  check(
    (await page.getByRole('button', { name: 'Buscar arquivos' }).count()) === 1,
    'no celular, a lupa deveria ficar no topo',
  )
  check(
    entriesRequests.some((request) => request.folder === '' && request.sort === 'modified'),
    'a ordenação deveria ser pedida ao servidor, não só aplicada no cliente',
  )
  check(
    entriesRequests.every((request) => request.limit === 100 || request.limit === undefined),
    'a listagem deveria pedir páginas de 100 itens, não 500',
  )

  // Persistência de ordenação, visualização e filtro de Meus arquivos.
  await page.getByRole('button', { name: 'Ver em lista' }).click()
  await page.getByRole('button', { name: 'Ver em grade' }).waitFor({ timeout: 5000 })
  await page.getByRole('tab', { name: 'Fotos' }).click()
  await page.getByTestId('photos-screen').waitFor({ timeout: 10000 })
  await page.getByRole('tab', { name: 'Arquivos' }).click()
  await page
    .getByRole('button', { name: /Ordenar por Modificado \(crescente\)/ })
    .waitFor({ timeout: 10000 })
  await page.getByText('notas.md').first().waitFor({ timeout: 10000 })
  check(
    (await page.getByRole('button', { name: /Ordenar por Modificado \(crescente\)/ }).count()) === 1 &&
      (await page.getByRole('button', { name: 'Ver em grade' }).count()) === 1,
    'ordenação e modo de visualização deveriam se manter ao trocar de aba',
  )
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.getByTestId('photos-screen').waitFor({ timeout: 15000 })
  await page.getByRole('tab', { name: 'Arquivos' }).click()
  await page
    .getByRole('button', { name: /Ordenar por Modificado \(crescente\)/ })
    .waitFor({ timeout: 10000 })
  await page.getByText('notas.md').first().waitFor({ timeout: 10000 })
  check(
    (await page.getByRole('button', { name: /Ordenar por Modificado \(crescente\)/ }).count()) === 1 &&
      (await page.getByRole('button', { name: 'Ver em grade' }).count()) === 1,
    'ordenação e modo de visualização deveriam continuar salvos depois de recarregar o app',
  )
  await page.getByRole('button', { name: 'Escolher pasta' }).click()
  await page.getByText('Meus arquivos', { exact: true }).waitFor({ timeout: 5000 })
  check(
    (await page.getByPlaceholder('Filtrar arquivos').count()) === 0,
    'o campo Filtrar arquivos não deveria voltar depois de recarregar o app',
  )
  await page.getByRole('button', { name: 'Fechar' }).last().click()
  await page.getByText('Meus arquivos', { exact: true }).waitFor({ state: 'detached', timeout: 5000 })

  // Paginação no servidor: pasta com 105 arquivos recebe 100 e busca o cursor.
  await page.getByText('Projetos', { exact: true }).click()
  await page.getByText('projeto-104.txt').waitFor({ timeout: 10000 })
  check(
    entriesRequests.some(
      (request) => request.folder === 'Projetos' && request.limit === 100 && request.cursor === null,
    ),
    'a primeira página da pasta deveria ser pedida com limite de 100',
  )
  await page.getByRole('button', { name: 'Carregar mais' }).waitFor({ timeout: 5000 })
  await page.getByRole('button', { name: 'Carregar mais' }).click()
  await page.getByRole('button', { name: 'Carregar mais' }).waitFor({ state: 'detached', timeout: 10000 })
  check(
    entriesRequests.some(
      (request) => request.folder === 'Projetos' && request.cursor === '100',
    ),
    'carregar mais deveria usar o cursor devolvido pelo servidor',
  )
  await page.getByRole('button', { name: 'Escolher pasta' }).click()
  await page.getByText('Meus arquivos', { exact: true }).waitFor({ timeout: 5000 })
  await page.getByTestId('files-tree-modal-body').getByText('dados', { exact: true }).click()
  await page.getByText('notas.md').first().waitFor({ timeout: 10000 })

  await page.getByRole('button', { name: 'Abrir lixeira' }).click()
  await page.getByText('restaurado.txt', { exact: true }).waitFor({ timeout: 10000 })
  check(
    (await page.getByText('Conflito ao restaurar', { exact: true }).count()) === 0 &&
      (await page.getByRole('button', { name: /^Restaurar / }).count()) === 1 &&
      (await page.getByRole('button', { name: 'Esvaziar tudo', exact: true }).count()) === 1,
    'no celular, a Lixeira deveria ter um Restaurar na linha e Esvaziar tudo, sem Select por item',
  )
  await page.getByRole('button', { name: 'Esvaziar tudo', exact: true }).click()
  await page.getByText('Esvaziar lixeira?', { exact: true }).waitFor({ timeout: 5000 })
  await page.getByRole('button', { name: 'Esvaziar tudo', exact: true }).last().click()
  await page.getByText('A lixeira está vazia.').waitFor({ timeout: 10000 })
  check(
    emptyTrashRequests.length === 1 && emptyTrashRequests[0].removed === 1,
    `Esvaziar tudo deveria chamar a API e limpar a lixeira: ${JSON.stringify(emptyTrashRequests)}`,
  )
  await page.getByRole('button', { name: 'Arquivos', exact: true }).click()
  await page.getByText('notas.md').first().waitFor({ timeout: 10000 })

  const filesItem = page.getByTestId('files-item-notas.md')
  downloadPlans.set('notas.md', { headersDelay: 4100, bodyDelay: 1800 })
  const filesDownload = page.waitForEvent('download', { timeout: 15000 })
  await filesItem.click({ button: 'right' })
  await page.getByTestId('files-context-menu').getByText('Baixar', { exact: true }).click()
  const filesFeedback = filesItem.getByTestId('download-status')
  await filesFeedback.filter({ hasText: 'Preparando' }).waitFor({ timeout: 1000 })
  await snap(page, '74-mobile-arquivos-toque.png')
  await page.waitForTimeout(3100)
  check(await filesFeedback.filter({ hasText: 'Preparando' }).isVisible(), 'preparação sumiu antes dos cabeçalhos')
  await snap(page, '74-mobile-arquivos-aguarda-3s.png')
  await filesFeedback.filter({ hasText: /Baixando (49|50)%/ }).waitFor({ timeout: 3000 })
  const fileWidth = (await filesItem.boundingBox()).width
  const downloadWidth = (await filesItem.getByRole('progressbar').boundingBox()).width
  check(downloadWidth >= fileWidth - 20 && downloadWidth > 260, 'a barra deve ocupar a largura útil da linha')
  await snap(page, '74-mobile-arquivos-progresso.png')
  await filesDownload
  await filesFeedback.filter({ hasText: 'Download iniciado' }).waitFor()
  await snap(page, '74-mobile-arquivos-concluido.png')

  await filesItem.click()
  const preview = page.getByRole('dialog')
  downloadPlans.set('notas.md', { error: true, headersDelay: 250 })
  await preview.getByRole('button', { name: 'Baixar', exact: true }).click()
  const previewFeedback = preview.getByTestId('download-status')
  await previewFeedback.filter({ hasText: /falha|possível/i }).waitFor()
  await snap(page, '74-mobile-previa-falha.png')
  downloadPlans.set('notas.md', { unknown: true, headersDelay: 400, bodyDelay: 1700 })
  const previewDownloaded = page.waitForEvent('download')
  await preview.getByRole('button', { name: 'Tentar baixar novamente' }).click()
  await previewFeedback.filter({ hasText: 'Preparando' }).waitFor()
  await snap(page, '74-mobile-previa-retry.png')
  await previewFeedback.filter({ hasText: /Baixando · [0-9]/ }).waitFor()
  check(await preview.getByRole('progressbar').count() === 1, 'prévia deveria mostrar barra indeterminada')
  await snap(page, '74-mobile-previa-sem-total.png')
  await previewDownloaded
  await previewFeedback.filter({ hasText: 'Download iniciado' }).waitFor()
  await snap(page, '74-mobile-previa-concluido.png')
  await page.getByRole('button', { name: 'Fechar' }).last().click()

  await page.getByRole('button', { name: 'Novo', exact: true }).click()
  const [filesChooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByText('Enviar foto, vídeo ou arquivo', { exact: true }).click(),
  ])
  await filesChooser.setFiles(['primeiro', 'falha', 'terceiro'].map((name) => ({
    name: `qa-${name}.txt`, mimeType: 'text/plain', buffer: Buffer.from(name),
  })))
  for (let attempt = 0; attempt < 50 && fileUploadStarts.length < 2; attempt += 1) await page.waitForTimeout(100)
  check(fileUploadStarts.length === 2, 'Arquivos precisa iniciar duas vagas')
  check(fileUploadReleases.has('qa-primeiro.txt') && fileUploadReleases.has('qa-falha.txt'), 'primeiras vagas em ordem')
  fileUploadReleases.get('qa-falha.txt')()
  for (let attempt = 0; attempt < 50 && fileUploadStarts.length < 3; attempt += 1) await page.waitForTimeout(100)
  check(fileUploadReleases.has('qa-primeiro.txt') && fileUploadReleases.has('qa-terceiro.txt'), 'a vaga da falha deveria ser reposta')
  fileUploadReleases.get('qa-primeiro.txt')()
  fileUploadReleases.get('qa-terceiro.txt')()
  for (let attempt = 0; attempt < 50 && fileUploadCompletions.length < 2; attempt += 1) await page.waitForTimeout(100)
  check(fileUploadCompletions.sort().join() === 'qa-primeiro.txt,qa-terceiro.txt', 'a falha não deve bloquear outros arquivos')
  console.log('[Arquivos] duas vagas, falha isolada e reposição verificadas')

  await page.getByRole('tab', { name: 'Transferências' }).click()
  await page.getByText('Histórico', { exact: true }).waitFor({ timeout: 10000 })
  await checkMobileFrame(page, 'Transferir', 'transfer-scroll')
  check(
    (await page.getByPlaceholder('Filtrar arquivos').count()) === 0,
    'no celular a barra lateral de arquivos não deveria aparecer',
  )
  check(
    (await page.getByTestId('send-current-device').count()) === 0 &&
      (await page.getByRole('button', { name: /Alterar nome do aparelho/ }).count()) === 0 &&
      (await page.getByText(/Este aparelho ·/).count()) === 0,
    'no celular, Transferir não deveria mostrar o aparelho atual nem a edição de nome',
  )
  check(
    (await page.getByText('Envios recentes', { exact: true }).count()) === 0 &&
      (await page.getByText('Recebidos', { exact: true }).count()) === 0 &&
      (await page.getByText('Histórico no servidor', { exact: true }).count()) === 0,
    'no celular, a tela Transferir deveria omitir os títulos redundantes',
  )
  await checkTransferCard(page)
  await snap(page, `78-transferir-${page.viewportSize().width}.png`)
  const [sendCardMobile, historyCardMobile, historyTitleMobile, earlierItem] =
    await Promise.all([
      page.getByTestId('send-panel-card').boundingBox(),
      page.getByTestId('transfer-history-column').boundingBox(),
      page.getByText('Histórico', { exact: true }).boundingBox(),
      page.getByText('anterior.md', { exact: true }).boundingBox(),
    ])
  check(
    Boolean(
      sendCardMobile &&
        historyCardMobile &&
        historyCardMobile.y >= sendCardMobile.y + sendCardMobile.height,
    ),
    'no celular, Histórico deveria ficar abaixo do cartão de envio',
  )
  check(
    Boolean(
      historyTitleMobile &&
        earlierItem &&
        earlierItem.y > historyTitleMobile.y &&
        historyCardMobile &&
        earlierItem.y >= historyCardMobile.y,
    ),
    'o histórico unificado deveria mostrar o envio do servidor dentro do cartão',
  )
  await page.getByText(longReceivedName).waitFor({ timeout: 10000 })
  const connectionToast = page.getByTestId('toast').filter({ hasText: 'Sem conexão com o Cais.' })
  if (await connectionToast.isVisible()) {
    await connectionToast.getByRole('button', { name: 'Tentar de novo', exact: true }).click()
    await connectionToast.waitFor({ state: 'hidden', timeout: 5000 })
  }
  await page.getByTestId('toast').filter({ hasText: 'notas.md' }).waitFor({ state: 'hidden', timeout: 6000 })
  const mobileReceivedOther = page.getByTestId('history-row-received-received-cancel')
  const otherFile = transfers.find((item) => item.id === 'received-cancel')
  otherFile.status = 'ready'
  downloadPlans.set('received-long', { headersDelay: 4800, bodyDelay: 1900 })
  downloadPlans.set('received-cancel', { headersDelay: 4400, error: true })
  const mobileDelivery = page.waitForEvent('download', { timeout: 14000 })
  await receivedRow.getByRole('button', { name: 'Baixar', exact: true }).click()
  const receivedFeedback = receivedRow.getByTestId('download-status')
  const otherFeedback = mobileReceivedOther.getByTestId('download-status')
  await receivedFeedback.filter({ hasText: 'Preparando' }).waitFor({ timeout: 1200 })
  await snap(page, '74-mobile-recebidos-toque.png')
  await mobileReceivedOther.getByRole('button', { name: 'Baixar', exact: true }).click()
  await otherFeedback.filter({ hasText: 'Preparando' }).waitFor({ timeout: 1200 })
  await page.waitForTimeout(3100)
  check(await receivedFeedback.filter({ hasText: 'Preparando' }).isVisible(), 'primeiro recebido perdeu a preparação')
  check(await otherFeedback.filter({ hasText: 'Preparando' }).isVisible(), 'segundo recebido perdeu a preparação')
  await snap(page, '74-mobile-recebidos-dois-aguardam.png')
  await receivedFeedback.filter({ hasText: '%' }).waitFor()
  await otherFeedback.filter({ hasText: /falha|possível/i }).waitFor()
  await mobileReceivedOther.getByRole('button', { name: 'Tentar baixar novamente' }).scrollIntoViewIfNeeded()
  await snap(page, '74-mobile-recebidos-progresso-e-falha.png')
  await mobileDelivery
  await receivedFeedback.filter({ hasText: 'Download iniciado' }).waitFor()
  await snap(page, '74-mobile-recebidos-concluido.png')
  const secondDelivery = page.waitForEvent('download')
  await mobileReceivedOther.getByRole('button', { name: 'Tentar baixar novamente' }).click()
  await secondDelivery
  await otherFeedback.filter({ hasText: 'Download iniciado' }).waitFor()
  console.log('[Downloads] estado no item em Arquivos, prévia e dois recebidos em 360 px')
  const mobileReceivedLayout = await page.evaluate(() => {
    const row = document.querySelector('[data-testid="history-row-received-received-long"]')
    const column = document.querySelector('[data-testid="transfer-history-column"]')
    if (!row || !column) return null
    const rowRect = row.getBoundingClientRect()
    const columnRect = column.getBoundingClientRect()
    const buttons = Array.from(row.querySelectorAll('[role="button"]')).map((button) => {
      const rect = button.getBoundingClientRect()
      return { text: (button.textContent || '').trim(), left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }
    })
    const overlaps = []
    for (let a = 0; a < buttons.length; a += 1) {
      for (let b = a + 1; b < buttons.length; b += 1) {
        const horizontal = Math.min(buttons[a].right, buttons[b].right) - Math.max(buttons[a].left, buttons[b].left)
        const vertical = Math.min(buttons[a].bottom, buttons[b].bottom) - Math.max(buttons[a].top, buttons[b].top)
        if (horizontal > 1 && vertical > 1) overlaps.push([buttons[a].text, buttons[b].text])
      }
    }
    return {
      rowLeft: rowRect.left,
      rowRight: rowRect.right,
      columnLeft: columnRect.left,
      columnRight: columnRect.right,
      viewport: window.innerWidth,
      buttons,
      overlaps,
    }
  })
  check(
    Boolean(
      mobileReceivedLayout &&
        mobileReceivedLayout.buttons.length === 2 &&
        mobileReceivedLayout.buttons[0].top === mobileReceivedLayout.buttons[1].top &&
        mobileReceivedLayout.overlaps.length === 0 &&
        mobileReceivedLayout.buttons.every(
          (button) =>
            button.left >= mobileReceivedLayout.columnLeft - 1 &&
            button.right <= mobileReceivedLayout.columnRight + 1 &&
            button.left >= 0 &&
            button.right <= mobileReceivedLayout.viewport + 1,
        ),
    ),
    `no celular, as ações recebidas com nome longo deveriam caber sem sobrepor: ${JSON.stringify(mobileReceivedLayout)}`,
  )
  await receivedRow.scrollIntoViewIfNeeded()
  await snap(page, 'web-transfer-mobile-360-long-name.png')
  const hasTransferOverflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth + 1,
  )
  check(!hasTransferOverflow, 'a tela Transferir não deveria estourar horizontalmente em 360 px')

  failTransfersList = true
  await page.getByRole('tab', { name: 'Fotos' }).click()
  await page.getByTestId('photos-screen').waitFor({ timeout: 10000 })
  await page.getByRole('tab', { name: 'Transferências' }).click()
  await page
    .getByText(/Histórico do servidor: falha simulada no histórico/)
    .waitFor({ timeout: 10000 })
  check(
    (await page.getByText(/Histórico do servidor:/).count()) === 1,
    'um erro ao atualizar o histórico do servidor deveria ficar visível',
  )
  failTransfersList = false
  await page.getByRole('tab', { name: 'Fotos' }).click()
  await page.getByTestId('photos-screen').waitFor({ timeout: 10000 })
  await page.getByRole('tab', { name: 'Transferências' }).click()
  await page
    .getByText(/Histórico do servidor:/)
    .waitFor({ state: 'detached', timeout: 10000 })

  await page.getByRole('button', { name: 'Perfil', exact: true }).click()
  await page.getByText('Usuários', { exact: true }).waitFor({ timeout: 10000 })
  check(
    (await page.getByText('Este aparelho', { exact: true }).count()) === 0 &&
      (await page.getByRole('button', { name: 'Sair deste aparelho' }).count()) === 0,
    'o Perfil no celular não deveria ter a seção Este aparelho',
  )
  await checkMobileFrame(page, 'Perfil', 'profile-scroll')
  check(
    (await page.getByRole('button', { name: 'Renomear', exact: true }).count()) === 1 &&
      (await page.getByText('Notebook da sala', { exact: true }).count()) > 0,
    'o Perfil deveria continuar com o nome e a edição do aparelho',
  )
  const mobileProfileControls = await Promise.all([
    controlMetrics(page.getByRole('button', { name: 'Renomear', exact: true })),
    controlMetrics(page.getByRole('button', { name: 'Sair', exact: true })),
    controlMetrics(page.getByRole('button', { name: 'Escolher Imagem' })),
  ])
  check(
    mobileProfileControls.every(
      (box) =>
        box &&
        Math.abs(box.height - controlHeight) <= 1 &&
        Math.abs(box.radius - controlRadius) <= 1,
    ),
    `no celular, os botões do Perfil deveriam ter o tamanho do card de navegação do desktop (${controlHeight} px / raio ${controlRadius}): ${JSON.stringify(mobileProfileControls)}`,
  )
  const [mobileProfileCardBox, mobileRenameBox, mobileSairBox] = await Promise.all([
    page.getByTestId('profile-card').boundingBox(),
    page.getByRole('button', { name: 'Renomear', exact: true }).boundingBox(),
    page.getByRole('button', { name: 'Sair', exact: true }).boundingBox(),
  ])
  check(
    Boolean(
      mobileProfileCardBox &&
        mobileRenameBox &&
        mobileSairBox &&
        mobileProfileCardBox.height <= 110 &&
        mobileRenameBox.x < mobileSairBox.x &&
        mobileRenameBox.x > mobileProfileCardBox.x + mobileProfileCardBox.width / 2 &&
        Math.abs(
          mobileSairBox.x +
            mobileSairBox.width -
            (mobileProfileCardBox.x + mobileProfileCardBox.width - 16),
        ) <= 2 &&
        Math.abs(
          mobileRenameBox.y +
            mobileRenameBox.height / 2 -
            (mobileSairBox.y + mobileSairBox.height / 2),
        ) <= 1 &&
        Math.abs(
          mobileSairBox.y +
            mobileSairBox.height / 2 -
            (mobileProfileCardBox.y + mobileProfileCardBox.height / 2),
        ) <= 2,
    ),
    `no celular, as ações de Perfil deveriam ser só ícones alinhados à direita na linha do cabeçalho: ${JSON.stringify({ mobileProfileCardBox, mobileRenameBox, mobileSairBox })}`,
  )
  check(
    (await page.getByText('Renomear', { exact: true }).count()) === 0 &&
      (await page.getByText('Sair', { exact: true }).count()) === 0 &&
      (await page.getByText('Aparelho ·', { exact: true }).count()) === 1,
    'no celular, o card de Perfil não deveria ter botões rotulados abaixo nem perder o aparelho',
  )
  check(
    (await page.getByText('Conta, aparelho e configurações').count()) === 0,
    'Perfil no celular não deveria repetir o título no conteúdo',
  )
  check(
    (await page.getByRole('button', { name: 'Aparência', exact: true }).count()) === 0 &&
      (await page.getByRole('button', { name: 'Sair', exact: true }).count()) === 1 &&
      (await page.getByRole('button', { name: 'Perfil', exact: true }).count()) === 1 &&
      (await page.getByRole('button', { name: 'Perfil', exact: true }).innerText()).trim() === 'A',
    'no celular, o topo deveria ter o avatar de Perfil e o Sair deveria ficar no card de perfil',
  )
  await page.getByRole('button', { name: 'Buscar arquivos' }).click()
  await page.waitForTimeout(320)
  const mobileHeaderSearch = page.getByPlaceholder('Buscar arquivos…')
  check(
    await mobileHeaderSearch.evaluate((element) => document.activeElement === element),
    'no celular, a lupa deveria abrir o input em foco, sem modal',
  )
  check(
    (await page.getByTestId('profile-scroll').isVisible()) &&
      (await page.getByText('Usuários', { exact: true }).count()) === 1 &&
      (await page.getByRole('tab', { name: 'Fotos', selected: false }).count()) === 1,
    'no celular, a busca do topo deveria manter a tela Perfil atual',
  )
  check(
    (await page.getByTestId('mobile-header').getByText('Cais', { exact: true }).isVisible()) &&
      (await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)),
    'no celular, a logo e o layout deveriam continuar visíveis com a busca aberta',
  )
  const [mobileSearchFieldBox, mobileSearchInputBox, mobileCloseSearchBox] = await Promise.all([
    page.getByTestId('header-search-field').boundingBox(),
    mobileHeaderSearch.boundingBox(),
    page.getByRole('button', { name: 'Fechar busca' }).boundingBox(),
  ])
  check(
    Boolean(
      mobileSearchFieldBox &&
        mobileCloseSearchBox &&
        mobileSearchFieldBox.width >= 185 &&
        Math.abs(mobileSearchFieldBox.height - controlHeight) <= 1 &&
        mobileSearchFieldBox.x + mobileSearchFieldBox.width <= mobileCloseSearchBox.x + 1,
    ),
    `no celular, o input deveria se abrir ao lado do ícone de busca no topo com largura utilizável e sem colapsar: ${JSON.stringify(mobileSearchFieldBox)}`,
  )
  check(
    Boolean(mobileSearchInputBox && mobileSearchInputBox.height >= 32),
    `no celular, o texto do campo de busca deveria manter altura utilizável: ${JSON.stringify(mobileSearchInputBox)}`,
  )
  await mobileHeaderSearch.fill('notas')
  await page.getByTestId('header-search-result-notas.md').waitFor({ timeout: 10000 })
  const mobileSearchPanel = await page.getByTestId('header-search-panel').boundingBox()
  check(
    Boolean(
      mobileSearchPanel &&
        mobileSearchFieldBox &&
        mobileSearchPanel.height < 430 &&
        mobileSearchPanel.y >= mobileSearchFieldBox.y + mobileSearchFieldBox.height &&
        mobileSearchPanel.y <= mobileSearchFieldBox.y + mobileSearchFieldBox.height + 10,
    ),
    `no celular, os resultados deveriam abrir abaixo do input de busca: ${JSON.stringify({ mobileSearchPanel, mobileSearchFieldBox })}`,
  )
  await checkSearchClearAlignment(page, 'mobile')
  await page.getByTestId('search-clear').click()
  check(
    (await mobileHeaderSearch.inputValue()) === '' &&
      (await mobileHeaderSearch.evaluate((element) => document.activeElement === element)),
    'no celular, o x da busca deveria limpar o campo e manter o foco',
  )
  await page.getByRole('button', { name: 'Fechar busca' }).click()
  await page.getByText('Usuários', { exact: true }).waitFor({ timeout: 5000 })
  check(
    (await page.getByRole('button', { name: 'Perfil', exact: true }).count()) === 1 &&
      (await page.getByRole('button', { name: 'Sair', exact: true }).count()) === 1,
    'no celular, o avatar de Perfil deveria voltar ao fechar a busca',
  )
  await page.getByText('Aparência', { exact: true }).waitFor({ timeout: 5000 })
  await page.getByText('Imagem padrão Nuvem', { exact: true }).waitFor({ timeout: 5000 })
  await checkThemeIsAlwaysLight(page, 'mobile')
  await page.getByRole('button', { name: 'Escolher imagem', exact: true }).waitFor({ timeout: 5000 })
  const profileOverflowInfo = await page.evaluate(() => {
    const overflow = document.documentElement.scrollWidth - window.innerWidth
    const offenders = Array.from(document.querySelectorAll('*'))
      .map((element) => {
        const rect = element.getBoundingClientRect()
        return { tag: element.tagName, text: (element.textContent || '').trim().slice(0, 60), left: rect.left, right: rect.right, width: rect.width }
      })
      .filter((item) => item.right > window.innerWidth + 1 || item.left < -1)
      .sort((a, b) => b.right - a.right)
      .slice(0, 8)
    return { overflow, offenders }
  })
  check(
    profileOverflowInfo.overflow <= 1,
    `a tela Perfil não deveria estourar horizontalmente em 360 px: ${JSON.stringify(profileOverflowInfo)}`,
  )
  check(
    (await page.getByText('Cloudflare Access', { exact: true }).count()) === 0 &&
      (await page.getByRole('button', { name: 'Configurar token' }).count()) === 0 &&
      (await page.getByText('Notificações', { exact: true }).count()) === 0,
    'o Perfil no celular não deveria exibir aviso do Cloudflare Access nem o card de Notificações',
  )

  // Falha da atualização automática do servidor aparece no toast pequeno de
  // avisos, sem a antiga faixa de aviso no conteúdo.
  updateStatus.last_status = 'download_falhou'
  await page.reload({ waitUntil: 'domcontentloaded' })
  const noticeToast = page.getByTestId('toast')
  await noticeToast.waitFor({ timeout: 15000 })
  const noticeText = (await noticeToast.innerText()).trim()
  check(
    noticeText.includes('Atualização automática: não foi possível baixar a release.') &&
      (await page.getByRole('button', { name: 'Detalhes', exact: true }).count()) === 0,
    `a falha da atualização automática deveria aparecer no toast pequeno: ${noticeText}`,
  )
  const noticeBox = await noticeToast.boundingBox()
  check(
    Boolean(noticeBox && noticeBox.height <= 48),
    `o toast de aviso deveria ser pequeno: ${JSON.stringify(noticeBox)}`,
  )
  updateStatus.last_status = 'up_to_date'

  // Exercita a troca de conta enquanto há leitura e dois envios em voo.
  await page.getByRole('tab', { name: 'Transferências' }).click()
  const [sessionTransferChooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByRole('button', { name: 'Novo envio' }).click(),
  ])
  await sessionTransferChooser.setFiles({
    name: 'transferir-sessao.txt', mimeType: 'text/plain', buffer: Buffer.from('sessão anterior'),
  })
  await page.getByRole('button', { name: 'Enviar para maria' }).click()
  for (let attempt = 0; attempt < 50 && !releaseTransferSession; attempt += 1) {
    await page.waitForTimeout(100)
  }
  check(typeof releaseTransferSession === 'function', 'Transferir deveria ter um PUT em voo')
  await page.getByRole('tab', { name: 'Arquivos' }).click()
  await page.getByTestId('files-item-notas.md').waitFor({ timeout: 10000 })
  await page.getByRole('button', { name: 'Novo', exact: true }).click()
  const [sessionChooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.getByText('Enviar foto, vídeo ou arquivo', { exact: true }).click(),
  ])
  await sessionChooser.setFiles({ name: 'qa-sessao.txt', mimeType: 'text/plain', buffer: Buffer.from('sessão') })
  for (let attempt = 0; attempt < 50 && !fileUploadReleases.has('qa-sessao.txt'); attempt += 1) {
    await page.waitForTimeout(100)
  }
  check(fileUploadReleases.has('qa-sessao.txt'), 'upload da sessão anterior deveria estar em voo')
  let downloadsAfterSwitch = 0
  page.on('download', () => { downloadsAfterSwitch += 1 })
  downloadPlans.set('notas.md', { headersDelay: 4000, bodyDelay: 500 })
  await page.getByTestId('files-item-notas.md').click({ button: 'right' })
  await page.getByTestId('files-context-menu').getByText('Baixar', { exact: true }).click()
  await page.getByTestId('files-item-notas.md').getByTestId('download-status').filter({ hasText: 'Preparando' }).waitFor()
  await page.getByRole('button', { name: 'Perfil', exact: true }).click()
  await page.getByRole('button', { name: 'Sair', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Sair', exact: true }).click()
  await page.getByPlaceholder('admin').fill('maria')
  await page.getByPlaceholder('Sua senha do Cais').fill('senha-de-teste-1234')
  await page.getByRole('button', { name: 'Entrar no Cais' }).click()
  await page.getByRole('tab', { name: 'Arquivos' }).click()
  fileUploadReleases.get('qa-sessao.txt')()
  releaseTransferSession()
  await page.getByTestId('files-item-notas.md').waitFor()
  await page.waitForTimeout(4700)
  check(!fileUploadCompletions.includes('qa-sessao.txt'), 'upload antigo concluiu após troca de conta')
  check(downloadsAfterSwitch === 0, 'download antigo foi entregue após troca de conta')
  check(await page.getByTestId('download-status').count() === 0, 'feedback antigo ficou visível na nova conta')
  check(oldTransferCompletionToken === 'Bearer cais_dt_teste', 'Transferir trocou a credencial do envio em voo')
  await page.getByRole('tab', { name: 'Transferências' }).click()
  check(await page.getByText('transferir-sessao.txt', { exact: true }).count() === 0, 'envio antigo apareceu no histórico de outra conta')
  console.log('[Sessão] Baixar, Arquivos e Transferir preservaram o isolamento na troca de conta')


  // Sem service worker o vídeo pequeno usa blob autenticado e o grande orienta a baixar.
  const fallbackContext = await browser.newContext({
    serviceWorkers: 'block',
    viewport: { width: 1280, height: 900 },
    locale: 'pt-BR',
  })
  const fallbackPage = await fallbackContext.newPage()
  const fallbackErrors = []
  fallbackPage.on('pageerror', (error) => fallbackErrors.push(String(error)))
  try {
    await fallbackPage.goto(base, { waitUntil: 'domcontentloaded' })
    await fallbackPage.getByText('Entrar no Cais').first().waitFor({ timeout: 15000 })
    await fallbackPage.getByPlaceholder('https://cais.exemplo.com').fill(base)
    await fallbackPage.getByPlaceholder('admin').fill('admin')
    await fallbackPage.getByPlaceholder('Sua senha do Cais').fill('senha-de-teste-1234')
    await fallbackPage.getByRole('button', { name: 'Entrar no Cais' }).click()
    await fallbackPage.getByTestId('photos-screen').waitFor({ timeout: 15000 })
    await fallbackPage.getByRole('tab', { name: 'Arquivos' }).click()
    await fallbackPage.getByText('notas.md').first().waitFor({ timeout: 15000 })
    videoDelayMs = 25
    await fallbackPage.getByText('Filme.webm', { exact: true }).last().click()
    await fallbackPage.waitForFunction(() => {
      const el = document.querySelector('video')
      return Boolean(
        el && el.readyState >= 2 && (el.currentSrc || el.src).startsWith('blob:'),
      )
    })
    console.log('[vídeo] sem service worker: vídeo pequeno abriu pelo blob autenticado')
    await fallbackPage.getByRole('button', { name: 'Fechar' }).last().click()
    const requestsBeforeLarge = videoRequests
    await fallbackPage.getByText('Grande.webm', { exact: true }).last().click()
    await fallbackPage.getByRole('button', { name: 'Tentar novamente' }).waitFor({ timeout: 10000 })
    check(
      (await fallbackPage.getByText(/use Baixar/).count()) === 1,
      'vídeo grande sem service worker deveria orientar a usar Baixar',
    )
    check(
      videoRequests === requestsBeforeLarge,
      'vídeo grande sem service worker não deveria começar o download',
    )
    console.log('[vídeo] sem service worker: vídeo grande recusado antes do download')
    await fallbackPage.getByRole('button', { name: 'Fechar' }).last().click()
    check(
      fallbackErrors.length === 0,
      `erros de runtime sem service worker: ${fallbackErrors.slice(0, 3).join(' | ')}`,
    )
  } finally {
    await fallbackContext.close()
  }

  // PWA: nova versão do service worker é aplicada sozinha, sem toast nem
  // botão "Recarregar".
  const swContext = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'pt-BR' })
  const swPage = await swContext.newPage()
  const swErrors = []
  swPage.on('pageerror', (error) => swErrors.push(String(error)))
  try {
    await swPage.goto(base, { waitUntil: 'domcontentloaded' })
    await swPage.getByText('Entrar no Cais').first().waitFor({ timeout: 15000 })
    await swPage.waitForFunction(async () => {
      if (!('serviceWorker' in navigator)) return false
      const registration = await navigator.serviceWorker.getRegistration()
      return Boolean(registration?.active && navigator.serviceWorker.controller)
    }, undefined, { timeout: 15000 })
    check(
      (await swPage.getByText(/Nova versão do Cais pronta/).count()) === 0 &&
        (await swPage.getByRole('button', { name: 'Recarregar', exact: true }).count()) === 0,
      'o PWA não deveria mostrar aviso nem botão de recarregar',
    )
    const signIn = swPage.getByText('Entrar no Cais').first()
    const beforeWarning = await signIn.boundingBox()
    const connection = swPage.getByTestId('toast').filter({ hasText: 'Sem conexão com o Cais.' })
    await swPage.evaluate(() => {
      window.dispatchEvent(new Event('offline'))
      window.dispatchEvent(new Event('offline'))
      window.dispatchEvent(new Event('cais:network-error'))
    })
    await connection.waitFor({ timeout: 5000 })
    const warningBox = await connection.boundingBox()
    const duringWarning = await signIn.boundingBox()
    check(await connection.count() === 1 && warningBox?.y > 650 && beforeWarning?.y === duringWarning?.y,
      'o aviso fica no host padrão sem repetição nem deslocar o login')
    await snap(swPage, '74-visual-toast-conexao.png')
    const health = swPage.waitForResponse((response) => response.url() === `${base}/health`)
    await connection.getByRole('button', { name: 'Tentar de novo', exact: true }).focus()
    await swPage.keyboard.press('Enter')
    check((await health).ok(), 'Tentar de novo consulta a saúde do servidor')
    await connection.waitFor({ state: 'hidden' })
    await swPage.evaluate(() => window.dispatchEvent(new Event('offline')))
    await connection.waitFor()
    await swPage.evaluate(() => window.dispatchEvent(new Event('online')))
    await connection.waitFor({ state: 'hidden' })
    await swPage.evaluate(() => window.dispatchEvent(new Event('offline')))
    await connection.waitFor()
    await connection.waitFor({ state: 'hidden', timeout: 8000 })
    await swPage.evaluate(() => window.dispatchEvent(new Event('offline')))
    check(!(await connection.isVisible()), 'o aviso expirado não volta no mesmo incidente')
    await swPage.evaluate(() => window.dispatchEvent(new Event('online')))
    console.log('[Conexão] toast inferior sem deslocamento, retry por teclado, reconexão e expiração sem repetição')
    swTestSuffix = '\n// e2e: nova versão do worker\n'
    const reloaded = swPage.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 })
    await swPage.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration()
      await registration?.update()
    })
    await reloaded
    await swPage.getByText('Entrar no Cais').first().waitFor({ timeout: 15000 })
    check(
      (await swPage.getByText(/Nova versão do Cais pronta/).count()) === 0 &&
        (await swPage.getByRole('button', { name: 'Recarregar', exact: true }).count()) === 0,
      'o PWA não deveria pedir recarregamento depois da atualização automática',
    )
    check(swErrors.length === 0, `erros de runtime no PWA: ${swErrors.slice(0, 3).join(' | ')}`)
  } finally {
    swTestSuffix = ''
    await swContext.close()
  }

  // A ponte Tauri é simulada. Os fluxos e a interface são os do bundle Expo.
  const windows = await browser.newContext({ viewport: { width: 800, height: 600 } })
  try {
    const desktopPage = await windows.newPage()
    const origin = 'http://tauri.localhost'
    await windows.grantPermissions(['local-network-access'], { origin })
    const { app: { security } } = JSON.parse(await readFile(
      new URL('../app/src-tauri/tauri.conf.json', import.meta.url), 'utf8'))
    const addStyleNonce = !security.dangerousDisableAssetCspModification?.includes('style-src')
    const nonce = 'dGVzdGUtdGF1cmktY3Nw'
    const csp = addStyleNonce
      ? security.csp.replace(/style-src[^;]+/, (directive) => `${directive} 'nonce-${nonce}'`)
      : security.csp
    const desktopErrors = []
    desktopPage.on('pageerror', (error) => desktopErrors.push(String(error)))
    desktopPage.on('console', (message) => {
      if (message.type() === 'error' && /content security policy/i.test(message.text())) {
        desktopErrors.push(message.text())
      }
    })
    await windows.route(`${origin}/**`, async (route) => {
      const upstream = new URL(route.request().url())
      const response = await route.fetch({ url: base + upstream.pathname + upstream.search })
      if (upstream.pathname !== '/' && upstream.pathname !== '/index.html') {
        return route.fulfill({ response })
      }
      const html = await response.text()
      await route.fulfill({
        response,
        headers: { ...response.headers(), 'content-security-policy': csp },
        body: addStyleNonce ? html.replace(/<style(?=[\s>])/g, `<style nonce="${nonce}"`) : html,
      })
    })
    await windows.addInitScript(() => {
      const callbacks = new Map()
      let nextCallback = 0
      let installerCached = false
      window.desktopUpdateOffline = true
      window.desktopUpdateDownloads = 0
      window.desktopCalls = []
      window.desktopBytes = []
      window.desktopPicker = 'cancel'
      window.desktopDestinations = []
      window.desktopDenied = false
      window.__TAURI_INTERNALS__ = {
        transformCallback(callback) {
          const id = ++nextCallback
          callbacks.set(id, callback)
          return id
        },
        unregisterCallback(id) { callbacks.delete(id) },
        async invoke(command, payload, options) {
          window.desktopCalls.push(command)
          if (command === 'check_windows_update') {
            const callback = callbacks.get(payload.progress.id)
            let index = 0
            try {
              if (window.desktopUpdateOffline) throw new Error('GitHub offline.')
              if (!installerCached) {
                window.desktopUpdateDownloads += 1
                callback({ index: index++, message: { state: 'downloading' } })
                await new Promise((resolve) => setTimeout(resolve, 450))
                installerCached = true
              }
              return { state: 'ready', version: '1.0.11' }
            } finally {
              callback({ index, end: true })
            }
          }
          if (command === 'install_windows_update') {
            await new Promise((resolve) => setTimeout(resolve, 250))
            return // NSIS cancelado na simulação.
          }
          if (command === 'list_local') {
            if (!payload.path) return [{ name: 'E:', path: 'E:\\', directory: true, size: 0, free: 512 * 1024 ** 2, total: 1024 ** 3 }]
            if (window.desktopDenied) throw new Error('Acesso negado à unidade.')
            return ['foto local.png', 'nota local.txt'].map((name) => ({
              name, path: `E:\\${name}`, directory: false, size: 8, modified_ms: name.startsWith("nota") ? 1700000000000 : 1750000000000,
            }))
          }
          if (command === 'read_local') return new TextEncoder().encode('conteudo').buffer
          if (command === 'choose_destination') {
            window.desktopDestinations.push(payload.name)
            if (window.desktopPicker === 'cancel') return null
            if (window.desktopPicker === 'conflict') throw new Error('Já existe um arquivo com esse nome.')
            return 'mock-ticket'
          }
          if (command === 'choose_download_folder') return window.desktopPicker === 'cancel' ? null : 'test-folder'
          if (command === 'reserve_download_file') {
            window.desktopDestinations.push(payload.name)
            window.batchBytes ??= {}
            window.batchBytes[payload.name] = []
            return payload.name
          }
          if (command === 'release_download_folder') return
          if (command === 'write_download') {
            const ticket = options?.headers?.['x-cais-download']
            if (window.batchBytes?.[ticket]) window.batchBytes[ticket].push(...payload)
            else window.desktopBytes.push(...payload)
          }
          if (command === 'finish_download' || command === 'discard_download' || command === 'write_download') return
          throw new Error(`comando inesperado: ${command}`)
        },
      }
    })
    await desktopPage.goto(origin, { waitUntil: 'domcontentloaded' })
    const signInButton = desktopPage.getByRole('button', { name: 'Entrar no Cais' })
    await signInButton.waitFor({ timeout: 10000 })
    const loginBox = await signInButton.boundingBox()
    check(loginBox?.y >= 0 && loginBox.y + loginBox.height <= 600,
      'o login precisa aparecer na janela inicial do Tauri')
    check(desktopErrors.length === 0, `erros de inicialização do Tauri: ${desktopErrors[0]}`)
    await snap(desktopPage, '78-windows-login-800.png')
    const updateWarning = desktopPage.getByTestId('toast').filter({ hasText: 'A atualização do Cais não pôde ser concluída.' })
    await updateWarning.waitFor()
    await snap(desktopPage, '76-windows-atualizacao-offline.png')
    await desktopPage.getByPlaceholder('https://cais.exemplo.com').fill(base)
    await desktopPage.getByPlaceholder('admin').fill('admin')
    await desktopPage.getByPlaceholder('Sua senha do Cais').fill('senha-de-teste-1234')
    await windows.route(`${base}/api/auth/device-login`, (route) => route.abort('connectionfailed'), { times: 1 })
    await desktopPage.getByRole('button', { name: 'Entrar no Cais' }).click()
    const desktopConnection = desktopPage.getByTestId('toast').filter({ hasText: 'Sem conexão com o Cais.' })
    const desktopHealth = desktopPage.waitForResponse((response) => response.url() === `${base}/health`)
    await desktopConnection.getByRole('button', { name: 'Tentar de novo' }).click()
    check((await desktopHealth).ok(), 'o retry no login Tauri deve consultar o servidor configurado')
    await desktopConnection.waitFor({ state: 'hidden' })
    console.log('[Windows simulado] retry após falha no login consultou /health do servidor informado')
    await desktopPage.getByRole('button', { name: 'Entrar no Cais' }).click()
    await desktopPage.getByTestId('photos-screen').waitFor()
    await desktopPage.getByRole('button',{name:'Perfil',exact:true}).click()
    await desktopPage.getByTestId('storage-card').waitFor()
    await snap(desktopPage, '78-windows-inicio-800.png')
    await desktopPage.setViewportSize({ width: 1280, height: 900 })
    const drive = desktopPage.getByTestId('storage-volume-E:')
    await drive.getByText(/512.*livres de 1.*50.0% usado/).waitFor()
    check(await drive.getByRole('progressbar').count() === 1, 'a unidade deve mostrar a utilização')
    await snap(desktopPage, '78-windows-armazenamento.png')
    await desktopPage.evaluate(() => { window.desktopDenied = true })
    await drive.click()
    await desktopPage.getByText('Acesso negado à unidade.').waitFor()
    await desktopPage.evaluate(() => { window.desktopDenied = false })
    await desktopPage.getByRole('button', { name: 'Tentar acessar a pasta' }).click()
    const localPhoto = desktopPage.getByTestId('local-item-foto local.png')
    const localNote = desktopPage.getByTestId('local-item-nota local.txt')
    await localPhoto.waitFor()
    const localButton = (name) => desktopPage.getByRole('button', { name, exact: true })
    check(await localPhoto.getAttribute('role') === 'button', 'sem checkbox antes da seleção')
    await localButton('Pasta anterior').click()
    const driveEntry = desktopPage.getByTestId('local-item-E:')
    await driveEntry.waitFor()
    await snap(desktopPage, 'unidades-1280.png')
    await desktopPage.setViewportSize({width:360,height:800}); await snap(desktopPage,'unidades-360.png'); await desktopPage.setViewportSize({width:1280,height:900})
    await driveEntry.click()
    await localPhoto.waitFor()
    await snap(desktopPage, '74-ponte-windows-pasta-local.png')
    const localGrid = await desktopPage.getByRole('button', { name: 'Ver em lista' }).count() > 0
    if (localGrid) await desktopPage.getByRole('button', { name: 'Ver em lista' }).click()
    await localPhoto.getByText('Imagem · 8 B').waitFor()
    await desktopPage.getByTestId('local-table-head').waitFor()
    await localButton('Tamanho').click()
    await localButton('Tamanho ↑').click()
    await localButton('Tamanho ↓').waitFor()
    await localButton('Modificado').click()
    check((await localNote.boundingBox()).y < (await localPhoto.boundingBox()).y, 'ordem pela data local')
    await snap(desktopPage, '74-ponte-windows-lista-local.png')
    await localButton('Selecionar itens').click()
    await localPhoto.click()
    await localNote.click()
    check(await localPhoto.getAttribute('aria-checked') === 'true', 'a seleção local usa o mesmo estado acessível de Arquivos')
    await desktopPage.getByRole('button', { name: 'Enviar 2 para dados' }).click()
    for (let attempt = 0; attempt < 40 && !fileUploadCompletions.includes('nota local.txt'); attempt += 1) {
      await desktopPage.waitForTimeout(100)
    }
    check(['foto local.png', 'nota local.txt'].every((file) => fileUploadCompletions.includes(file)),
      'ambos os arquivos locais simulados devem ser gravados na pasta remota')
    await desktopPage.getByRole('button', { name: 'Ver em grade' }).waitFor()
    await snap(desktopPage, '74-ponte-windows-envio.png')
    const item = desktopPage.getByTestId('files-item-notas.md')
    await item.waitFor()
    async function downloadFromItem() {
      await item.click({ button: 'right' })
      await desktopPage.getByTestId('files-context-menu').getByText(/^(Baixar|Tentar baixar novamente)$/).click()
    }
    downloadPlans.set('notas.md', { bodyDelay: 3500 })
    await downloadFromItem()
    await desktopPage.waitForFunction(() => window.desktopCalls.includes('choose_destination'))
    check(downloadPlans.has('notas.md'), 'cancelar o destino não deve pedir os bytes')
    await desktopPage.evaluate(() => { window.desktopPicker = 'conflict' })
    await downloadFromItem()
    await item.getByTestId('download-status').filter({ hasText: 'Já existe um arquivo com esse nome.' }).waitFor()
    check(downloadPlans.has('notas.md'), 'um destino em conflito não deve pedir os bytes')
    await desktopPage.evaluate(() => { window.desktopPicker = 'save' })
    await downloadFromItem()
    await item.getByTestId('download-status').filter({ hasText: /Baixando (49|50)%/ }).waitFor()
    await desktopPage.evaluate(() => { window.desktopUpdateOffline = false })
    await updateWarning.getByRole('button', { name: 'Tentar de novo' }).click()
    const updateDownload = desktopPage.getByTestId('toast').filter({ hasText: 'Baixando atualização do Cais' })
    await updateDownload.waitFor()
    await snap(desktopPage, '76-windows-atualizacao-download.png')
    const updateReady = desktopPage.getByTestId('toast').filter({ hasText: 'Atualização 1.0.11 pronta' })
    await updateReady.filter({ hasText: 'Aguardando transferências' }).waitFor()
    check(await updateReady.getByRole('button', { name: 'Abrir instalador' }).count() === 0,
      'o instalador não deve ficar disponível enquanto o download está ativo')
    await snap(desktopPage, '76-windows-atualizacao-aguardando.png')
    await updateReady.getByRole('button', { name: 'Abrir instalador' }).click()
    await desktopPage.getByTestId('toast').filter({ hasText: 'Instalador do Cais aberto' }).waitFor()
    await updateReady.getByRole('button', { name: 'Abrir instalador' }).waitFor()
    await desktopPage.evaluate(() => window.dispatchEvent(new Event('focus')))
    await desktopPage.evaluate(() => window.dispatchEvent(new Event('focus')))
    await updateReady.waitFor()
    await snap(desktopPage, '76-windows-atualizacao-pronta.png')
    const updater = await desktopPage.evaluate(() => ({
      downloads: window.desktopUpdateDownloads,
      installs: window.desktopCalls.filter((call) => call === 'install_windows_update').length,
    }))
    check(updater.downloads === 1 && updater.installs === 1,
      'cancelar e voltar deve manter o instalador em cache e não reabrir sozinho')
    console.log('[Windows simulado] atualização: offline, retry, espera, cancelamento e cache')
    await snap(desktopPage, '74-ponte-windows-gravacao.png')
    await item.getByTestId('download-status').filter({ hasText: 'Salvo no destino escolhido.' }).waitFor()
    const saved = await desktopPage.evaluate(() => ({
      bytes: window.desktopBytes,
      finished: window.desktopCalls.filter((call) => call === 'finish_download').length,
    }))
    check(saved.finished === 1 && Buffer.from(saved.bytes).toString() === 'conteúdo do teste de download',
      'o destino Windows simulado deve receber todos os bytes e gravar uma única vez')
    await snap(desktopPage, '74-ponte-windows-concluido.png')
    const batchNames = ['notas.md', 'Roteiro.pdf']
    const selectBatch = desktopPage.getByRole('button', { name: 'Selecionar itens' })
    await selectBatch.click()
    for (const name of batchNames) await desktopPage.getByTestId(`files-item-${name}`).click()
    downloadPlans.set('notas.md', { bodyDelay: 200 })
    await desktopPage.evaluate(() => {
      window.desktopPicker = 'cancel'
      window.desktopCalls = []
    })
    const toolbar = desktopPage.getByTestId('files-toolbar')
    const downloadSelected = toolbar.getByRole('button', { name: 'Baixar selecionados' })
    const desktopViewport = desktopPage.viewportSize()
    for (const viewport of [desktopViewport, { width: 360, height: 800 }]) {
      await desktopPage.setViewportSize(viewport)
      try {
        await desktopPage.waitForFunction(() => {
          const toolbar = document.querySelector('[data-testid="files-toolbar"]')
          const buttons = ['Baixar selecionados', 'Copiar selecionados', 'Mover selecionados']
            .map((label) => toolbar?.querySelector(`[aria-label="${label}"]`)?.getBoundingClientRect())
          const [download, copy, move] = buttons
          return download?.width && copy?.width && move?.width &&
            Math.abs(download.y - copy.y) <= 1 && Math.abs(download.y - move.y) <= 1 &&
            buttons.every((button) => button.left >= 0 && button.right <= window.innerWidth)
        }, undefined, { timeout: 5000 })
      } finally {
        await snap(desktopPage, `78-windows-arquivos-${viewport.width}.png`)
      }
    }
    await desktopPage.setViewportSize(desktopViewport)
    await downloadSelected.click()
    await desktopPage.waitForFunction(() => window.desktopCalls.length > 0)
    check(downloadPlans.has('notas.md'), 'cancelar o lote deve preservar os downloads que ainda não começaram')
    check((await desktopPage.evaluate(() => window.desktopCalls)).join(',') === 'choose_download_folder',
      'o cancelamento do primeiro destino deve interromper o lote')
    await desktopPage.evaluate(() => {
      window.desktopPicker = 'save'
      window.desktopCalls = []
      window.desktopBytes = []
      window.desktopDestinations = []
    })
    const filesBefore = fileDownloadHits.length
    downloadPlans.set('Roteiro.pdf', { error: true })
    await downloadSelected.click()
    await desktopPage.getByText('1 de 2 gravados · 1 falhou').waitFor()
    await desktopPage.getByRole('button', { name: 'Tentar novamente as falhas' }).click()
    await desktopPage.getByText('2 de 2 gravados', { exact: true }).waitFor()
    check(fileDownloadHits.slice(filesBefore).filter((name) => name === 'notas.md').length === 1 &&
      fileDownloadHits.slice(filesBefore).filter((name) => name === 'Roteiro.pdf').length === 2,
      'Arquivos deve repetir somente o arquivo que falhou')
    const batch = await desktopPage.evaluate(() => ({
      bytes: window.batchBytes,
      calls: window.desktopCalls,
      names: window.desktopDestinations,
    }))
    check([...new Set(batch.names)].sort().join(',') === batchNames.slice().sort().join(','),
      'o lote deve pedir o destino de cada arquivo selecionado')
    check(batch.calls.filter((call) => call === 'choose_download_folder').length === 2,
      'o lote de Arquivos deve usar um seletor por tentativa')
    for (const name of batchNames) {
      const expected = name === 'Roteiro.pdf' ? pdfBytes : Buffer.from('conteúdo do teste de download')
      check(Buffer.from(batch.bytes[name]).equals(expected), 'o lote deve gravar os bytes de ambos os arquivos')
    }
    await snap(desktopPage, '74-c2-windows-arquivos-total.png')
    await desktopPage.getByRole('button',{name:'Armazenamento local'}).click()
    await localPhoto.waitFor()
    await localPhoto.click({button:'right'})
    await desktopPage.getByRole('button',{name:'Selecionar',exact:true}).click()
    await desktopPage.getByRole('button',{name:'Cancelar seleção local'}).click()
    for (const width of [360, 1280]) {
      await desktopPage.setViewportSize({ width, height: width === 360 ? 800 : 900 })
      await desktopPage.emulateMedia({ colorScheme: 'dark' })
      await checkThemeIsAlwaysLight(desktopPage, 'Windows simulado')
      await localPhoto.waitFor()
      if (width === 360) {
        await localButton('Ordenar por Modificado (crescente)').click()
        await desktopPage.getByRole('radio', { name: 'Modificado' }).click()
      } else await localButton('Modificado ↑').waitFor()
      await desktopPage.waitForTimeout(320)
      await snap(desktopPage, 'dispositivo-lista-' + width + '.png')
      await localButton('Ver em grade').click()
      await desktopPage.waitForTimeout(320)
      await snap(desktopPage, 'dispositivo-grade-' + width + '.png')
      await localButton('Selecionar itens').click()
      await localPhoto.click()
      await snap(desktopPage, 'dispositivo-selecao-' + width + '.png')
      await localButton('Servidor').click()
      await item.waitFor()
      await snap(desktopPage, 'servidor-windows-' + width + '.png')
      await localButton('Armazenamento local').click()
      check(await localPhoto.getAttribute('aria-checked') === 'true', 'seleção preservada entre origens')
      await localButton('Cancelar seleção local').click()
      await localButton('Ver em lista').click()
    }
    await localButton('Servidor').click()
    await item.waitFor()
    console.log('[Windows simulado] navegação local em lista/grade, acesso negado, conflito, cancelamento e lote de dois downloads')
    const yesterday = new Date()
    yesterday.setDate(yesterday.getDate() - 1)
    yesterday.setHours(23, 59)
    const oldAvailable = yesterday.getTime()
    const datedReceived = (id, name, completed) => ({
      id, role: 'received', file_name: name,
      sender_name: 'maria', target_name: 'admin', status: 'received',
      mime_type: 'text/plain', size: 12, offset: 12,
      created_at_ms: completed - 1000, updated_at_ms: Date.now(),
      completed_at_ms: completed, received_at_ms: Date.now(),
      expires_at_ms: Date.now() + 3_600_000,
    })
    await desktopPage.evaluate(() => { window.desktopCalls = [] })
    const displaced = datedReceived('c1-yesterday-first', 'ontem-a.txt', oldAvailable)
    const dated = [
      ...Array.from({ length: 99 }, (_, index) => datedReceived(`c1-page-${index}`, `novo-${index}.txt`, Date.now() - index)),
      displaced,
      datedReceived('c1-yesterday-second', 'ontem-b.txt', oldAvailable - 1),
      { ...datedReceived('c2-sent', 'enviado.txt', oldAvailable), role: 'sent' },
      { ...datedReceived('c2-expired', 'expirado.txt', oldAvailable), expires_at_ms: Date.now() + 3_600_000 },
    ]
    transfers.unshift(...dated)
    paginateTransferHistory = true
    await desktopPage.getByRole('tab', { name: 'Transferências', exact: true }).click()
    const day = desktopPage.getByTestId(`received-day-${yesterday.toDateString()}`)
    await day.getByText('3 arquivos recebidos').waitFor()
    const refreshHistory = async () => {
      const response = desktopPage.waitForResponse((response) =>
        new URL(response.url()).pathname === '/api/share/transfers' &&
        !new URL(response.url()).searchParams.has('cursor'))
      await desktopPage.evaluate(() => window.dispatchEvent(new Event('online')))
      await response
    }
    transfers.splice(transfers.findIndex((item) => item.id === 'c2-expired'), 1)
    transfers.unshift(datedReceived('c2-new', 'novo-hoje.txt', Date.now()))
    historyTailDelay = 1200
    try {
      await refreshHistory()
      await desktopPage.waitForFunction((id) => document.querySelector(`[data-testid="${id}"] [aria-label="Baixar todos"]`)?.getAttribute('aria-disabled') === 'true', `received-day-${yesterday.toDateString()}`)
      await day.getByText('2 arquivos recebidos').waitFor()
      await day.getByRole('button', { name: 'Baixar todos' }).waitFor()
    } finally {
      historyTailDelay = 0
    }
    const tailBefore = historyTailRequests
    await refreshHistory()
    await desktopPage.waitForTimeout(250)
    check(historyTailRequests === tailBefore, 'uma fronteira igual deve reutilizar a cauda')
    const historyDownloadsBefore = transferDownloadHits.length
    await day.getByRole('button', { name: 'Baixar todos' }).click()
    await day.getByText('2 de 2 gravados', { exact: true }).waitFor()
    check(transferDownloadHits.slice(historyDownloadsBefore).sort().join(',') ===
      'c1-yesterday-first,c1-yesterday-second',
      'o lote inclui o antigo 100º uma vez, sem envios, expirados ou recebidos de outro dia')
    await desktopPage.evaluate(() => { window.desktopCalls = [] })
    downloadPlans.set('c1-yesterday-first', { bodyDelay: 1800 })
    downloadPlans.set('c1-yesterday-second', { bodyDelay: 1800 })
    await day.getByRole('button', { name: 'Baixar todos' }).click()
    await desktopPage.waitForFunction(() => window.desktopCalls.filter((call) => call === 'write_download').length >= 2)
    await day.getByRole('button', { name: 'Cancelar lote' }).click()
    await day.getByText('0 de 2 gravados · 2 cancelados').waitFor()
    check(!(await desktopPage.evaluate(() => window.desktopCalls.includes('finish_download'))),
      'cancelar as transferências em curso não deve gravar arquivos')
    await desktopPage.evaluate(() => { window.desktopCalls = [] })
    downloadPlans.set('c1-yesterday-second', { error: true })
    const retry = day.getByRole('button', { name: 'Tentar novamente as falhas' })
    await day.getByRole('button', { name: 'Retomar pendentes' }).click()
    await day.getByText('1 de 2 gravados · 1 falhou').waitFor()
    const hitsBeforeRetry = transferDownloadHits.length
    await retry.click()
    await day.getByText('2 de 2 gravados', { exact: true }).waitFor()
    const daily = await desktopPage.evaluate(() => ({
      count: window.desktopCalls.filter((call) => call === 'choose_download_folder').length,
      bytes: window.batchBytes,
    }))
    check(daily.count === 2 && transferDownloadHits.slice(hitsBeforeRetry).join(',') === 'c1-yesterday-second' && ['ontem-a.txt', 'ontem-b.txt'].every((name) =>
      Buffer.from(daily.bytes[name]).toString() === `conteúdo de ${name}`),
      'o lote do dia anterior deve incluir a página seguinte e gravar ambos os arquivos na pasta escolhida e repetir somente a falha')
    await snap(desktopPage, '74-c2-windows-recebidos-total.png')
    console.log('[Windows simulado] 103 recebidos paginados, disponibilidade anterior ao ACK e uma pasta por dia')
    await desktopPage.evaluate(() => { window.desktopCalls = [] })
    downloadPlans.set('c1-yesterday-first', { bodyDelay: 4000 })
    downloadPlans.set('c1-yesterday-second', { bodyDelay: 4000 })
    await day.getByRole('button', { name: 'Baixar todos' }).click()
    await desktopPage.waitForFunction(() => window.desktopCalls.filter((call) => call === 'write_download').length >= 2)
    await desktopPage.getByRole('button', { name: 'Perfil', exact: true }).click()
    await desktopPage.getByRole('button', { name: 'Sair', exact: true }).click()
    await desktopPage.getByRole('dialog').getByRole('button', { name: 'Sair', exact: true }).click()
    await desktopPage.getByPlaceholder('https://cais.exemplo.com').fill(base)
    await desktopPage.getByPlaceholder('admin').fill('maria')
    await desktopPage.getByPlaceholder('Sua senha do Cais').fill('senha-de-teste-1234')
    await desktopPage.getByRole('button', { name: 'Entrar no Cais' }).click()
    await desktopPage.getByRole('tab', { name: 'Transferências', exact: true }).click()
    await desktopPage.waitForFunction(() => window.desktopCalls.includes('release_download_folder'))
    const ended = await desktopPage.evaluate(() => window.desktopCalls)
    check(!ended.includes('finish_download') && ended.filter((command) => command === 'discard_download').length >= 2,
      'trocar de conta durante o lote deve descartar os dois temporários da sessão anterior')
    check(await day.count() === 0, 'o grupo antigo não deve aparecer na nova conta')
    console.log('[Windows simulado] troca de conta descartou o lote em curso')
    await desktopPage.setViewportSize({ width: 800, height: 600 })
    await desktopPage.reload({ waitUntil: 'domcontentloaded' })
    await desktopPage.getByTestId('photos-screen').waitFor()
    await desktopPage.getByRole('tab', { name: 'Transferências', exact: true }).click()
    await desktopPage.getByText('Histórico', { exact: true }).waitFor()
    await snap(desktopPage, '78-windows-sessao-transferir-800.png')
    check(desktopErrors.length === 0, `erros de runtime/CSP no Tauri: ${desktopErrors[0]}`)


  } finally {
    await windows.close()
  }

  const unexpectedErrors = errors.filter(
    (message) =>
      !message.includes('status of 400'),
  )
  check(
    unexpectedErrors.length === 0,
    `erros de runtime: ${unexpectedErrors.slice(0, 3).join(' | ')}`,
  )
  console.log('e2e ok')
} finally {
  await browser.close()
  server.close()
}
