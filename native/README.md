# Cais para Android

App Tauri v2 que abre a mesma interface web do Cais no WebView. O APK é
construído na CI; Android SDK, NDK e Java não são necessários para o dia a dia
do repositório.

## Decisões

- **Sem segundo front.** O app carrega a interface servida pelo próprio Cais,
  então app e servidor não divergem. A tela local em `ui/` só configura o
  endereço do servidor, testa `/health` e abre o WebView.
- **Sessão no WebView.** O cookie `HttpOnly` fica no armazenamento privado do
  app, como no navegador. A senha nunca é guardada. A interface renova a sessão
  a cada 30 min (o TTL mínimo do servidor é 1 h) e o servidor impõe idade máxima
  absoluta de 30 dias, mesmo com renovação deslizante.
- **Origem do compartilhamento fixada no nativo.** A tela local chama
  `setServer` e o Kotlin grava `esquema://host:porta` exatos. `setLocation` só
  aceita a origem configurada e a URL atual do WebView; comparação é por
  esquema, host e porta, nunca por prefixo. A página remota não escolhe o host
  do upload, e o diálogo mostra o host de destino.
- **HTTPS obrigatório.** O teste recusa HTTP, exceto `localhost`, `127.0.0.1`
  e `::1` em desenvolvimento. Não há exceção para certificado inválido.
- **Câmera só na tela local.** `on_permission_request` nega câmera e microfone
  para a página remota; o QR usa a câmera apenas no `tauri.localhost`.
- **QR opcional.** O botão usa `BarcodeDetector` + câmera quando o WebView
  oferece os dois. Em `http://tauri.localhost` o contexto pode não ser seguro e
  o botão não aparece; a URL digitada é o caminho suportado.
- **Compartilhamento só de `content://` externo.** O `AndroidManifest.xml`
  gerado na CI recebe `ACTION_SEND`. O app recusa `file://`, URIs do próprio
  pacote e conteúdo sem grant de leitura, limita a 2 GB, copia em thread de
  fundo com progresso e mantém uma fila curta para o próximo arquivo. O nome
  exibido é reduzido a um componente (sem `/`), e a data do original é
  preservada no upload. OkHttp 4.12 é a única dependência Android extra
  (injetada no Gradle gerado) porque `HttpURLConnection` não faz PATCH de forma
  confiável.
- **Upload resiliente.** Antes de enviar, o app renova a sessão e busca o CSRF.
  Erros 5xx e timeouts são repetidos com o offset reconsultado; 401 vira uma
  mensagem clara de login. O `POST .../complete` manda corpo vazio explícito,
  como o OkHttp exige.
- **Rede local no Android 17.** O manifest declara `ACCESS_LOCAL_NETWORK` e o
  app pede a permissão em runtime quando `targetSdk >= 37`, para continuar
  alcançando um Cais em LAN.
- **Versão única.** `scripts/check-version.mjs` compara `package.json`, o
  workspace, `native/package.json`, este Cargo e `tauri.conf.json`. Uma tag
  `vX.Y.Z` só passa se todos estiverem em `X.Y.Z`. O `versionCode` vem da
  versão (0.1.1 → 1001); rebuilds da mesma versão repetem o código.
- **Keystore fora do repositório e fingerprint fixado.** A CI decodifica o
  keystore de `ANDROID_KEYSTORE_BASE64` em `$RUNNER_TEMP` com `umask 077`,
  assina, confere o SHA-256 do certificado contra o valor público no workflow e
  apaga o arquivo. O repositório não tem `.jks`, `.p12` nem senha.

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

Os testes de origem e do protocolo de upload são Kotlin/JVM, com MockWebServer,
e rodam na CI depois do build que gera o projeto Gradle:

```bash
cd native/src-tauri/gen/android
./gradlew :app:testUniversalDebugUnitTest
```

Para testar só a configuração local no desktop (se o WebKit do sistema estiver
instalado):

```bash
cd native/src-tauri
cargo check
```

## CI

O workflow `.github/workflows/android.yml` roda em `workflow_dispatch`, em push
da `main`, em tag `v*` e em pull request que toca `native/**`. Ele instala
SDK/NDK, inicializa o projeto Android, aplica o manifest e o Kotlin, compila
release, roda os testes Kotlin e assina o APK com os secrets:

- `ANDROID_KEYSTORE_BASE64`
- `ANDROID_KEYSTORE_PASSWORD`
- `ANDROID_KEY_ALIAS`

Os secrets só entram no ambiente do passo de assinatura. Em pull request o APK
é sempre sem assinatura, para exercitar o build sem entregar a chave a código
de PR; push de branch e tag assinam. Em tag, secrets ausentes fazem o job
falhar.

O artefato `cais-android-<tag ou run>` contém `cais-<versão>.apk`. O job imprime
o tempo do build, o tamanho e o SHA-256 do APK.

## Instalar no aparelho

1. Baixe o artefato `cais-android-*` da execução do workflow.
2. Ative "Instalar apps desconhecidos" para o app de arquivos/navegador usado.
3. Abra o APK, informe `https://seu-servidor` e faça login no Cais.
4. Compartilhe um arquivo de outro app e confirme o host e a pasta de destino.

Teste em aparelho real pendente: este ambiente não tem Android SDK nem um
celular conectado. O critério #7 depende de instalar o APK e registrar o print.
