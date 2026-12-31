import { invoke, type InvokeArgs, type InvokeOptions } from '@tauri-apps/api/core'

export const isWindowsDesktop = typeof window !== 'undefined'
  && window.location.origin === 'http://tauri.localhost'
  && '__TAURI_INTERNALS__' in window

export async function desktopInvoke<T>(command: string, args?: InvokeArgs, options?: InvokeOptions): Promise<T> {
  try {
    return await invoke<T>(command, args, options)
  } catch (error) {
    throw typeof error === 'string' ? new Error(error) : error
  }
}
