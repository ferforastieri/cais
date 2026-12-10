import { expect, test } from '@playwright/test'

import { ensureAdmin, login } from './helpers'

test.beforeAll(async () => {
  await ensureAdmin()
})

test('navega em subpasta, envia arquivo, edita e busca', async ({ page }) => {
  await login(page)

  const pane = page.getByRole('listbox', { name: 'Arquivos do painel Origem' })
  const breadcrumb = page.getByRole('navigation', { name: 'Caminho do painel Origem' })

  await expect(pane.getByText('ola.txt', { exact: true })).toBeVisible()
  await pane.getByText('subpasta', { exact: true }).dblclick()
  await expect(breadcrumb.getByRole('button', { name: 'subpasta' })).toBeVisible()
  await expect(pane.getByText('arquivo.txt', { exact: true })).toBeVisible()
  await breadcrumb.getByRole('button', { name: 'dados', exact: true }).click()
  await expect(pane.getByText('ola.txt', { exact: true })).toBeVisible()

  const uploadName = `e2e-upload-${Date.now()}.txt`
  const chooserPromise = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: 'Enviar para Origem' }).click()
  const chooser = await chooserPromise
  await chooser.setFiles({
    name: uploadName,
    mimeType: 'text/plain',
    buffer: Buffer.from('conteúdo inicial\n'),
  })
  await expect(pane.getByText(uploadName, { exact: true })).toBeVisible({ timeout: 30_000 })

  await pane.getByText(uploadName, { exact: true }).dblclick()
  const editor = page.getByLabel(`Editor de ${uploadName}`)
  await expect(editor).toBeVisible()
  const textarea = page.getByLabel('Conteúdo do arquivo')
  await textarea.fill('conteúdo alterado pelo e2e\n')
  const saved = page.waitForResponse(
    (response) =>
      response.url().includes('/api/roots/dados/file') &&
      response.request().method() === 'PUT',
  )
  await page.getByRole('button', { name: 'Salvar', exact: true }).click()
  expect((await saved).ok()).toBeTruthy()

  const preview = page.getByRole('dialog', { name: `Preview de ${uploadName}` })
  if (await preview.isVisible().catch(() => false)) {
    await preview.getByRole('button', { name: 'Fechar' }).click()
  }

  await page.getByRole('button', { name: 'Buscar', exact: true }).click()
  await page.getByLabel('Termo de busca').fill(uploadName)
  await expect(page.getByText(uploadName, { exact: true }).last()).toBeVisible({
    timeout: 30_000,
  })

  const response = await page.request.get(
    `/api/roots/dados/file?path=${encodeURIComponent(uploadName)}&full=1`,
  )
  expect(response.ok()).toBeTruthy()
  const body = (await response.json()) as { content: string }
  expect(body.content).toContain('conteúdo alterado pelo e2e')
})
