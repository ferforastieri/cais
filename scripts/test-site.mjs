import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../site/', import.meta.url))
const read = (path) => readFileSync(join(root, path), 'utf8')

const landing = read('index.html')
const docs = read('docs/index.html')
const llms = read('docs/llms.txt')
const rootLlms = read('llms.txt')

assert.match(landing, /<section class="hero/, 'a landing deveria ter o hero')
assert.equal((landing.match(/<section class="section/g) ?? []).length, 2, 'a landing deveria ter duas seções')
assert.match(landing, /home lab/i, 'a landing deveria falar de home lab')
assert.match(landing, /docs\//, 'a landing deveria apontar para a documentação')
assert.match(docs, /id="instalacao"/, 'a documentação deveria ensinar a instalação')
assert.match(docs, /id="ias"/, 'a documentação deveria ter a seção para IAs')
assert.match(docs, /llms\.txt/, 'a documentação deveria apontar para llms.txt')
assert.match(llms, /# Cais/, 'llms.txt deveria ter título')
assert.match(llms, /install\.sh/, 'llms.txt deveria ter o comando de instalação')
assert.match(llms, /cais doctor/, 'llms.txt deveria ensinar a verificação')
assert.match(rootLlms, /docs\/llms\.txt/, 'o llms.txt raiz deveria apontar para o da documentação')

const hrefs = [...landing.matchAll(/(?:href|src)="([^"]+)"/g), ...docs.matchAll(/(?:href|src)="([^"]+)"/g)]
  .map((match) => match[1])
  .filter((value) => !/^(https?:|#|mailto:)/.test(value))
for (const href of hrefs) {
  const [rawPath] = href.split('#')
  if (!rawPath) continue
  const from = landing.includes(`"${href}"`) ? root : join(root, 'docs')
  const resolved = rawPath.endsWith('/')
    ? join(from, rawPath, 'index.html')
    : normalize(join(from, rawPath))
  assert.ok(existsSync(resolved), `arquivo do site não encontrado: ${href}`)
}

assert.ok(existsSync(join(root, '.nojekyll')), 'site deveria ter .nojekyll')
assert.ok(existsSync(join(root, 'docs/llms.txt')), 'docs/llms.txt deveria existir')
assert.ok(existsSync(fileURLToPath(new URL('../.github/workflows/pages.yml', import.meta.url))), 'workflow do Pages deveria existir')
console.log('site ok')
