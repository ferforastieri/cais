import { expect, test } from '@playwright/test'

import { ensureAdmin, HARNESS_URL, login } from './helpers'

test.beforeAll(async () => {
  await ensureAdmin()
})

test('cria token MCP e lista arquivos pelo endpoint HTTP', async ({ page }) => {
  await login(page)

  await page.getByRole('button', { name: 'Tokens MCP' }).click()
  const dialog = page.getByRole('dialog', { name: 'Tokens MCP' })
  await expect(dialog).toBeVisible()

  await dialog.getByLabel('Nome').fill(`e2e-${Date.now()}`)
  await dialog.getByRole('checkbox', { name: 'dados' }).check()
  await dialog.getByRole('checkbox', { name: 'leitura' }).check()
  await dialog.getByRole('button', { name: 'Criar token' }).click()

  const token = (
    await dialog.locator('section[role="status"] code').textContent()
  )?.trim()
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
  const configLoaded = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/chat/config') &&
      response.request().method() === 'GET',
  )
  await page.getByRole('button', { name: 'Chat com o harness' }).click()

  const dialog = page.getByRole('dialog', { name: 'Chat com o harness' })
  await expect(dialog).toBeVisible()
  await configLoaded
  await dialog.getByLabel('URL').fill(HARNESS_URL)
  await expect(dialog.getByRole('button', { name: 'Salvar' })).toBeEnabled()
  await dialog.getByRole('button', { name: 'Salvar' }).click()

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
