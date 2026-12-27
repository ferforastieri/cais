import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { registerHooks } from 'node:module'

/**
 * Exercita o cliente real do app (api.ts + cloudflareAccess.ts) em Node com
 * shims de react-native/expo para provar o fluxo HTTP contra um Access falso:
 * sem token bloqueia, token errado recusa, token certo passa por login,
 * health, listagem, raw e upload, e outra origem não recebe os cabeçalhos.
 */

const secureStore = new Map()
const virtualModules = {
  'virtual:react-native': `export const Platform = { OS: 'android' }; export default { OS: 'android' };`,
  'virtual:expo-fetch': `export const fetch = (...args) => globalThis.fetch(...args);`,
  'virtual:expo-secure-store': `
    const store = globalThis.__CAIS_TEST_SECURE_STORE__;
    export async function getItemAsync(key) { return store.has(key) ? store.get(key) : null; }
    export async function setItemAsync(key, value) { store.set(key, String(value)); }
    export async function deleteItemAsync(key) { store.delete(key); }
  `,
  'virtual:async-storage': `
    const store = new Map();
    const api = {
      async getItem(key) { return store.has(key) ? store.get(key) : null; },
      async setItem(key, value) { store.set(key, String(value)); },
      async removeItem(key) { store.delete(key); },
    };
    export default api;
  `,
}

globalThis.__CAIS_TEST_SECURE_STORE__ = secureStore

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'react-native') return { url: 'virtual:react-native', shortCircuit: true }
    if (specifier === 'expo/fetch') return { url: 'virtual:expo-fetch', shortCircuit: true }
    if (specifier === 'expo-secure-store') return { url: 'virtual:expo-secure-store', shortCircuit: true }
    if (specifier === '@react-native-async-storage/async-storage') {
      return { url: 'virtual:async-storage', shortCircuit: true }
    }
    if (specifier.startsWith('.') && !/\.[a-z0-9]+$/i.test(specifier)) {
      return nextResolve(`${specifier}.ts`, context)
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url in virtualModules) {
      return { format: 'module', source: virtualModules[url], shortCircuit: true }
    }
    return nextLoad(url, context)
  },
})

const api = await import('../app/src/api.ts')
const access = await import('../app/src/cloudflareAccess.ts')

const TOKEN = 'cliente-teste:segredo-teste'
const EXPECTED_ID = 'cliente-teste'
const EXPECTED_SECRET = 'segredo-teste'

function addAccessGuard(req, res) {
  const id = req.headers['cf-access-client-id']
  const secret = req.headers['cf-access-client-secret']
  if (id === EXPECTED_ID && secret === EXPECTED_SECRET) return true
  if (id || secret) {
    res.writeHead(403, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<html><title>Cloudflare Access</title><body>Forbidden</body></html>')
  } else {
    res.writeHead(302, {
      location: 'https://time.cloudflareaccess.com/cdn-cgi/access/login/drive',
    })
    res.end()
  }
  return false
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks)))
  })
}

function json(res, payload, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(payload))
}

test('fluxo real do cliente: login, health, listagem, raw e upload atrás do Access', async () => {
  let protectedHits = 0
  let lanHits = 0
  let lanSawAccessHeaders = false

  const protectedServer = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (!addAccessGuard(req, res)) return
    protectedHits += 1
    if (url.pathname === '/health') {
      return json(res, { status: 'ok', version: '0.1.18' })
    }
    if (url.pathname === '/api/auth/device-login' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
      if (body.password !== 'senha-certa') {
        return json(res, { error: 'Usuário ou senha inválidos.' }, 401)
      }
      return json(res, {
        token: 'cais_dt_teste',
        device: {
          id: 'device-teste',
          username: 'admin',
          name: 'Aparelho de teste',
          platform: 'android',
          app_version: '0.1.18',
          push_enabled: false,
          current: true,
          created_at_ms: 1,
          last_seen_ms: 2,
        },
        user: { username: 'admin', role: 'admin' },
      })
    }
    if (url.pathname === '/api/roots') {
      return json(res, { roots: [{ name: 'dados', read_only: false }] })
    }
    if (url.pathname === '/api/roots/dados/raw') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      return res.end('arquivo-ok')
    }
    if (url.pathname === '/api/roots/dados/uploads' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
      return json(res, {
        upload_id: 'up1',
        root: 'dados',
        path: body.path,
        size: body.size,
        offset: 0,
        expires_at_ms: Date.now() + 60_000,
      })
    }
    if (url.pathname === '/api/uploads/up1' && req.method === 'PATCH') {
      const body = await readBody(req)
      return json(res, {
        upload_id: 'up1',
        root: 'dados',
        path: 'x.bin',
        size: 9,
        offset: body.length,
        expires_at_ms: Date.now() + 60_000,
      })
    }
    if (url.pathname === '/api/uploads/up1/complete' && req.method === 'POST') {
      return json(res, {
        path: 'x.bin',
        name: 'x.bin',
        kind: 'file',
        size: 9,
        modified_ms: Date.now(),
      })
    }
    return json(res, { error: 'não encontrado' }, 404)
  })

  const lanServer = createServer((req, res) => {
    lanHits += 1
    if (req.headers['cf-access-client-id'] || req.headers['cf-access-client-secret']) {
      lanSawAccessHeaders = true
    }
    if (req.url === '/api/roots') return json(res, { roots: [{ name: 'lan', read_only: false }] })
    if (req.url === '/health') return json(res, { status: 'ok', version: '0.1.18' })
    return json(res, { error: 'não encontrado' }, 404)
  })

  await new Promise((resolve) => protectedServer.listen(0, '127.0.0.1', resolve))
  await new Promise((resolve) => lanServer.listen(0, '127.0.0.1', resolve))
  const protectedUrl = `http://127.0.0.1:${protectedServer.address().port}`
  const lanUrl = `http://127.0.0.1:${lanServer.address().port}`

  try {
    api.configureApi(null)
    await access.clearCloudflareAccess()

    // Sem token: o 302 do Access vira erro claro, não HTML.
    await assert.rejects(
      () => api.checkHealth(protectedUrl),
      (error) =>
        error instanceof api.ApiFailure &&
        error.code === 'cloudflare_access' &&
        error.message === access.CLOUDFLARE_ACCESS_REQUIRED_MESSAGE,
    )
    await assert.rejects(
      () =>
        api.deviceLogin({
          serverUrl: protectedUrl,
          username: 'admin',
          password: 'senha-certa',
          name: 'Teste',
          platform: 'android',
          appVersion: '0.1.18',
        }),
      (error) =>
        error instanceof api.ApiFailure &&
        error.code === 'cloudflare_access' &&
        error.message === access.CLOUDFLARE_ACCESS_REQUIRED_MESSAGE,
    )

    // Token em formato inválido nem sai para a rede.
    const hitsBeforeInvalid = protectedHits
    await assert.rejects(
      () =>
        api.deviceLogin(
          {
            serverUrl: protectedUrl,
            username: 'admin',
            password: 'senha-certa',
            name: 'Teste',
            platform: 'android',
            appVersion: '0.1.18',
          },
          { accessToken: 'sem-separador' },
        ),
      (error) =>
        error instanceof api.ApiFailure &&
        error.code === 'cloudflare_access' &&
        error.message === access.CLOUDFLARE_ACCESS_INVALID_TOKEN_MESSAGE,
    )
    assert.equal(protectedHits, hitsBeforeInvalid)

    // Token errado: erro de token recusado, sem gravar segredo.
    await assert.rejects(
      () =>
        api.deviceLogin(
          {
            serverUrl: protectedUrl,
            username: 'admin',
            password: 'senha-certa',
            name: 'Teste',
            platform: 'android',
            appVersion: '0.1.18',
          },
          { accessToken: 'id-errado:secret-errado' },
        ),
      (error) =>
        error instanceof api.ApiFailure &&
        error.code === 'cloudflare_access' &&
        error.message === access.CLOUDFLARE_ACCESS_REJECTED_MESSAGE,
    )
    assert.equal(secureStore.size, 0)

    // Token certo no login explícito (antes de salvar).
    const login = await api.deviceLogin(
      {
        serverUrl: protectedUrl,
        username: 'admin',
        password: 'senha-certa',
        name: 'Teste',
        platform: 'android',
        appVersion: '0.1.18',
      },
      { accessToken: TOKEN },
    )
    assert.equal(login.token, 'cais_dt_teste')

    // Credencial inválida no login chega como erro JSON do Cais, não Access.
    await assert.rejects(
      () =>
        api.deviceLogin(
          {
            serverUrl: protectedUrl,
            username: 'admin',
            password: 'senha-errada',
            name: 'Teste',
            platform: 'android',
            appVersion: '0.1.18',
          },
          { accessToken: TOKEN },
        ),
      (error) => error instanceof api.ApiFailure && error.status === 401 && error.code === 'erro',
    )

    // Salva no cofre (SecureStore) associado à origem e configura a API.
    await access.saveCloudflareAccess({ baseUrl: `${protectedUrl}/api`, token: TOKEN })
    assert.equal(secureStore.size, 1)
    assert.deepEqual(JSON.parse(secureStore.values().next().value), {
      baseUrl: protectedUrl,
      token: TOKEN,
    })
    const stored = await access.loadCloudflareAccess()
    assert.equal(stored.baseUrl, protectedUrl)
    api.configureApi({ serverUrl: protectedUrl, token: 'cais_dt_teste' })

    // authHeaders passa a mandar Bearer + os dois cabeçalhos do Access.
    assert.deepEqual(api.authHeaders(), {
      Authorization: 'Bearer cais_dt_teste',
      'CF-Access-Client-Id': EXPECTED_ID,
      'CF-Access-Client-Secret': EXPECTED_SECRET,
    })

    // Health e listagem passam pelo Access sem token explícito.
    assert.deepEqual(await api.checkHealth(protectedUrl), { version: '0.1.18' })

    // /health explicitamente com token também passa.
    assert.deepEqual(await api.checkHealth(protectedUrl, TOKEN), { version: '0.1.18' })

    const roots = await api.getJson('/api/roots')
    assert.deepEqual(roots, { roots: [{ name: 'dados', read_only: false }] })

    // Download/preview bruto pelo serverFetch com authHeaders.
    const raw = await api.serverFetch(`${protectedUrl}/api/roots/dados/raw`, {
      headers: api.authHeaders(),
    })
    assert.equal(raw.status, 200)
    assert.equal(await raw.text(), 'arquivo-ok')

    // Upload em bloco pelo fluxo real de uploadFile.
    const progress = []
    const payload = new TextEncoder().encode('123456789')
    const uploaded = await api.uploadFile(
      'dados',
      'x.bin',
      {
        name: 'x.bin',
        size: payload.length,
        type: 'application/octet-stream',
        lastModified: Date.now(),
        async slice(start, end) {
          return new Blob([payload.slice(start, end)], { type: 'application/octet-stream' })
        },
      },
      'overwrite',
      (offset, total) => progress.push([offset, total]),
    )
    assert.equal(uploaded.path, 'x.bin')
    assert.deepEqual(progress, [
      [0, 9],
      [9, 9],
    ])

    // Outra origem (LAN) não recebe os cabeçalhos, mesmo com token salvo.
    api.configureApi({ serverUrl: lanUrl, token: 'cais_dt_teste' })
    const lanHeaders = api.authHeaders()
    assert.equal(lanHeaders['CF-Access-Client-Id'], undefined)
    assert.equal(lanHeaders['CF-Access-Client-Secret'], undefined)
    const lanRoots = await api.getJson('/api/roots')
    assert.deepEqual(lanRoots, { roots: [{ name: 'lan', read_only: false }] })
    const lanRaw = await api.serverFetch(`${lanUrl}/api/roots`, { headers: api.authHeaders() })
    assert.equal(lanRaw.status, 200)
    const lanHeadersFromConfig = await api.authHeadersForConfig({
      serverUrl: lanUrl,
      token: 'cais_dt_teste',
    })
    assert.equal(lanHeadersFromConfig['CF-Access-Client-Id'], undefined)
    assert.equal(lanSawAccessHeaders, false)
    assert.ok(lanHits >= 2)

    // Volta à origem protegida e remove o token: bloqueia de novo com erro claro.
    api.configureApi({ serverUrl: protectedUrl, token: 'cais_dt_teste' })
    await access.clearCloudflareAccess()
    assert.equal(secureStore.size, 0)
    assert.equal(api.authHeaders()['CF-Access-Client-Id'], undefined)
    await assert.rejects(
      () => api.getJson('/api/roots'),
      (error) =>
        error instanceof api.ApiFailure &&
        error.code === 'cloudflare_access' &&
        error.message === access.CLOUDFLARE_ACCESS_REQUIRED_MESSAGE,
    )
    assert.ok(protectedHits >= 9)
  } finally {
    api.configureApi(null)
    await new Promise((resolve) => protectedServer.close(resolve))
    await new Promise((resolve) => lanServer.close(resolve))
  }
})
