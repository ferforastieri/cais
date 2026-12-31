import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const [directory, tag, mode] = process.argv.slice(2)
if (!directory || !/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag ?? '')
    || !['create', 'check'].includes(mode)) {
  throw new Error('Uso: windows-update-manifest.mjs <diretório> <tag> <create|check>')
}

const asset = 'cais-windows-x64-setup.exe'
const sha256 = createHash('sha256')
let size = 0
for await (const chunk of createReadStream(join(directory, asset))) {
  size += chunk.length
  if (size > 256 * 1024 * 1024) throw new Error('Instalador Windows muito grande')
  sha256.update(chunk)
}
if (!size) throw new Error('Instalador Windows vazio')

const manifest = JSON.stringify({
  schema: 1,
  platform: 'windows',
  architecture: 'x86_64',
  version: tag.slice(1),
  url: `https://github.com/ferforastieri/cais/releases/download/${tag}/${asset}`,
  size,
  sha256: sha256.digest('hex'),
}) + '\n'
const path = join(directory, 'update-windows-x64.json')
if (mode === 'create') await writeFile(path, manifest)
else if (await readFile(path, 'utf8') !== manifest) throw new Error('Manifesto Windows não corresponde ao instalador e à tag')
