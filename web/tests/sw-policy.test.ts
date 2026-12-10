// @vitest-environment node
import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'

// @ts-expect-error script .mjs used by the build, without a declaration file
import { createOfflineHtml, createServiceWorkerSource } from '../scripts/sw-source.mjs'

const ORIGIN = 'https://cais.test'
const CACHE = 'cais-shell-test'
const PRECACHE = ['/', '/assets/app.js', '/icons/icon-192.png']

class FakeResponse {
  body: string
  status: number
  ok: boolean
  headers: Map<string, string>

  constructor(body = '', init: { status?: number; headers?: Record<string, string> } = {}) {
    this.body = body
    this.status = init.status ?? 200
    this.ok = this.status >= 200 && this.status < 300
    this.headers = new Map(
      Object.entries(init.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]),
    )
  }

  clone(): FakeResponse {
    return new FakeResponse(this.body, {
      status: this.status,
      headers: Object.fromEntries(this.headers),
    })
  }
}

type FakeRequest = {
  method: string
  url: string
  mode?: string
}

function pathOf(key: string | { url: string }): string {
  const raw = typeof key === 'string' ? key : key.url
  return new URL(raw, ORIGIN).pathname
}

function harness({
  files = {} as Record<string, string>,
  fetchImpl = vi.fn(async () => new FakeResponse('net')),
  oldCache = false,
} = {}) {
  const stores = new Map<string, Map<string, FakeResponse>>()
  stores.set(
    CACHE,
    new Map(Object.entries(files).map(([path, body]) => [path, new FakeResponse(body)])),
  )
  if (oldCache) {
    stores.set('cais-shell-old', new Map([['/', new FakeResponse('velho')]]))
  }

  const puts: string[] = []
  const addAlls: string[][] = []

  function openCache(name: string) {
    if (!stores.has(name)) {
      stores.set(name, new Map())
    }
    const store = stores.get(name)!
    return {
      async addAll(paths: string[]) {
        addAlls.push(paths)
        for (const path of paths) {
          store.set(pathOf(path), new FakeResponse(`precache:${path}`))
        }
      },
      async match(key: string | { url: string }) {
        return store.get(pathOf(key)) ?? null
      },
      async put(key: string | { url: string }, response: FakeResponse) {
        puts.push(pathOf(key))
        store.set(pathOf(key), response)
      },
    }
  }

  const caches = {
    async open(name: string) {
      return openCache(name)
    },
    async keys() {
      return [...stores.keys()]
    },
    async delete(name: string) {
      return stores.delete(name)
    },
  }

  const listeners = new Map<string, (event: never) => void>()
  const claim = vi.fn(async () => undefined)
  const self = {
    location: { origin: ORIGIN },
    addEventListener(type: string, listener: (event: never) => void) {
      listeners.set(type, listener)
    },
    clients: { claim },
  }

  const source = createServiceWorkerSource({
    version: 'test',
    precache: PRECACHE,
    offline: createOfflineHtml(),
  })
  runInNewContext(source, {
    self,
    caches,
    fetch: fetchImpl,
    Response: FakeResponse,
    URL,
    Set,
    JSON,
    Promise,
  })

  async function lifecycle(type: 'install' | 'activate') {
    const promises: Promise<unknown>[] = []
    const event = { waitUntil: (promise: Promise<unknown>) => promises.push(promise) }
    listeners.get(type)!(event as never)
    await Promise.all(promises)
  }

  function fetchEvent(request: FakeRequest) {
    let responded: Promise<FakeResponse> | undefined
    const event = {
      request,
      respondWith(promise: Promise<FakeResponse>) {
        responded = promise
      },
      waitUntil() {
        return undefined
      },
    }
    listeners.get('fetch')!(event as never)
    return responded
  }

  return { stores, puts, addAlls, fetchImpl, claim, lifecycle, fetchEvent }
}

describe('política do service worker', () => {
  it('não intercepta requisições de terceiros', () => {
    const sw = harness()
    const response = sw.fetchEvent({ method: 'GET', url: 'https://outro.test/x', mode: 'cors' })
    expect(response).toBeUndefined()
    expect(sw.puts).toEqual([])
  })

  it('não intercepta nem guarda GET desconhecido na mesma origem', () => {
    const sw = harness()
    const response = sw.fetchEvent({ method: 'GET', url: `${ORIGIN}/portal`, mode: 'cors' })
    expect(response).toBeUndefined()
    expect(sw.puts).toEqual([])
  })

  it('serve asset do build pelo precache, sem rede', async () => {
    const sw = harness({ files: { '/assets/app.js': 'asset-v1' } })
    const response = await sw.fetchEvent({
      method: 'GET',
      url: `${ORIGIN}/assets/app.js`,
      mode: 'cors',
    })
    expect(response?.body).toBe('asset-v1')
    expect(sw.fetchImpl).not.toHaveBeenCalled()
    expect(sw.puts).toEqual([])
  })

  it('navegação online usa a rede e não sobrescreve o shell guardado', async () => {
    const sw = harness({
      files: { '/': 'shell-v1' },
      fetchImpl: vi.fn(async () => new FakeResponse('html-v2')),
    })
    const response = await sw.fetchEvent({ method: 'GET', url: `${ORIGIN}/`, mode: 'navigate' })
    expect(response?.body).toBe('html-v2')
    expect(sw.puts).toEqual([])
    expect((sw.stores.get(CACHE)?.get('/'))?.body).toBe('shell-v1')
  })

  it('navegação offline usa o shell guardado', async () => {
    const sw = harness({
      files: { '/': 'shell-v1' },
      fetchImpl: vi.fn(async () => {
        throw new TypeError('offline')
      }),
    })
    const response = await sw.fetchEvent({ method: 'GET', url: `${ORIGIN}/`, mode: 'navigate' })
    expect(response?.body).toBe('shell-v1')
  })

  it('sem shell devolve a página offline com CSP e sem enquadramento', async () => {
    const sw = harness({
      files: {},
      fetchImpl: vi.fn(async () => {
        throw new TypeError('offline')
      }),
    })
    const response = await sw.fetchEvent({ method: 'GET', url: `${ORIGIN}/`, mode: 'navigate' })
    expect(response?.status).toBe(503)
    expect(response?.headers.get('content-security-policy')).toContain("default-src 'none'")
    expect(response?.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    expect(response?.headers.get('x-frame-options')).toBe('DENY')
    expect(response?.headers.get('referrer-policy')).toBe('no-referrer')
    expect(response?.body).toContain('Tentar de novo')
    expect(response?.body).not.toContain('onclick')
  })

  it('install precacheia exatamente a lista do build', async () => {
    const sw = harness()
    await sw.lifecycle('install')
    expect(sw.addAlls).toEqual([PRECACHE])
  })

  it('activate apaga os caches antigos e assume os clientes', async () => {
    const sw = harness({ oldCache: true })
    await sw.lifecycle('activate')
    expect(sw.stores.has('cais-shell-old')).toBe(false)
    expect(sw.stores.has(CACHE)).toBe(true)
    expect(sw.claim).toHaveBeenCalledOnce()
  })
})
