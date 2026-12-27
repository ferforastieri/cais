import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import {
  CLOUDFLARE_ACCESS_INVALID_TOKEN_MESSAGE,
  CLOUDFLARE_ACCESS_REJECTED_MESSAGE,
  CLOUDFLARE_ACCESS_REQUIRED_MESSAGE,
  cloudflareAccessBlockMessage,
  cloudflareAccessHeaders,
  isCloudflareAccessBlock,
  isCloudflareAccessBlockResponse,
  parseAccessToken,
  sameOrigin,
} from '../app/src/cloudflareAccessCore.ts'

test('aceita o token colado como duas linhas, com LF ou CRLF', () => {
  assert.deepEqual(
    parseAccessToken('CF-Access-Client-Id: client-id-123\nCF-Access-Client-Secret: secret-456'),
    { clientId: 'client-id-123', clientSecret: 'secret-456' },
  )
  assert.deepEqual(
    parseAccessToken('CF-Access-Client-Id: client-id-123\r\nCF-Access-Client-Secret: secret-456\r\n'),
    { clientId: 'client-id-123', clientSecret: 'secret-456' },
  )
})

test('aceita as linhas separadas por espaço quando o teclado colapsa a quebra', () => {
  assert.deepEqual(
    parseAccessToken('CF-Access-Client-Id: client-id-123 CF-Access-Client-Secret: secret-456'),
    { clientId: 'client-id-123', clientSecret: 'secret-456' },
  )
})

test('aceita o par client-id:client-secret e ignora espaços nas pontas', () => {
  assert.deepEqual(parseAccessToken('  client-id-123 : secret-456  '), {
    clientId: 'client-id-123',
    clientSecret: 'secret-456',
  })
})

test('recusa token incompleto ou em formato inválido', () => {
  assert.equal(parseAccessToken(''), null)
  assert.equal(parseAccessToken('CF-Access-Client-Id: só-id'), null)
  assert.equal(parseAccessToken('CF-Access-Client-Id: id\nCF-Access-Client-Secret:'), null)
  assert.equal(parseAccessToken('id-sem-secret'), null)
  assert.equal(parseAccessToken(':secret'), null)
  assert.equal(parseAccessToken('id:'), null)
  assert.equal(parseAccessToken('linha1\nlinha2'), null)
})

test('gera os dois cabeçalhos do Access e não gera nada com token inválido', () => {
  assert.deepEqual(cloudflareAccessHeaders({ token: 'id:secret' }), {
    'CF-Access-Client-Id': 'id',
    'CF-Access-Client-Secret': 'secret',
  })
  assert.deepEqual(cloudflareAccessHeaders({ token: 'inválido' }), {})
})

test('comparação de origem restringe o token ao mesmo esquema, host e porta', () => {
  assert.equal(sameOrigin('https://drive.fer.tec.br/api', 'https://drive.fer.tec.br'), true)
  assert.equal(sameOrigin('https://drive.fer.tec.br', 'https://drive.fer.tec.br:443/outra'), true)
  assert.equal(sameOrigin('https://drive.fer.tec.br', 'http://drive.fer.tec.br'), false)
  assert.equal(sameOrigin('https://drive.fer.tec.br', 'https://evil.example'), false)
  assert.equal(sameOrigin('https://drive.fer.tec.br', 'https://drive.fer.tec.br.evil.example'), false)
  assert.equal(sameOrigin('https://drive.fer.tec.br', 'não-é-url'), false)
})

test('reconhece redirecionamento, HTML e 401/403 sem JSON do Cais', () => {
  assert.equal(
    isCloudflareAccessBlock({
      status: 302,
      location: 'https://time.cloudflareaccess.com/cdn-cgi/access/login/drive',
    }),
    true,
  )
  assert.equal(
    isCloudflareAccessBlock({ status: 200, finalUrl: 'https://time.cloudflareaccess.com/login' }),
    true,
  )
  assert.equal(
    isCloudflareAccessBlock({ status: 200, contentType: 'text/html; charset=utf-8', data: '<html></html>' }),
    true,
  )
  assert.equal(isCloudflareAccessBlock({ status: 401, data: { error: 'senha inválida' } }), false)
  assert.equal(isCloudflareAccessBlock({ status: 403, data: { error: 'sem permissão' } }), false)
  assert.equal(isCloudflareAccessBlock({ status: 401, data: '' }), true)
  assert.equal(isCloudflareAccessBlock({ status: 403, data: '<html>Forbidden</html>' }), true)
  assert.equal(isCloudflareAccessBlock({ status: 200, data: { roots: [] } }), false)
})

test('download de arquivo HTML comum não é confundido com bloqueio do Access', () => {
  assert.equal(
    isCloudflareAccessBlock({
      status: 200,
      contentType: 'text/html',
      data: '<html><body>meu arquivo</body></html>',
      expectJson: false,
    }),
    false,
  )
  assert.equal(
    isCloudflareAccessBlock({
      status: 200,
      contentType: 'text/html',
      data: '<html><title>Cloudflare Access</title></html>',
      expectJson: false,
    }),
    true,
  )
  assert.equal(
    isCloudflareAccessBlock({ status: 401, data: '', expectJson: false }),
    true,
  )
})

test('isCloudflareAccessBlockResponse lê o status, cabeçalhos e corpo clonado', async () => {
  const caisError = new Response(JSON.stringify({ error: 'senha inválida' }), {
    status: 401,
    headers: { 'content-type': 'application/json' },
  })
  assert.equal(await isCloudflareAccessBlockResponse(caisError, { expectJson: true }), false)

  const caisPayload = new Response(JSON.stringify({ roots: [] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
  assert.equal(await isCloudflareAccessBlockResponse(caisPayload, { expectJson: true }), false)

  const htmlBlock = new Response('<!doctype html><title>Cloudflare Access</title>', {
    status: 403,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  })
  assert.equal(await isCloudflareAccessBlockResponse(htmlBlock, { expectJson: true }), true)

  const htmlFile = new Response('<html><body>arquivo do usuário</body></html>', {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  })
  assert.equal(await isCloudflareAccessBlockResponse(htmlFile, { expectJson: true }), true)
  assert.equal(await isCloudflareAccessBlockResponse(htmlFile, { expectJson: false }), false)

  const forbiddenWithoutJson = new Response('', { status: 403 })
  assert.equal(await isCloudflareAccessBlockResponse(forbiddenWithoutJson, { expectJson: true }), true)

  const opaqueRedirect = {
    status: 0,
    headers: new Headers(),
    url: '',
    type: 'opaqueredirect',
    clone() {
      throw new Error('sem corpo')
    },
  }
  assert.equal(await isCloudflareAccessBlockResponse(opaqueRedirect, { expectJson: true }), true)
})

test('mensagem distingue token recusado de token ausente', () => {
  assert.equal(cloudflareAccessBlockMessage(true), CLOUDFLARE_ACCESS_REJECTED_MESSAGE)
  assert.equal(cloudflareAccessBlockMessage(false), CLOUDFLARE_ACCESS_REQUIRED_MESSAGE)
  assert.match(CLOUDFLARE_ACCESS_INVALID_TOKEN_MESSAGE, /CF-Access-Client-Id/)
  assert.match(CLOUDFLARE_ACCESS_INVALID_TOKEN_MESSAGE, /CF-Access-Client-Secret/)
})

test('fluxo HTTP simulado do Access: sem token bloqueia, token errado recusa e token certo passa', async () => {
  const expectedId = 'id-teste'
  const expectedSecret = 'secret-teste'
  let authorizedRequests = 0
  const server = createServer((req, res) => {
    const authorized =
      req.headers['cf-access-client-id'] === expectedId &&
      req.headers['cf-access-client-secret'] === expectedSecret
    if (!authorized) {
      if (req.headers['cf-access-client-id']) {
        res.writeHead(403, { 'content-type': 'text/html; charset=utf-8' })
        res.end('<html><title>Cloudflare Access</title><body>Forbidden</body></html>')
      } else {
        res.writeHead(302, {
          location: 'https://time.cloudflareaccess.com/cdn-cgi/access/login/teste',
        })
        res.end()
      }
      return
    }
    authorizedRequests += 1
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ status: 'ok', version: '0.1.18' }))
      return
    }
    if (req.url === '/api/auth/device-login') {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Usuário ou senha inválidos.' }))
      return
    }
    if (req.url?.startsWith('/api/roots/')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ root: 'dados', entries: [] }))
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'não encontrado' }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const blocked = await fetch(`${base}/health`, { redirect: 'manual' })
    assert.equal(blocked.status, 302)
    assert.equal(await isCloudflareAccessBlockResponse(blocked, { expectJson: true }), true)
    assert.match(cloudflareAccessBlockMessage(false), /bloqueou o acesso/)

    const rejected = await fetch(`${base}/health`, {
      redirect: 'manual',
      headers: cloudflareAccessHeaders({ token: 'id-errado:secret-errado' }),
    })
    assert.equal(rejected.status, 403)
    assert.equal(await isCloudflareAccessBlockResponse(rejected, { expectJson: true }), true)
    assert.match(cloudflareAccessBlockMessage(true), /recusou o token/)

    const headers = cloudflareAccessHeaders({ token: `${expectedId}:${expectedSecret}` })
    assert.equal(sameOrigin(base, 'http://127.0.0.1:1'), false)
    const health = await fetch(`${base}/health`, { headers })
    assert.equal(health.status, 200)
    assert.equal(await isCloudflareAccessBlockResponse(health, { expectJson: true }), false)
    assert.deepEqual(await health.json(), { status: 'ok', version: '0.1.18' })

    const loginFailure = await fetch(`${base}/api/auth/device-login`, {
      method: 'POST',
      headers,
    })
    assert.equal(loginFailure.status, 401)
    assert.equal(await isCloudflareAccessBlockResponse(loginFailure, { expectJson: true }), false)

    const listing = await fetch(`${base}/api/roots/dados/entries`, { headers })
    assert.equal(listing.status, 200)
    assert.equal(await isCloudflareAccessBlockResponse(listing, { expectJson: true }), false)
    assert.equal(authorizedRequests, 3)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})
