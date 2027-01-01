/// Fonte do service worker. O build injeta a versão, a lista de precache e a
/// página offline; o gerador em `scripts/build-sw.mjs` executa este mesmo texto
/// para conferir a política de cache.
export function createOfflineHtml() {
  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#eef4fb">
<meta name="referrer" content="no-referrer">
<title>Cais — offline</title>
<style>
  :root { color-scheme: light; }
  html, body { height: 100%; margin: 0; }
  body { display: grid; place-items: center; background: #eef4fb; color: #0e1b2c;
    font: 15px/1.5 system-ui, -apple-system, 'Segoe UI', sans-serif; padding: 24px;
    padding-top: max(24px, env(safe-area-inset-top)); padding-bottom: max(24px, env(safe-area-inset-bottom)); }
  main { max-width: 26rem; }
  h1 { margin: 0 0 8px; font-size: 20px; }
  p { margin: 0 0 16px; opacity: .75; }
  a { display: inline-flex; align-items: center; min-height: 44px; padding: 0 18px;
    border: 1px solid currentColor; border-radius: 4px; color: inherit;
    font-weight: 600; text-decoration: none; }
</style>
</head>
<body>
<main>
  <h1>Cais está offline</h1>
  <p>O servidor não respondeu. O aplicativo abriu a última versão guardada; pastas e arquivos precisam de conexão.</p>
  <a href="/">Tentar de novo</a>
</main>
</body>
</html>`
}

export function createServiceWorkerSource({ version, precache, offline }) {
  return `/* Gerado por scripts/build-sw.mjs. Não edite no dist. */
const VERSION = ${JSON.stringify(version)};
const CACHE = 'cais-shell-' + VERSION;
const PRECACHE = ${JSON.stringify(precache, null, 2)};
const PRECACHE_PATHS = new Set(PRECACHE);
const OFFLINE_HTML = ${JSON.stringify(offline)};

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(PRECACHE);
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((key) => key.startsWith('cais-shell-') && key !== CACHE)
        .map((key) => caches.delete(key)),
    );
    await self.clients.claim();
  })());
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
  if (event.data && event.data.type === 'STOP_VIDEO' && typeof event.data.preview === 'string') {
    stopVideo(event.data.preview);
  }
});

async function cachedShell() {
  const cache = await caches.open(CACHE);
  return (await cache.match('/')) || null;
}

function offlineResponse() {
  return new Response(OFFLINE_HTML, {
    status: 503,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer',
      'permissions-policy': 'camera=(), microphone=(), geolocation=()',
    },
  });
}

const activeVideo = new Map();

function stopVideo(preview) {
  const controllers = activeVideo.get(preview);
  if (!controllers) return;
  activeVideo.delete(preview);
  for (const controller of controllers) controller.abort();
}

// Ask the initiating tab for the open preview on each range, including after
// worker restarts. No credential in the URL, worker storage or Cache API.
async function streamVideo(event, preview) {
  const client = await self.clients.get(event.clientId);
  if (!client) return Response.error();
  const channel = new MessageChannel();
  const source = await new Promise((resolve) => {
    const timeout = setTimeout(() => resolve(null), 5000);
    channel.port1.onmessage = ({ data }) => {
      clearTimeout(timeout);
      resolve(data);
    };
    client.postMessage({ preview }, [channel.port2]);
  });
  channel.port1.close();
  if (!source) return Response.error();
  const target = new URL(source.path, self.location.origin);
  const file = target.pathname.startsWith('/api/roots/') && target.pathname.endsWith('/raw');
  const photo = /^[/]api[/]photos[/][0-9]+[/]original$/.test(target.pathname);
  if (target.origin !== self.location.origin || !(file || photo)) return Response.error();
  const headers = new Headers(source.headers);
  const range = event.request.headers.get('range');
  if (range) headers.set('range', range);
  const controller = new AbortController();
  let controllers = activeVideo.get(preview);
  if (!controllers) {
    controllers = new Set();
    activeVideo.set(preview, controllers);
  }
  controllers.add(controller);
  const release = () => {
    controllers.delete(controller);
    if (controllers.size === 0 && activeVideo.get(preview) === controllers) activeVideo.delete(preview);
  };
  event.request.signal.addEventListener('abort', () => controller.abort(), { once: true });
  let upstream;
  try {
    upstream = await fetch(target, {
      headers, signal: controller.signal, cache: 'no-store',
      // O cookie da sessão do Cloudflare Access (e o cookie HttpOnly do Cais)
      // seguem apenas para o mesmo alvo já validado acima. O Bearer continua
      // vindo do cabeçalho da aba; nenhum credencial fica na URL ou no cache.
      credentials: 'same-origin', redirect: 'error', mode: 'same-origin',
    });
  } catch {
    release();
    return Response.error();
  }
  if (!upstream.body) {
    release();
    return upstream;
  }
  // Stop pulling from the server as soon as the player stops consuming, and
  // abort the upstream request when the tab closes the preview.
  const reader = upstream.body.getReader();
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    release();
  };
  const body = new ReadableStream({
    async pull(stream) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          finish();
          stream.close();
        } else {
          stream.enqueue(value);
        }
      } catch (error) {
        finish();
        stream.error(error);
      }
    },
    cancel() {
      finish();
      controller.abort();
      reader.cancel().catch(() => undefined);
    },
  });
  return new Response(body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: upstream.headers,
  });
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/__cais_video/') && request.destination === 'video') {
    event.respondWith(streamVideo(event, url.pathname));
    return;
  }
  if (url.pathname === '/sw.js' || url.pathname === '/api' || url.pathname.startsWith('/api/')) return;
  if (url.pathname === '/health' || url.pathname === '/version') return;

  // A navegação é network-first, mas nunca grava no cache em runtime: um
  // portal de wifi ou proxy não consegue envenenar o shell guardado.
  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        return await fetch(request);
      } catch {
        return (await cachedShell()) || offlineResponse();
      }
    })());
    return;
  }

  // Negue por padrão. Só caminhos do próprio build entram no cache, e o cache
  // já foi preenchido no install; nada de GET arbitrário vira shell.
  if (!PRECACHE_PATHS.has(url.pathname)) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const cached = await cache.match(url.pathname);
    if (cached) return cached;
    return fetch(request);
  })());
});
`
}
