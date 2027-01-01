import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveAndroidBack } from '../app/src/backNavigation.ts'

const base = { searchOpen: false, section: 'files', filesMode: 'browse', folderPath: '' }

test('busca do topo fechada primeiro', () => {
  assert.deepEqual(resolveAndroidBack({ ...base, searchOpen: true, folderPath: 'a/b' }), {
    type: 'close-search',
  })
})

test('pasta no Android volta um nível', () => {
  assert.deepEqual(resolveAndroidBack({ ...base, folderPath: 'a/b/c' }), {
    type: 'parent-folder',
    path: 'a/b',
  })
  assert.deepEqual(resolveAndroidBack({ ...base, folderPath: 'a' }), {
    type: 'parent-folder',
    path: '',
  })
})

test('lixeira volta para a lista de Arquivos', () => {
  assert.deepEqual(
    resolveAndroidBack({ ...base, filesMode: 'trash', folderPath: 'a/b' }),
    { type: 'files-browse' },
  )
})

test('raiz de Arquivos e demais abas voltam para Fotos', () => {
  assert.deepEqual(resolveAndroidBack({ ...base, section: 'albums' }), { type: 'photos' })
  assert.deepEqual(resolveAndroidBack(base), { type: 'photos' })
  assert.deepEqual(resolveAndroidBack({ ...base, section: 'transfer' }), { type: 'photos' })
  assert.deepEqual(resolveAndroidBack({ ...base, section: 'profile', folderPath: 'a' }), {
    type: 'photos',
  })
})

test('Fotos sem nada aberto mantém a saída padrão do app', () => {
  assert.deepEqual(resolveAndroidBack({ ...base, section: 'photos' }), { type: 'exit' })
})
