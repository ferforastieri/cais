import { expect, test } from '@playwright/test'

import { ensureAdmin, login } from './helpers'

test.beforeAll(async () => {
  await ensureAdmin()
})

test('navega, abre menu de contexto, envia, edita, visualiza mídia, arrasta e busca', async ({
  page,
}) => {
  await login(page)

  const pane = page.getByRole('listbox', { name: 'Arquivos do painel Origem' })
  const breadcrumb = page.getByRole('navigation', { name: 'Caminho' })

  await expect(pane.getByText('ola.txt', { exact: true })).toBeVisible()
  await pane.getByText('subpasta', { exact: true }).dblclick()
  await expect(breadcrumb.getByText('subpasta')).toBeVisible()
  await expect(pane.getByText('arquivo.txt', { exact: true })).toBeVisible()
  await breadcrumb.getByRole('button', { name: 'Arquivos' }).click()
  await expect(pane.getByText('ola.txt', { exact: true })).toBeVisible()

  // O menu de contexto substitui a barra de ações no topo.
  await pane.getByText('ola.txt', { exact: true }).click({ button: 'right' })
  const menu = page.getByRole('menu', { name: 'Opções do arquivo' })
  await expect(menu.getByRole('menuitem', { name: /Visualizar/ })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: /Renomear/ })).toBeVisible()
  await page.keyboard.press('Escape')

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
  await page.getByRole('button', { name: 'Fechar prévia' }).click()

  // Imagem abre no modal central.
  const imageName = `e2e-image-${Date.now()}.png`
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAIAQMAAAD+wSzIAAAABlBMVEX///+/v7+jQ3Y5AAAADklEQVQI12P4AIX8EAgALgAD/aNpbtEAAAAASUVORK5CYII=',
    'base64',
  )
  const imageChooser = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: 'Enviar para Origem' }).click()
  await (await imageChooser).setFiles({ name: imageName, mimeType: 'image/png', buffer: png })
  await expect(pane.getByText(imageName, { exact: true })).toBeVisible({ timeout: 30_000 })
  await pane.getByText(imageName, { exact: true }).dblclick()
  const viewer = page.getByRole('dialog', { name: imageName })
  await expect(viewer).toBeVisible()
  await expect(viewer.locator('img.ws-image')).toBeVisible()
  await viewer.getByRole('button', { name: 'Fechar prévia' }).click()

  // Arrastar um arquivo para uma pasta da árvore move de verdade, e voltar.
  const treeFolder = page.locator('.ws-tree-row', { hasText: 'subpasta' }).first()
  await pane.getByText('relatorio-2026.txt', { exact: true }).dragTo(treeFolder)
  await expect(page.getByText(/Movido para subpasta/)).toBeVisible()
  await pane.getByText('subpasta', { exact: true }).dblclick()
  await expect(pane.getByText('relatorio-2026.txt', { exact: true })).toBeVisible()
  const treeRoot = page.locator('.ws-tree-row', { hasText: 'dados' }).first()
  await pane.getByText('relatorio-2026.txt', { exact: true }).dragTo(treeRoot)
  await expect(page.getByText(/Movido para dados/)).toBeVisible()
  await breadcrumb.getByRole('button', { name: 'Arquivos' }).click()
  await expect(pane.getByText('relatorio-2026.txt', { exact: true })).toBeVisible()

  await page.getByLabel(/Buscar em/).click()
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
