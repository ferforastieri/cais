import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

const src = new URL('../app/src/', import.meta.url)
const config = { serverUrl: 'https://synthetic.invalid', deviceId: 'test', token: 'test' }
const disk = new Map()
const saved = new Set()
let count = 12,
  broken = 8,
  stats,
  offline = false,
  revoked = false
globalThis.backupTest = {
  config,
  storage: { getItem: (key) => disk.get(key), setItem: (key, value) => disk.set(key, value) },
  async *files(folder) {
    if (revoked) throw Error('Permissão revogada')
    if (folder.id === 'bad') throw Error('Pasta ausente')
    for (let i = 0; i < count; i++) {
      yield {
        name: 'foto.jpg',
        id: 'dir' + i + '/foto.jpg',
        modified: 946684800000,
        async open() {
          stats.opens++
          if (i < broken) throw Error('Leitura')
          return {
            size: 4096,
            async slice() {
              stats.read += 4096
              const bytes = new Uint8Array(4096)
              new DataView(bytes.buffer).setUint32(0, i)
              return bytes
            },
          }
        },
      }
    }
  },
  async fetch(url, init) {
    stats.requests++
    if (offline || stats.requests === globalThis.stopAt) throw Error('offline')
    if (url.endsWith('/check')) {
      const { digests } = JSON.parse(init.body)
      assert.ok(digests.length <= 128)
      stats.control += Buffer.byteLength(init.body)
      stats.batches++
      return Response.json(digests.filter((d) => saved.has(d)))
    }
    if (!init.method) return Response.json({ enabled: true, owner: 1 })
    const q = new URL(url).searchParams
    assert.equal(q.get('modified'), '946684800000')
    const id = q.get('digest')
    if (init.body) {
      stats.sent += init.body.length
      saved.add(id)
    }
    return Response.json({ saved: saved.has(id), offset: saved.has(id) ? 4096 : 0 })
  },
}
const mocks = {
  '@react-native-async-storage/async-storage': 'export default globalThis.backupTest.storage',
  'react-native': 'export const Platform={OS:"web"}',
  'expo-network': 'export const unused=0',
  './storage': 'export const loadConfig=()=>globalThis.backupTest.config, accountScope=()=>"test"',
  './api': 'export const authHeadersForConfig=()=>({}),serverFetch=globalThis.backupTest.fetch',
  './backupFolders': 'export const files=globalThis.backupTest.files',
}
const nativeMocks = {
  'react-native': 'export const Platform={OS:"android"}',
  'expo-task-manager':
    'export const defineTask=(key,fn)=>globalThis.backupTest[key]=fn,isTaskRegisteredAsync=()=>globalThis.registered',
  'expo-background-task':
    'export const BackgroundTaskResult={Success:1,Failed:2},BackgroundTaskStatus={Available:2},getStatusAsync=()=>2,registerTaskAsync=()=>{if(globalThis.denied)throw Error();globalThis.registered=true}',
  'expo-notifications': 'export const registerTaskAsync=()=>{}',
  './inbox': 'export const syncInbox=()=>{}',
  './backup': 'export const syncBackup=()=>globalThis.backupTest.sync()',
}
const hooks = registerHooks({
  resolve(spec, ctx, next) {
    if (ctx.parentURL?.startsWith(src.href)) {
      if (ctx.parentURL.endsWith('/background.ts') && nativeMocks[spec])
        return {
          url: 'data:text/javascript,' + encodeURIComponent(nativeMocks[spec]),
          shortCircuit: true,
        }
      if (spec === './backupIndex')
        return { url: new URL('backupIndex.ts', src).href, shortCircuit: true }
      if (mocks[spec])
        return {
          url: 'data:text/javascript,' + encodeURIComponent(mocks[spec]),
          shortCircuit: true,
        }
    }
    return next(spec, ctx)
  },
})
test('fila independente da tela, retomada, lotes e perda no destino', async () => {
  const prefs = {
    owner: 1,
    active: true,
    folders: [
      { id: 'a', name: 'A' },
      { id: 'b', name: 'B' },
    ],
  }
  const module = await import(new URL('backup.ts', src))
  disk.set(module.scope(config), JSON.stringify(prefs))
  async function run(name, expected) {
    const client = await import(new URL('backup.ts?' + name, src))
    stats = { opens: 0, requests: 0, batches: 0, read: 0, sent: 0, control: 0 }
    await client.syncBackup()
    const s = client.snapshot(config)
    console.log(name, s.total, s.saved, JSON.stringify(stats))
    assert.deepEqual([s.total, s.saved], expected, s.errors.join(','))
    return s
  }
  assert.equal((await run('falhas', [12, 4])).errors.length, 8)
  await run('reinicio', [12, 4])
  assert.equal(stats.opens, 8)
  broken = 0
  await run('recuperacao', [12, 12])
  count = 4096
  await run('carga', [4096, 4096])
  await run('inalterados', [4096, 4096])
  assert.deepEqual([stats.opens, stats.requests, stats.sent], [0, 33, 0])
  count++
  await run('novo', [4097, 4097])
  assert.deepEqual([stats.opens, stats.requests, stats.sent], [1, 35, 4096])
  saved.delete(saved.values().next().value)
  await run('perda', [4097, 4097])
  assert.equal(stats.sent, 4096)
  offline = true
  assert.ok((await run('offline', [4097, 4097])).errors.length)
  offline = false
  revoked = true
  await run('revogado', [4097, 0])
  assert.equal(stats.opens, 0)
  revoked = false
  prefs.folders.unshift({ id: 'bad', name: 'Ausente' })
  disk.set(module.scope(config), JSON.stringify(prefs))
  assert.ok((await run('pasta', [4097, 4097])).errors.length)
  prefs.folders.shift()
  disk.set(module.scope(config), JSON.stringify(prefs))
  count = 4100
  globalThis.stopAt = 35
  const interrupted = await run('interrompido', [4100, 4097])
  assert.ok(interrupted.errors.length)
  globalThis.stopAt = undefined
  await run('retomada', [4100, 4100])
  const bg = await import(new URL('background.ts', src))
  globalThis.denied = true
  await bg.registerBackgroundTasks()
  assert.equal(bg.scheduled(), false)
  globalThis.denied = false
  await bg.registerBackgroundTasks()
  assert.equal(bg.scheduled(), true)
  globalThis.backupTest.sync = module.syncBackup
  count++
  assert.equal(await globalThis.backupTest[bg.BACKGROUND_SYNC_TASK](), 1)
  assert.equal(module.snapshot(config).saved, count)
  hooks.deregister()
})
