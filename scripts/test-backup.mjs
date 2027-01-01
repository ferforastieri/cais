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
  async *files(folder, key, folders, report, since, inventory) {
    if (folder.id === 'excluded') throw Error('Origem indevida')
    if (revoked) throw Error('Permissão revogada')
    if (folder.id === 'bad') throw Error('Pasta ausente')
    const end = count
    inventory?.(end)
    for (let i = since ? Math.max(0, end - 50) : 0; i < end; i++) {
      yield {
        name: 'foto.jpg',
        id: 'dir' + i + '/foto.jpg',
        modified: 946684800000,
        async open() {
          stats.opens++
          globalThis.onOpen?.()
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
      if (globalThis.onUpload) await globalThis.onUpload()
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
  './backupFolders':
    'export const setGalleryActive=()=>{},galleryChanged=()=>globalThis.galleryEvent, files=globalThis.backupTest.files',
}
const nativeMocks = {
  'react-native': 'export const Platform={OS:"android"}',
  'expo-task-manager':
    'export const defineTask=(key,fn)=>globalThis.backupTest[key]=fn,isTaskRegisteredAsync=()=>globalThis.registered',
  'expo-background-task':
    'export const BackgroundTaskResult={Success:1,Failed:2},BackgroundTaskStatus={Available:2},getStatusAsync=()=>2,registerTaskAsync=()=>{if(globalThis.denied)throw Error();globalThis.registered=true}',
  'expo-notifications': 'export const registerTaskAsync=()=>{}',
  './inbox': 'export const syncInbox=()=>globalThis.inboxRuns++',
  './backup': 'export const syncBackup=(...args)=>globalThis.backupTest.sync(...args)',
}
const hooks = registerHooks({
  resolve(spec, ctx, next) {
    if (ctx.parentURL?.startsWith(src.href)) {
      if (ctx.parentURL.endsWith('/background.ts') && nativeMocks[spec])
        return {
          url: 'data:text/javascript,' + encodeURIComponent(nativeMocks[spec]),
          shortCircuit: true,
        }
      if (spec === './backup') return { url: new URL('backup.ts', src).href, shortCircuit: true }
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
    const start = performance.now()
    await client.syncBackup()
    console.log(
      'ms',
      name,
      Math.round(performance.now()),
      Math.round(performance.now() - start),
      'rss',
      process.memoryUsage().rss,
    )
    const s = client.snapshot(config)
    console.log(name, s.total, s.saved, JSON.stringify(stats))
    assert.deepEqual([s.total, s.saved], expected, s.errors.join(','))
    return s
  }
  assert.equal((await run('falhas', [12, 4])).errors.length, 8)
  await run('reinicio', [12, 4])
  assert.equal(stats.opens, 8)
  await module.syncBackup(config, true, true)
  assert.equal(module.snapshot(config).errors.length, 8)
  assert.equal(module.snapshot(config).saved, 4)
  broken = 0
  const recovered = await run('recuperacao', [12, 12])
  count++
  await module.syncBackup(config, true, true)
  assert.deepEqual(
    [
      module.snapshot(config).total,
      module.snapshot(config).saved,
      module.snapshot(config).incomplete,
    ],
    [13, 13, false],
  )
  assert.ok(module.snapshot(config).checked >= recovered.checked)
  count--
  await module.syncBackup(config, true, true)
  assert.deepEqual(
    [module.snapshot(config).total, module.snapshot(config).saved, saved.size],
    [12, 12, 13],
  )
  console.log('evento 12 → 13 → 12, servidor preservado')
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
  globalThis.inboxRuns = 0
  globalThis.backupTest.sync = module.syncBackup
  count++
  assert.equal(await globalThis.backupTest[bg.BACKGROUND_SYNC_TASK](), 1)
  assert.equal(module.snapshot(config).saved, count)
  assert.equal(globalThis.inboxRuns, 1)
  globalThis.galleryEvent = true
  count++
  assert.equal(await globalThis.backupTest[bg.BACKGROUND_SYNC_TASK](), 1)
  assert.equal(module.snapshot(config).saved, count)
  assert.equal(globalThis.inboxRuns, 1)
  globalThis.galleryEvent = false
  console.log('evento em segundo plano sem sincronizar caixa de entrada')
  const { localPage, timelinePair, rememberArchive } = await import(new URL('timeline.ts', src))
  for (const first of ['local', 'remote']) {
    const local = Promise.withResolvers(),
      remote = Promise.withResolvers()
    let changed = false
    const stale = timelinePair(local.promise, remote.promise, () => changed)
    if (first === 'local') local.resolve([{ id: -1 }])
    else remote.resolve([])
    await Promise.resolve()
    changed = true
    if (first === 'local') remote.resolve([{ id: 1 }])
    else local.resolve([])
    assert.equal(await stale, undefined)
    const pair = await timelinePair(Promise.resolve([]), Promise.resolve([{ id: 1 }]), () => false)
    assert.deepEqual([...pair.items, ...pair.rows], [{ id: 1 }])
    console.log('timeline sem quadro intermediário', first)
  }
  const signal = new AbortController().signal
  assert.equal((await localPage(config, '', signal, false)).length, 0)
  const first = await localPage(config, '', signal, true)
  assert.equal(first.length, 100)
  const savedItem = first.find((p) => p.digest)
  assert.ok(savedItem)
  await rememberArchive(config, [{digest:savedItem.digest, archived:true}])
  assert.ok(!(await localPage(config,'',signal,true)).some(p=>p.digest===savedItem.digest))
  assert.ok((await localPage(config,'',signal,true,{},false,true)).some(p=>p.digest===savedItem.digest && p.archived))
  await rememberArchive(config, [{digest:savedItem.digest, archived:false}])
  assert.ok((await localPage(config,'',signal,true)).some(p=>p.digest===savedItem.digest))
  const last = first.at(-1)
  const second = await localPage(
    config,
    'after=1&taken=' + last.taken + '&local=' + last.id,
    signal,
    true,
  )
  assert.equal(second.length, 100)
  assert.equal(
    first.some((x) => second.some((y) => x.id === y.id)),
    false,
  )
  count++
  assert.equal((await localPage(config, '', signal, false)).length, 1)
  stats = { opens: 0, requests: 0, batches: 0, read: 0, sent: 0, control: 0 }
  const start = performance.now()
  await module.syncBackup(config, true, true)
  console.log(
    'evento',
    JSON.stringify(stats),
    'ms',
    performance.now() - start,
    'rss',
    process.memoryUsage().rss,
  )
  assert.equal(stats.opens, 1)
  assert.equal(stats.requests, 3)
  assert.equal((await localPage(config, '', signal, false)).length, 0)
  count++
  globalThis.onUpload = async () => {
    globalThis.onUpload = null
    count++
    await Promise.all(Array.from({ length: 8 }, () => module.syncBackup(config, true, true)))
  }
  await module.syncBackup(config, true, true)
  assert.equal(saved.size, count)
  assert.equal(stats.opens, 3)
  revoked = true
  assert.equal((await localPage(config, '', signal, true)).length, 0)
  revoked = false
  assert.equal((await localPage({ ...config, deviceId: 'other' }, '', signal, true)).length, 0)
  disk.set(module.scope(config), JSON.stringify({ ...prefs, folders: [] }))
  count++
  await module.syncBackup(config, true, true)
  assert.equal(saved.size, count - 1)
  disk.set(module.scope(config), JSON.stringify(prefs))
  const sent = stats.sent
  globalThis.onOpen = () =>
    disk.set(module.scope(config), JSON.stringify({ ...prefs, folders: [] }))
  await module.syncBackup(config, true, true)
  assert.equal(stats.sent, sent)
  assert.match(module.snapshot(config).errors[0], /Sessão alterada/)
  delete globalThis.onOpen
  hooks.deregister()
})

test('iOS sem DOM: álbum removido durante paginação nunca expõe o fallback global', async () => {
  let albums = [{ id: 'a' }],
    pages = 0,
    opened = 0
  globalThis.window = globalThis
  globalThis.mediaMock = {
    albums: async () => albums,
    page: () => {
      pages++
      if (pages === 2) albums = []
      return {
        assets: [{ id: albums.length ? 'permitida' : 'privada', filename: 'foto.jpg' }],
        totalCount: 2,
        endCursor: '1',
        hasNextPage: pages === 1,
      }
    },
    info: () => {
      opened++
    },
  }
  const adapters = {
    ...mocks,
    'react-native': 'export const Platform={OS:"ios"}',
    'expo-modules-core': 'export const requireOptionalNativeModule=()=>null',
    'expo-file-system': 'export class File{}',
    './uploadSource': 'export const sourceFromExpoFile=()=>{}',
    'expo-media-library/legacy': `export const getPermissionsAsync=()=>({granted:true}),getAlbumsAsync=globalThis.mediaMock.albums,getAssetsAsync=globalThis.mediaMock.page,SortBy={},getAssetInfoAsync=globalThis.mediaMock.info`,
  }
  const loader = registerHooks({
    resolve(spec, ctx, next) {
      if (ctx.parentURL?.startsWith(src.href)) {
        if (adapters[spec])
          return {
            url: 'data:text/javascript,' + encodeURIComponent(adapters[spec]),
            shortCircuit: true,
          }
        if (['./backup', './backupIndex'].includes(spec))
          return { url: new URL(spec + '.ts', src).href, shortCircuit: true }
      }
      return next(spec, ctx)
    },
  })
  try {
    const { watchOnline } = await import(new URL('timeline.ts?ios', src))
    watchOnline(() => assert.fail())()
    const { files } = await import(new URL('backupFolders.ts?ios', src))
    const album = { id: 'a', name: 'Câmera' }
    const iterator = files(album, 'test', [album], () => {})
    const first = (await iterator.next()).value
    assert.equal(first.id, 'permitida')
    await assert.rejects(iterator.next(), /revogado/)
    await assert.rejects(first.open(), /revogado/)
    await assert.rejects(files(album, 'test', [album], () => {}).next(), /revogado/)
    assert.equal(pages, 2)
    assert.equal(opened, 0)
  } finally {
    loader.deregister()
    delete globalThis.window
    delete globalThis.mediaMock
  }
})
