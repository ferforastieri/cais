import type { InvokeArgs, InvokeOptions } from '@tauri-apps/api/core'

export const isWindowsDesktop = false

export async function desktopInvoke<T>(_command: string, _args?: InvokeArgs, _options?: InvokeOptions): Promise<T> {
  throw new Error('Ação disponível no aplicativo Windows.')
}
