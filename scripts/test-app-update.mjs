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
