/// Fonte do service worker. O build injeta a versão, a lista de precache e a
/// página offline; os testes de `web/tests/sw-policy.test.ts` executam este
/// mesmo texto para conferir a política de cache.
export function createOfflineHtml() {
  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0d6172">
<meta name="referrer" content="no-referrer">
<title>Cais — offline</title>
<style>
  :root { color-scheme: light dark; }
  html, body { height: 100%; margin: 0; }
  body { display: grid; place-items: center; background: #e7edf1; color: #101b23;
    font: 15px/1.5 system-ui, -apple-system, 'Segoe UI', sans-serif; padding: 24px;
    padding-top: max(24px, env(safe-area-inset-top)); padding-bottom: max(24px, env(safe-area-inset-bottom)); }
  @media (prefers-color-scheme: dark) { body { background: #080f14; color: #e6eef3; } }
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
  return `/* Gerado por web/scripts/build-sw.mjs. Não edite no dist. */
const VERSION = ${JSON.stringify(version)};
const CACHE = 'cais-shell-' + VERSION;
const PRECACHE = ${JSON.stringify(precache, null, 2)};
const PRECACHE_PATHS = new Set(PRECACHE);
const OFFLINE_HTML = ${JSON.stringify(offline)};

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(PRECACHE);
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

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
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
