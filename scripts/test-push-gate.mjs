import test from 'node:test'
import assert from 'node:assert/strict'
import { requiresPushActivation } from '../app/src/pushGate.ts'

test('exige ativação no app nativo quando o aparelho ainda não tem push', () => {
  assert.equal(requiresPushActivation('android', { push_enabled: false }), true)
  assert.equal(requiresPushActivation('ios', { push_enabled: false }), true)
})

test('não exige no navegador, quando já está ativo ou antes de carregar o aparelho', () => {
  assert.equal(requiresPushActivation('web', { push_enabled: false }), false)
  assert.equal(requiresPushActivation('android', { push_enabled: true }), false)
  assert.equal(requiresPushActivation('android', null), false)
  assert.equal(requiresPushActivation('android', undefined), false)
})
