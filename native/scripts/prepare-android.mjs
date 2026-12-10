import {
  copyFileSync,
  existsSync,
  mkdirSync,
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
const gradlePath = join(generated, 'app', 'build.gradle.kts')

if (!existsSync(manifestPath)) {
  throw new Error(
    'AndroidManifest.xml não encontrado; rode `tauri android init` antes de prepare-android.mjs.',
  )
}

let gradle = existsSync(gradlePath) ? readFileSync(gradlePath, 'utf8') : ''
const targetSdkValue =
  gradle.match(/targetSdk(?:Version)?\s*=\s*(\d+)/)?.[1] ??
  gradle.match(/targetSdk(?:Version)?\s+(\d+)/)?.[1]
const targetSdk = targetSdkValue ? Number(targetSdkValue) : 0
// Sem targetSdk declarado, declara a permissão por precaução; o pedido em
// runtime só acontece quando o aparelho e o app realmente estão no Android 17.
const needsLocalNetwork = targetSdk === 0 || targetSdk >= 37

const shareFilters = `
            <intent-filter>
                <action android:name="android.intent.action.SEND" />
                <category android:name="android.intent.category.DEFAULT" />
                <data android:mimeType="*/*" />
            </intent-filter>`

let manifest = readFileSync(manifestPath, 'utf8')
const originalManifest = manifest

function insertBeforeApplication(xml, snippet) {
  if (xml.includes(snippet.trim())) {
    return xml
  }
  const next = xml.replace(/(\n\s*<application\b)/, `\n    ${snippet.trim()}\n$1`)
  if (next === xml) {
    throw new Error('Tag <application> não encontrada no AndroidManifest.xml gerado.')
  }
  return next
}

if (!manifest.includes('android.permission.INTERNET')) {
  throw new Error('Permissão INTERNET não encontrada no AndroidManifest.xml gerado.')
}

if (!manifest.includes('android.permission.CAMERA')) {
  manifest = insertBeforeApplication(
    manifest,
    `<uses-permission android:name="android.permission.CAMERA" />
    <uses-feature android:name="android.hardware.camera" android:required="false" />`,
  )
}

if (needsLocalNetwork && !manifest.includes('android.permission.ACCESS_LOCAL_NETWORK')) {
  manifest = insertBeforeApplication(
    manifest,
    '<uses-permission android:name="android.permission.ACCESS_LOCAL_NETWORK" />',
  )
}

if (/android:allowBackup="/.test(manifest)) {
  manifest = manifest.replace(/android:allowBackup="[^"]*"/, 'android:allowBackup="false"')
} else {
  const next = manifest.replace(/<application\b/, '<application\n        android:allowBackup="false"')
  if (next === manifest) {
    throw new Error('Tag <application> não encontrada para definir allowBackup.')
  }
  manifest = next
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

if (!manifest.includes('android.intent.action.SEND')) {
  throw new Error('Filtro ACTION_SEND não foi aplicado ao AndroidManifest.xml.')
}

// singleTop faz um segundo compartilhamento chegar em onNewIntent, onde a fila
// do MainActivity o recebe, em vez de abrir outra instância do app.
const activityWithFilters = manifest.match(activityPattern)
if (!activityWithFilters) {
  throw new Error('Atividade .MainActivity não encontrada depois do filtro.')
}
if (!activityWithFilters[0].includes('android:launchMode=')) {
  const withMode = activityWithFilters[0].replace(
    '<activity',
    '<activity\n            android:launchMode="singleTop"',
  )
  manifest = manifest.replace(activityWithFilters[0], withMode)
}
if (!/android:launchMode="(?:singleTop|singleTask)"/.test(manifest)) {
  throw new Error('launchMode não entrega novos shares em onNewIntent.')
}
if (!manifest.includes('android:allowBackup="false"')) {
  throw new Error('allowBackup=false não foi aplicado ao AndroidManifest.xml.')
}
if (needsLocalNetwork && !manifest.includes('android.permission.ACCESS_LOCAL_NETWORK')) {
  throw new Error('ACCESS_LOCAL_NETWORK não foi aplicado ao AndroidManifest.xml.')
}
if (manifest === originalManifest) {
  console.log('[android] manifest já estava preparado')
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

const dependencies = [
  'implementation("com.squareup.okhttp3:okhttp:4.12.0")',
  'testImplementation("com.squareup.okhttp3:mockwebserver:4.12.0")',
  'testImplementation("junit:junit:4.13.2")',
  'testImplementation("org.json:json:20240303")',
]
if (existsSync(gradlePath)) {
  if (!/\ndependencies\s*\{/.test(gradle)) {
    throw new Error('Bloco dependencies não encontrado no build.gradle.kts gerado.')
  }
  for (const dependency of dependencies) {
    if (!gradle.includes(dependency)) {
      gradle = gradle.replace(
        /(\ndependencies\s*\{)/,
        `$1\n    ${dependency}`,
      )
    }
  }
  writeFileSync(gradlePath, gradle)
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

const packageName = 'com.ferforastieri.cais'
const testSource = join(native, 'android', 'test')
const testDirectory = join(generated, 'app', 'src', 'test', 'java', ...packageName.split('.'))
if (existsSync(testSource)) {
  mkdirSync(testDirectory, { recursive: true })
  for (const entry of readdirSync(testSource)) {
    if (entry.endsWith('.kt')) {
      copyFileSync(join(testSource, entry), join(testDirectory, entry))
    }
  }
}

console.log(`[android] manifest: ${manifestPath}`)
console.log(`[android] kotlin: ${packageDirectory}`)
console.log(`[android] targetSdk: ${targetSdk || 'desconhecido'}`)
console.log(
  `[android] share target, câmera e allowBackup=false; rede local: ${needsLocalNetwork ? 'declarada' : 'não necessária'}`,
)
