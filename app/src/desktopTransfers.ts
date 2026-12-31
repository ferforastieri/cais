import { isWindowsDesktop } from './desktop'

let active = 0
const listeners = new Set<() => void>()

export function desktopTransferCount() {
  return active
}

export function subscribeDesktopTransfers(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function beginDesktopTransfer(): () => void {
  if (!isWindowsDesktop) return () => undefined
  active += 1
  listeners.forEach((listener) => listener())
  return () => {
    active -= 1
    listeners.forEach((listener) => listener())
  }
}
