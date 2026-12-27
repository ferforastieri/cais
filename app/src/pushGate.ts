/** No app nativo, as notificações são obrigatórias para usar o Cais. */
export function requiresPushActivation(
  platform: string,
  device: { push_enabled?: boolean } | null | undefined,
): boolean {
  if (platform === 'web') return false
  if (!device) return false
  return !device.push_enabled
}
