import {
  copyFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const native = join(here, '..')
const generated = join(native, 'src-tauri', 'gen', 'android')
const appMain = join(generated, 'app', 'src', 'main')
const manifestPath = join(appMain, 'AndroidManifest.xml')

if (!existsSync(manifestPath)) {
  throw new Error(
    'AndroidManifest.xml não encontrado; rode `tauri android init` antes de prepare-android.mjs.',
  )
}

const shareFilters = `
            <intent-filter>
                <action android:name="android.intent.action.SEND" />
                <category android:name="android.intent.category.DEFAULT" />
                <data android:mimeType="*/*" />
            </intent-filter>`

let manifest = readFileSync(manifestPath, 'utf8')

if (!manifest.includes('android.permission.CAMERA')) {
  manifest = manifest.replace(
    '<uses-permission android:name="android.permission.INTERNET" />',
    '<uses-permission android:name="android.permission.INTERNET" />\n    <uses-permission android:name="android.permission.CAMERA" />\n    <uses-feature android:name="android.hardware.camera" android:required="false" />',
  )
}

const activityPattern =
  /<activity\b[^>]*android:name="\.MainActivity"[^>]*>[\s\S]*?<\/activity>/
const activity = manifest.match(activityPattern)
if (!activity) {
  throw new Error('Atividade .MainActivity não encontrada no AndroidManifest.xml gerado.')
}

if (!activity[0].includes('android.intent.action.SEND')) {
  const withFilters = activity[0].replace(
    '</activity>',
    `${shareFilters}\n        </activity>`,
  )
  manifest = manifest.replace(activity[0], withFilters)
}

writeFileSync(manifestPath, manifest)

function findMainActivity(directory) {
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry)
    if (statSync(path).isDirectory()) {
      const found = findMainActivity(path)
      if (found) {
        return found
      }
    } else if (entry === 'MainActivity.kt') {
      return path
    }
  }
  return null
}

const gradlePath = join(generated, 'app', 'build.gradle.kts')
if (existsSync(gradlePath)) {
  let gradle = readFileSync(gradlePath, 'utf8')
  if (!gradle.includes('okhttp3:okhttp')) {
    if (!/\ndependencies\s*\{/.test(gradle)) {
      throw new Error('Bloco dependencies não encontrado no build.gradle.kts gerado.')
    }
    gradle = gradle.replace(
      /(\ndependencies\s*\{)/,
      '$1\n    implementation("com.squareup.okhttp3:okhttp:4.12.0")',
    )
    writeFileSync(gradlePath, gradle)
  }
}

const generatedMain = findMainActivity(join(appMain, 'java'))
if (!generatedMain) {
  throw new Error('MainActivity.kt gerado não encontrado para a sobreposição.')
}

const packageDirectory = dirname(generatedMain)
const androidSources = join(native, 'android')
for (const entry of readdirSync(androidSources)) {
  if (entry.endsWith('.kt')) {
    copyFileSync(join(androidSources, entry), join(packageDirectory, entry))
  }
}

console.log(`[android] manifest: ${manifestPath}`)
console.log(`[android] kotlin: ${packageDirectory}`)
console.log('[android] share target e câmera declarados')
