import test from 'node:test'
import assert from 'node:assert/strict'
import { findAndroidUpdate, isNewerVersion } from '../app/src/appUpdate.ts'

test('compara versões semânticas com e sem prefixo v', () => {
  assert.equal(isNewerVersion('v0.1.24', '0.1.23'), true)
  assert.equal(isNewerVersion('0.2.0', '0.1.99'), true)
  assert.equal(isNewerVersion('1.0.0', '0.9.9'), true)
  assert.equal(isNewerVersion('v1.0.0', '0.1.23'), true)
  assert.equal(isNewerVersion('v0.1.24', '1.0.0'), false)
  assert.equal(isNewerVersion('v0.1.23', '0.1.23'), false)
  assert.equal(isNewerVersion('0.1.22', '0.1.23'), false)
  assert.equal(isNewerVersion('versão-quebrada', '0.1.23'), false)
  assert.equal(isNewerVersion('0.1.24', 'atual'), false)
})

test('escolhe o APK Android mais novo publicado no GitHub', () => {
  const release = {
    tag_name: 'v0.1.24',
    assets: [
      { name: 'cais-x86_64-unknown-linux-musl', browser_download_url: 'https://github.com/ferforastieri/cais/releases/download/v0.1.24/cais-x86_64-unknown-linux-musl' },
      { name: 'cais-android.apk', browser_download_url: 'https://github.com/ferforastieri/cais/releases/download/v0.1.24/cais-android.apk' },
    ],
  }
  assert.deepEqual(findAndroidUpdate(release, '0.1.23'), {
    version: '0.1.24',
    tag: 'v0.1.24',
    url: 'https://github.com/ferforastieri/cais/releases/download/v0.1.24/cais-android.apk',
  })
})

test('ignora release igual, mais antiga, incompleta ou com URL estranha', () => {
  const asset = { name: 'cais-android.apk', browser_download_url: 'https://github.com/ferforastieri/cais/releases/download/v0.1.24/cais-android.apk' }
  assert.equal(findAndroidUpdate({ tag_name: 'v0.1.23', assets: [asset] }, '0.1.23'), null)
  assert.equal(findAndroidUpdate({ tag_name: 'v0.1.22', assets: [asset] }, '0.1.23'), null)
  assert.equal(findAndroidUpdate({ tag_name: 'v0.1.24', assets: [] }, '0.1.23'), null)
  assert.equal(
    findAndroidUpdate(
      { tag_name: 'v0.1.24', assets: [{ ...asset, browser_download_url: 'https://exemplo.com/cais-android.apk' }] },
      '0.1.23',
    ),
    null,
  )
  assert.equal(findAndroidUpdate(null, '0.1.23'), null)
})

test('vincula o instalador x64 à versão e valida a assinatura da release', async () => {
  const { generateKeyPairSync } = await import('node:crypto')
  const { execFileSync } = await import('node:child_process')
  const { mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const temp = mkdtempSync(join(tmpdir(), 'cais-windows-test-'))
  const run = (script, ...args) => execFileSync(process.execPath,
    [fileURLToPath(new URL(script, import.meta.url)), ...args], { stdio: 'pipe' })
  try {
    const installer = join(temp, 'cais-windows-x64-setup.exe')
    const manifest = join(temp, 'update-windows-x64.json')
    const signature = manifest + '.sig'
    const seed = join(temp, 'fixture')
    const pair = generateKeyPairSync('ed25519')
    writeFileSync(seed, pair.privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32), { mode: 0o600 })
    const publicKey = pair.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex')
    const verify = () => run('verify-detached-signature.mjs',
      '--file', manifest, '--signature', signature, '--public-key', publicKey)
    writeFileSync(installer, 'instalador de teste')
    run('windows-update-manifest.mjs', temp, 'v1.0.11', 'create')
    run('sign-release-binary.mjs', '--key', seed, '--input', manifest, '--output', signature)
    verify()
    run('windows-update-manifest.mjs', temp, 'v1.0.11', 'check')
    const claims = JSON.parse(readFileSync(manifest, 'utf8'))
    assert.equal(claims.platform, 'windows')
    assert.equal(claims.architecture, 'x86_64')
    assert.equal(claims.url, 'https://github.com/ferforastieri/cais/releases/download/v1.0.11/cais-windows-x64-setup.exe')
    assert.throws(() => run('windows-update-manifest.mjs', temp, 'v1.0.12', 'check'))
    writeFileSync(installer, 'instalador trocado')
    assert.throws(() => run('windows-update-manifest.mjs', temp, 'v1.0.11', 'check'))
    writeFileSync(manifest, JSON.stringify({ ...claims, architecture: 'aarch64' }))
    assert.throws(verify)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

for (const [name, newline] of [['LF', '\n'], ['CRLF', '\r\n']]) {
  test(`valida e atualiza versões preservando ${name}`, async () => {
    const { execFileSync } = await import('node:child_process')
    const { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { dirname, join } = await import('node:path')
    const temp = mkdtempSync(join(tmpdir(), 'cais-version-test-'))
    const versionFiles = [
      'package.json', 'package-lock.json', 'Cargo.toml', 'Cargo.lock',
      'app/package.json', 'app/package-lock.json', 'app/app.json',
      'app/src-tauri/Cargo.toml', 'app/src-tauri/Cargo.lock',
      'app/modules/cais-transfer/android/build.gradle',
    ]
    const desktopLock = 'app/src-tauri/Cargo.lock'
    const rootLock = 'Cargo.lock'
    const read = (path) => readFileSync(join(temp, path), 'utf8')
    const run = (script, tag, ...args) => execFileSync(process.execPath,
      [join(temp, 'scripts', script), ...args], {
        env: { ...process.env, WINDOWS_RELEASE_TAG: tag, GITHUB_REF_TYPE: '' },
        encoding: 'utf8',
        stdio: 'pipe',
      })
    const check = (tag) => run('check-version.mjs', tag)
    try {
      mkdirSync(join(temp, 'scripts'))
      for (const script of ['check-version.mjs', 'bump-version.mjs']) {
        copyFileSync(new URL(script, import.meta.url), join(temp, 'scripts', script))
      }
      for (const file of versionFiles) {
        const path = join(temp, file)
        mkdirSync(dirname(path), { recursive: true })
        const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
        writeFileSync(path, source.replace(/\r?\n/g, newline))
      }
      const current = JSON.parse(read('package.json')).version
      assert.match(check(`v${current}`), /versão alinhada/)
      assert.throws(() => check('v0.0.0'), /não corresponde/)
      const parts = current.split('.').map(Number)
      parts[2] += 1
      const next = parts.join('.')
      const bump = (path, crate) => read(path).replace(
        `name = "${crate}"${newline}version = "${current}"`,
        `name = "${crate}"${newline}version = "${next}"`,
      )
      const expectedRoot = bump(rootLock, 'cais-api')
      const expectedDesktop = bump(desktopLock, 'cais-desktop')
      assert.notEqual(expectedRoot, read(rootLock))
      assert.notEqual(expectedDesktop, read(desktopLock))
      run('bump-version.mjs', '', next)
      assert.match(check(`v${next}`), /versão alinhada/)
      assert.throws(() => check(`v${current}`), /não corresponde/)
      assert.equal(read(rootLock), expectedRoot)
      assert.equal(read(desktopLock), expectedDesktop)
      for (const file of versionFiles) {
        assert.ok(read(file).match(/\r?\n/g)?.every((line) => line === newline), file)
      }
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  })
}
