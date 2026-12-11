import { expect, test } from '@playwright/test'

import { ensureAdmin, HARNESS_URL, login } from './helpers'

test.beforeAll(async () => {
  await ensureAdmin()
})

test('cria token MCP e lista arquivos pelo endpoint HTTP', async ({ page }) => {
  await login(page)

  // O painel de MCP saiu da tela principal; o endpoint continua coberto.
  const token = await page.evaluate(async () => {
    const csrf = (await (await fetch('/api/auth/csrf')).json()) as { csrf_token: string }
    const response = await fetch('/api/mcp/tokens', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrf.csrf_token },
      body: JSON.stringify({
        name: `e2e-${Date.now()}`,
        roots: ['dados'],
        operations: ['read'],
        denied_globs: [],
        expires_hours: 24,
        max_bytes: 1024 * 1024,
        rate_per_minute: 60,
      }),
    })
    if (!response.ok) {
      throw new Error(`token falhou: ${response.status}`)
    }
    return ((await response.json()) as { token: string }).token
  })
  expect(token).toMatch(/^cais_mcp_/)

  const response = await page.request.post('/mcp', {
    headers: { authorization: `Bearer ${token}` },
    data: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'fs_list',
        arguments: { root: 'dados', path: '' },
      },
    },
  })
  expect(response.ok()).toBeTruthy()
  const body = await response.text()
  expect(body).toContain('ola.txt')
  expect(body).not.toContain('permission')
})

test('chat transmite resposta e responde permissão do harness', async ({ page }) => {
  await login(page)
  // O agente conecta sem campo de URL; o teste pré-configura o harness local.
  await page.evaluate(async (harness) => {
    const csrf = (await (await fetch('/api/auth/csrf')).json()) as { csrf_token: string }
    await fetch('/api/chat/config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrf.csrf_token },
      body: JSON.stringify({ harness_url: harness }),
    })
  }, HARNESS_URL)

  await page.getByRole('button', { name: 'Agente', exact: true }).click()
  const agent = page.getByRole('dialog', { name: 'Conectar agente' })
  await expect(agent).toBeVisible()
  await agent.getByRole('button', { name: 'Abrir chat' }).click()

  const dialog = page.getByRole('dialog', { name: 'Chat com o harness' })
  await expect(dialog).toBeVisible()

  const input = page.getByLabel('Mensagem para o harness')
  await expect(input).toBeVisible()
  await input.fill('leia ola.txt')
  await page.getByRole('button', { name: 'Enviar', exact: true }).click()

  await expect(dialog.getByText('Olá do harness.')).toBeVisible({ timeout: 30_000 })
  await expect(dialog.getByText('Permissão pedida: write')).toBeVisible()
  await expect(dialog.getByText(/echo ola > ola.txt/).first()).toBeVisible()
  await expect(dialog.getByText(/tool:write/).first()).toBeVisible()
  await dialog.getByRole('button', { name: 'Recusar' }).click()
  await expect(dialog.getByText(/Permissão respondida: reject/)).toBeVisible({ timeout: 30_000 })

  const requests = await page.request
    .get(`${HARNESS_URL}/__requests`)
    .then((response) => response.json() as Promise<{ requests: string[] }>)
  expect(requests.requests).toContain(
    'POST /api/session/ses_e2e/permission/per_e2e/reply',
  )
})
