# Cais para Android

App Tauri v2 que abre a mesma interface web do Cais no WebView. O APK é
construído na CI; Android SDK, NDK e Java não são necessários para o dia a dia
do repositório.

## Decisões

- **Sem segundo front.** O app carrega a interface servida pelo próprio Cais,
  então app e servidor não divergem. A tela local em `ui/` só configura o
  endereço do servidor, testa `/health` e abre o WebView.
- **Sessão no WebView.** O cookie `HttpOnly` fica no armazenamento privado do
  app, como no navegador. A senha nunca é guardada. `POST /api/auth/renew`
  empurra a expiração enquanto o app está em uso; o TTL continua valendo para
  uma sessão parada.
- **HTTPS obrigatório.** O teste recusa HTTP, exceto `localhost`, `127.0.0.1`
  e `::1` em desenvolvimento. Não há exceção para certificado inválido.
- **QR opcional.** O botão usa `BarcodeDetector` + câmera quando o WebView
  oferece os dois. Sem isso, a URL digitada é o caminho normal.
- **Compartilhamento para o app.** O `AndroidManifest.xml` gerado na CI recebe
  `ACTION_SEND` para qualquer arquivo. O Kotlin copia o arquivo para o cache,
  pede confirmação com a pasta ativa e envia em blocos pelo mesmo protocolo da
  interface web, usando o cookie da sessão do WebView. OkHttp 4.12 é a única
  dependência Android extra (injetada no Gradle gerado) porque
  `HttpURLConnection` não faz PATCH de forma confiável; são alguns MB no APK.
- **Versão única.** `scripts/check-version.mjs` compara `package.json`,
  `Cargo.toml`, este Cargo e `tauri.conf.json`. Uma tag `vX.Y.Z` só passa se
  todos estiverem em `X.Y.Z`.
- **Keystore fora do repositório.** A CI decodifica o keystore de
  `ANDROID_KEYSTORE_BASE64` em `$RUNNER_TEMP`, assina com `apksigner` e apaga o
  arquivo. O repositório não tem `.jks`, `.p12` nem senha.

## Build local

Pré-requisitos: Java 21, Android SDK 37, build-tools 37.0.0, NDK 27.0.12077973
e `aarch64-linux-android` no Rust. O download do SDK/NDK é de vários gigabytes;
por isso o caminho oficial é a CI.

```bash
cd native
npm ci
npx tauri android init --ci --skip-targets-install
node scripts/prepare-android.mjs
npx tauri android build --apk --target aarch64 --ci
```

Para testar só a configuração local no desktop (se o WebKit do sistema estiver
instalado):

```bash
cd native/src-tauri
cargo check
```

## CI

O workflow `.github/workflows/android.yml` roda em `workflow_dispatch` e em tag
`v*`. Ele instala SDK/NDK, inicializa o projeto Android, aplica o manifest e o
Kotlin de compartilhamento, compila release e assina o APK com os secrets:

- `ANDROID_KEYSTORE_BASE64`
- `ANDROID_KEYSTORE_PASSWORD`
- `ANDROID_KEY_ALIAS`

O artefato `cais-android-<ref>` contém `cais-<versão>.apk`. O job imprime o
tempo, o tamanho e o SHA-256 do APK.

## Instalar no aparelho

1. Baixe o artefato `cais-android-*` da execução do workflow.
2. Ative "Instalar apps desconhecidos" para o app de arquivos/navegador usado.
3. Abra o APK, informe `https://seu-servidor` e faça login no Cais.
4. Compartilhe um arquivo de outro app e confirme a pasta de destino.

Teste em aparelho real pendente: este ambiente não tem Android SDK nem um
celular conectado. O critério #7 depende de instalar o APK e registrar o print.
