import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

const inboxUrl = new URL('../app/src/inbox.ts', import.meta.url).href
const mocks = {
  'react-native': 'export const Platform = { OS: "android" }',
  'expo-file-system': 'export class Directory {}; export class File {}; export const Paths = {}',
  './format': 'export const sanitizeName = String',
  './download': 'export async function downloadServerFileTo() { throw Error("unexpected download") }',
  './api': `
    const delegates = globalThis.inboxSyncTest
    export const listInbox = (...args) => delegates.listInbox(...args)
    export const ackTransfer = () => {}
    export const authHeadersForConfig = () => ({})
    export const transferDownloadUrl = () => ""
  `,
  './notifications': `
    export const presentLocalNotification = (...args) => globalThis.inboxSyncTest.notify(...args)
  `,
  './storage': `
    const delegates = globalThis.inboxSyncTest
    export const accountScope = (config) => config.serverUrl + "/" + config.username
    export const accountScopeSlug = accountScope
    export const loadConfig = () => delegates.config
    export const loadLocalInbox = () => []
    export const updateLocalInbox = () => []
    export const loadNotifiedInbox = () => delegates.notified
    export const saveNotifiedInbox = (_config, items) => { delegates.notified = items }
  `,
}
globalThis.inboxSyncTest = {}
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    const mock = context.parentURL === inboxUrl && mocks[specifier]
    return mock ? { url: `data:text/javascript,${encodeURIComponent(mock)}`, shortCircuit: true }
      : nextResolve(specifier, context)
  },
})
const { syncInbox } = await import(inboxUrl)
hooks.deregister()

test('evento durante uma consulta reaproveita a resposta ou busca uma vez se o item ainda não chegou', async () => {
  const harness = globalThis.inboxSyncTest
  harness.config = { serverUrl: 'http://localhost', username: 'destino', token: 'sessao-a' }
  harness.notified = []
  const itemA = { id: 'a', file_name: 'a.pdf', sender_name: 'origem' }
  const itemB = { id: 'b', file_name: 'b.pdf', sender_name: 'origem' }
  const shown = []
  harness.notify = (_title, _body, data) => shown.push(data.transfer_id)
  let release
  let calls = 0
  harness.listInbox = () => {
    calls += 1
    if (calls === 1) return new Promise((resolve) => { release = resolve })
    return [itemA, itemB]
  }

  const poll = syncInbox({ notify: false })
  const remote = syncInbox({ notify: true, arrival: 'b' })
  const duplicate = syncInbox({ notify: true, arrival: 'b' })
  await Promise.resolve()
  assert.equal(calls, 1)
  release([itemA])
  await Promise.all([poll, remote, duplicate])
  assert.equal(calls, 2)
  assert.deepEqual(shown, ['a', 'b'])

  await syncInbox({ notify: true, arrival: 'b' })
  assert.equal(calls, 3)
  assert.deepEqual(shown, ['a', 'b'])
})

test('evento já incluído na consulta não dispara outra requisição e troca de sessão suprime alertas antigos', async () => {
  const harness = globalThis.inboxSyncTest
  const config = { serverUrl: 'http://localhost', username: 'destino', token: 'sessao-b' }
  harness.config = config
  harness.notified = []
  let calls = 0
  let release
  const messages = []
  harness.notify = (_title, _body, data) => messages.push(data.transfer_id)
  const item = { id: 'a', file_name: 'a.pdf', sender_name: 'origem' }
  harness.listInbox = () => {
    calls += 1
    return new Promise((resolve) => { release = resolve })
  }
  const first = syncInbox({ notify: false })
  const event = syncInbox({ notify: true, arrival: 'a' })
  await Promise.resolve()
  release([item])
  await Promise.all([first, event])
  assert.equal(calls, 1)
  assert.deepEqual(messages, ['a'])

  const old = syncInbox({ notify: true, arrival: 'b' })
  await Promise.resolve()
  const releaseOld = release
  harness.config = { ...config, token: 'sessao-c' }
  const current = syncInbox({ notify: true })
  await Promise.resolve()
  releaseOld([{ ...item, id: 'b' }])
  release([])
  await Promise.all([old, current])
  assert.equal(calls, 3)
  assert.deepEqual(messages, ['a'])
})
