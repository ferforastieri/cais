import { createServer } from 'node:http'

/// Harness falso mínimo do `opencode serve` para os testes e2e.
///
/// Cobre só o que o Cais usa: health, sessão, prompt, eventos SSE, resposta de
/// permissão, interrupção e remoção. Nenhuma chave de modelo existe aqui.

const SESSION_ID = 'ses_e2e'
const OPENING_EVENTS = [
  {
    type: 'session.next.text.delta',
    data: { delta: 'Olá do harness.' },
    durable: { seq: 1 },
  },
  {
    type: 'permission.v2.asked',
    data: {
      id: 'per_e2e',
      sessionID: SESSION_ID,
      action: 'write',
      resources: ['ola.txt'],
      metadata: { command: 'echo ola > ola.txt', tool: 'write' },
      source: 'tool:write',
    },
    durable: { seq: 2 },
  },
]
const CLOSING_EVENTS = [
  {
    type: 'session.next.text.ended',
    data: { text: 'Olá do harness.' },
    durable: { seq: 3 },
  },
  {
    type: 'session.next.step.ended',
    data: { finish: 'stop' },
    durable: { seq: 4 },
  },
]

function sse(response, events) {
  for (const event of events) {
    response.write(`data: ${JSON.stringify(event)}\n\n`)
  }
}

function json(response, status, body) {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
    connection: 'close',
  })
  response.end(payload)
}

function readBody(request) {
  return new Promise((resolve) => {
    const chunks = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
  })
}

/// Sobe o harness falso e devolve a URL e uma função de parada.
export async function startHarness(port) {
  const requests = []
  let openEventResponse = null
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname
    const method = request.method ?? 'GET'
    requests.push(`${method} ${path}`)
    await readBody(request)

    if (path === '/__requests') {
      json(response, 200, { requests })
      return
    }

    if (path === '/api/health' || path === '/global/health') {
      json(response, 200, { healthy: true })
      return
    }

    if (path === '/api/session' && method === 'POST') {
      json(response, 200, { data: { id: SESSION_ID } })
      return
    }

    if (path === `/api/session/${SESSION_ID}/prompt` && method === 'POST') {
      json(response, 200, { data: { id: 'msg_e2e' } })
      return
    }

    if (path === `/api/session/${SESSION_ID}/event`) {
      response.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      })
      sse(response, OPENING_EVENTS)
      openEventResponse = response
      return
    }

    if (path === `/api/session/${SESSION_ID}/permission/per_e2e/reply`) {
      if (openEventResponse) {
        sse(openEventResponse, CLOSING_EVENTS)
        openEventResponse.end()
        openEventResponse = null
      }
      response.writeHead(204, { connection: 'close' })
      response.end()
      return
    }

    if (path === `/api/session/${SESSION_ID}/interrupt`) {
      if (openEventResponse) {
        sse(openEventResponse, [
          {
            type: 'session.next.step.ended',
            data: { finish: 'stopped' },
            durable: { seq: 3 },
          },
        ])
        openEventResponse.end()
        openEventResponse = null
      }
      response.writeHead(204, { connection: 'close' })
      response.end()
      return
    }

    if (path === `/api/session/${SESSION_ID}` && method === 'DELETE') {
      response.writeHead(204, { connection: 'close' })
      response.end()
      return
    }

    json(response, 404, { error: 'rota desconhecida no harness falso' })
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })

  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}
