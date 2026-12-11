import { expect, test } from '@playwright/test'

import { ADMIN, ensureAdmin, login } from './helpers'

test.beforeAll(async () => {
  await ensureAdmin()
})

test('login recusa senha errada e mantém a sessão ao recarregar', async ({ page }) => {
  await page.goto('/')
  await page.getByLabel('Usuário').fill(ADMIN.username)
  await page.getByLabel('Senha').fill('senha-errada-123456')
  await page.getByRole('button', { name: 'Entrar' }).click()

  await expect(page.getByRole('alert')).toContainText(/inválid/i)

  await page.getByLabel('Senha').fill(ADMIN.password)
  await page.getByRole('button', { name: 'Entrar' }).click()
  await expect(
    page.getByRole('listbox', { name: 'Arquivos do painel Origem' }),
  ).toBeVisible()

  await page.reload()
  await expect(
    page.getByRole('listbox', { name: 'Arquivos do painel Origem' }),
  ).toBeVisible()
  await page.getByRole('button', { name: /Conta de/ }).click()
  await expect(page.getByRole('menuitem', { name: 'Sair' })).toBeVisible()
})

test('sessão encerrada volta para a tela de acesso', async ({ page }) => {
  await login(page)
  await page.getByRole('button', { name: /Conta de/ }).click()
  await page.getByRole('menuitem', { name: 'Sair' }).click()

  await expect(page.getByLabel('Usuário')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Entrar' })).toBeVisible()
})
