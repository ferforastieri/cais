import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const dist = fileURLToPath(new URL('../dist/', import.meta.url))

function walk(directory) {
  const files = []
  for (const name of readdirSync(directory)) {
    const full = join(directory, name)
    const stat = statSync(full)
    if (stat.isDirectory()) {
      files.push(...walk(full))
    } else {
      files.push(full)
    }
  }
  return files
}

const files = walk(dist).filter((file) => !file.endsWith(`${sep}sw.js`))
const hash = createHash('sha256')
for (const file of files.sort()) {
  hash.update(relative(dist, file))
  hash.update(readFileSync(file))
}
const version = hash.digest('hex').slice(0, 16)

const precache = [
  '/',
  '/manifest.webmanifest',
  '/favicon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/maskable-512.png',
  '/icons/apple-touch-icon.png',
  ...files
    .map((file) => '/' + relative(dist, file).split(sep).join('/'))
    .filter((path) => path.startsWith('/assets/')),
]

const offline = `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0d6172">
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
  button { min-height: 44px; padding: 0 18px; border: 1px solid currentColor; border-radius: 4px;
    background: transparent; color: inherit; font: inherit; font-weight: 600; cursor: pointer; }
</style>
</head>
<body>
<main>
  <h1>Cais está offline</h1>
  <p>O servidor não respondeu. O aplicativo abriu a última versão guardada; pastas e arquivos precisam de conexão.</p>
  <button type="button" onclick="location.reload()">Tentar de novo</button>
</main>
</body>
</html>`

const source = `/* Gerado por web/scripts/build-sw.mjs. Não edite no dist. */
const VERSION = __VERSION__;
const CACHE = 'cais-shell-' + VERSION;
const PRECACHE = __PRECACHE__;
const OFFLINE_HTML = __OFFLINE__;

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
  return (await cache.match('/')) || (await cache.match('/index.html'));
}

function offlineResponse() {
  return new Response(OFFLINE_HTML, {
    status: 503,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname === '/sw.js' || url.pathname.startsWith('/api/')) return;
  if (url.pathname === '/health' || url.pathname === '/version') return;

  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const response = await fetch(request);
        if (response.ok) {
          const cache = await caches.open(CACHE);
          await cache.put('/', response.clone());
        }
        return response;
      } catch {
        return (await cachedShell()) || offlineResponse();
      }
    })());
    return;
  }

  if (url.pathname.startsWith('/assets/') || url.pathname.startsWith('/icons/')) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const cached = await cache.match(request);
      if (cached) return cached;
      const response = await fetch(request);
      if (response.ok) await cache.put(request, response.clone());
      return response;
    })());
    return;
  }

  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const cached = await cache.match(request);
    const network = fetch(request)
      .then(async (response) => {
        if (response.ok) await cache.put(request, response.clone());
        return response;
      })
      .catch(() => cached);
    return cached || network;
  })());
});
`

writeFileSync(
  join(dist, 'sw.js'),
  source
    .replace('__VERSION__', JSON.stringify(version))
    .replace('__PRECACHE__', JSON.stringify(precache, null, 2))
    .replace('__OFFLINE__', JSON.stringify(offline)),
)
console.log(`sw.js gerado: versão ${version}, ${precache.length} arquivos no shell`)
