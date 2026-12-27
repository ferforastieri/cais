export const GITHUB_LATEST_RELEASE_URL =
  'https://api.github.com/repos/ferforastieri/cais/releases/latest'
export const ANDROID_APK_ASSET = 'cais-android.apk'
const RELEASE_ASSET_PREFIX = 'https://github.com/ferforastieri/cais/releases/download/'

export type AndroidAppUpdate = {
  version: string
  tag: string
  url: string
}

type Version = [number, number, number]

function parseVersion(raw: string): Version | null {
  const match = raw.trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/)
  if (!match) return null
  const parts = [Number(match[1]), Number(match[2]), Number(match[3])]
  if (parts.some((part) => !Number.isSafeInteger(part) || part < 0)) return null
  return parts as Version
}

export function isNewerVersion(candidate: string, current: string): boolean {
  const next = parseVersion(candidate)
  const base = parseVersion(current)
  if (!next || !base) return false
  for (let index = 0; index < 3; index += 1) {
    const candidatePart = next[index] ?? 0
    const currentPart = base[index] ?? 0
    if (candidatePart !== currentPart) return candidatePart > currentPart
  }
  return false
}

export function findAndroidUpdate(release: unknown, currentVersion: string): AndroidAppUpdate | null {
  if (!release || typeof release !== 'object') return null
  const data = release as { tag_name?: unknown; assets?: unknown }
  if (typeof data.tag_name !== 'string' || !Array.isArray(data.assets)) return null
  const tag = data.tag_name.trim()
  if (!parseVersion(tag) || !isNewerVersion(tag, currentVersion)) return null
  const asset = data.assets.find(
    (item) =>
      Boolean(item) &&
      typeof item === 'object' &&
      (item as { name?: unknown }).name === ANDROID_APK_ASSET,
  ) as { browser_download_url?: unknown } | undefined
  if (!asset || typeof asset.browser_download_url !== 'string') return null
  const url = asset.browser_download_url.trim()
  if (!url.startsWith(RELEASE_ASSET_PREFIX)) return null
  return { version: tag.replace(/^v/, ''), tag, url }
}
