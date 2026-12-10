import { expect, type Page } from '@playwright/test'

export const ADMIN = {
  username: 'admin',
  password: 'senha-e2e-123456',
}

export const HARNESS_URL = process.env.E2E_HARNESS_URL ?? 'http://127.0.0.1:18097'

export const BASE_URL = process.env.E2E_BASE_URL ?? 'http://127.0.0.1:18887'

/// Cria o administrador fora do navegador, sem compartilhar cookies com o
/// contexto do teste. Assim a tela de login continua sendo exercitada.
export async function ensureAdmin(): Promise<void> {
  const status = await fetch(`${BASE_URL}/api/setup/status`).then((response) => response.json())
  if (!status.needs_setup) {
    return
  }

  const csrfResponse = await fetch(`${BASE_URL}/api/auth/csrf`)
  const { csrf_token: csrf } = (await csrfResponse.json()) as { csrf_token: string }
  const cookie = csrfResponse.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ')

  const response = await fetch(`${BASE_URL}/api/setup`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-csrf-token': csrf,
      cookie,
    },
    body: JSON.stringify(ADMIN),
  })
  if (!response.ok) {
    throw new Error(`falha ao criar o administrador e2e: HTTP ${response.status}`)
  }
}

/// Entra pela interface e espera o workspace carregar.
export async function login(page: Page): Promise<void> {
  await page.goto('/')
  await page.getByLabel('Usuário').fill(ADMIN.username)
  await page.getByLabel('Senha').fill(ADMIN.password)
  await page.getByRole('button', { name: 'Entrar' }).click()
  await expect(
    page.getByRole('listbox', { name: 'Arquivos do painel Origem' }),
  ).toBeVisible()
}
