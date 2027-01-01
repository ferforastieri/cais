# Cais — app universal (Expo SDK 58 + React Native Web)

Todo o front do Cais vive neste projeto Expo: o **mesmo código** React Native
roda no **navegador (React Native Web)** e em **Android/iOS**, com expo-router,
Expo Modules e módulo nativo Android para segundo plano. No Windows, o Tauri
embarca o bundle de produção da Expo. A CSP do desktop aplica o `style-src`
configurado diretamente, pois o React Native Web cria folhas de estilo em execução
e o nonce automático do Tauri faria o navegador ignorar `'unsafe-inline'`.
A injeção automática de nonce para scripts continua ativa.

## O que está implementado

- **Login por aparelho:** `POST /api/auth/device-login` troca usuário e
  senha por token Bearer próprio (`cais_dt_…`). O token fica no SecureStore no
  celular e no `localStorage` no navegador; todas as rotas usam
  `Authorization: Bearer`. Um mesmo usuário pode ter vários aparelhos ativos.
- **Cloudflare Access:** no app Android/iOS o login e **Perfil → Cloudflare
  Access** aceitam um Service Token opcional, colado como as duas linhas
  `CF-Access-Client-Id`/`CF-Access-Client-Secret` ou como
  `client-id:client-secret`. O token fica no SecureStore associado à origem do
  servidor, só é enviado para essa origem (API, prévia, download, upload e fila
  nativa Android) e pode ser testado ou removido no Perfil. Respostas de
  bloqueio do Access (redirect para `cloudflareaccess.com`, HTML inesperado ou
  401/403 sem JSON do Cais) viram uma mensagem clara pedindo o token. Sem token
  o app continua funcionando na LAN ou em servidor sem Access. No navegador o
  login do Cloudflare é feito pela própria página; nenhum token do Access é
  guardado em `localStorage` nem incluído no bundle web, e o service worker de
  vídeo envia o cookie de sessão same-origin.
- **Biblioteca única de componentes:** inputs, botões, ícones, selects, busca,
  senha e date picker ficam em `components/ui.tsx` com exatamente a altura e o
  raio do card de navegação do desktop: 36 px de altura e raio 18, também nas
  variantes compactas, no desktop e no celular. Listas de opção e itens de menu
  seguem a mesma medida.
- **Navegação enxuta:** no desktop o header compacto (64 px, card de navegação
  com 36 px e abas de 32 px) tem Início, Arquivos, Transferir e a busca no topo, e no celular são 3 abas
  inferiores, sem Mais; **Perfil** é aberto pelo avatar com as iniciais da
  pessoa no topo. A sidebar esquerda mostra a árvore de arquivos no
  navegador de Arquivos e em Transferir (com arquivos arrastáveis para a
  transferência), sem campo de filtro. A Lixeira fica dentro de Arquivos.
- **Início (home):** tela separada do navegador, com dois cards:
  **Favoritos** e **Armazenamento** (lado a lado no desktop e empilhados no
  celular). **Favoritos** guarda localmente (`cais.favorites.v1`) arquivos e
  pastas marcados por **Favoritar** no menu de contexto de Arquivos; abrir uma
  pasta leva para Arquivos nela, abrir um arquivo mostra a prévia e a estrela
  remove. **Armazenamento** mostra o uso do disco de cada raiz via
  `GET /api/storage` e abre a raiz em Arquivos ao tocar; a Início não tem
  Lixeira, não mostra envio nem mini Arquivos, e o endpoint de arquivos
  recentes foi removido. A lupa no topo expande um
  campo de busca inline animado para a esquerda, já focado, sem modal e sem
  trocar a tela ou a aba, com resultados em painel flutuante colado abaixo do
  campo de busca, no desktop e no celular.
- **Navegador de arquivos responsivo:** um clique no desktop (ou toque no
  celular) abre pastas e arquivos; o menu de contexto abre ancorado no ponto do
  clique/toque e dentro da tela. O botão **Selecionar** (ou a ação
  **Selecionar** do menu) ativa a seleção múltipla com caixas na lista/grade,
  **Selecionar todos**, contador, cancelar e ações em lote de favoritar, mover,
  copiar e apagar. Árvore de pastas e arquivos no desktop, modal de
  pastas aberto pelo título no celular, lista em tabela (desktop) / compacta
  (mobile) e grade; sem campo de busca local (a busca é a lupa global do topo
  com painel flutuante) e sem filtros por tipo nem campo **Filtrar arquivos** na
  barra lateral ou em **Meus arquivos**; ordenação por
  nome/modificado/tamanho, num botão compacto no celular junto do seletor de
  pasta, **Novo**, lixeira e do botão único que alterna lista/grade (tudo em
  uma linha, sem corte nem rolagem lateral); seleção, atalhos de teclado no navegador
  (`Enter`, `F2`, `Delete`, setas), menu de ações por item. Ordenação, direção e
  modo lista/grade ficam salvos neste aparelho;
  a listagem usa páginas de 100 itens com cursor no backend e miniaturas WebP
  sem perda para imagens (o original nunca é comprimido). O botão **Novo**
  unifica pasta, texto, foto, vídeo e arquivo. O menu de contexto reúne
  visualizar, baixar, **Favoritar** / **Remover dos favoritos**, renomear, **Mover para…** (navegador de pastas estilo
  Windows, sem input de destino), **Copiar** e **Colar** (também `Ctrl/Cmd+C` e
  `Ctrl/Cmd+V`), **Extrair ZIP** e apagar. Extrair ZIP recusa caminhos
  traversal, links simbólicos e conflitos silenciosos.
- **Operações completas:** criar pasta, criar texto, renomear, mover para…,
  copiar e colar, extrair ZIP, apagar para lixeira com política de conflito, upload fila com
  retomada em blocos de 4 MiB e escolha de política de conflito, câmera no
  Android (`expo-image-picker`, qualidade máxima) e seletor de arquivos
  (`expo-document-picker`), sem compressão dos arquivos enviados.
- **Pré-visualização/editor:** imagem, vídeo (`expo-video`), áudio
  (`expo-audio`), PDF (iframe com blob autenticado no web; no Android as
  páginas são renderizadas localmente pelo `PdfRenderer` do sistema via módulo
  `CaisPdf`, sem abrir outro app), texto editável com hash, conflito otimista
  (`If-Match`) e Word `.docx` visualizado/editado no próprio modal (extração e
  geração com `fflate` e upload em blocos); outros arquivos abrem pelo
  visualizador do sistema ou download.
- **Busca:** a lupa global do topo busca por nome/glob ou conteúdo, no desktop
  e no celular, com debounce, cancelamento no servidor, paginação e avisos de
  truncamento. Não existe campo de busca local na listagem de Arquivos nem
  campo **Filtrar arquivos** na barra lateral ou em **Meus arquivos**.
- **Lixeira:** listagem paginada com linhas simples, um botão **Restaurar**
  por linha (política `refuse`, sem Select por item) e **Esvaziar tudo** com
  confirmação. No servidor, itens no mesmo filesystem do
  `data_dir` ficam em `data_dir/trash`; itens em outra raiz ou mount ficam numa
  lixeira escondida `.cais-trash` na mesma montagem, então o delete é um
  `rename` sem cópia (com fallback de cópia conferida se ela não puder ser
  criada ou validada).
- **Aparência:** o tema é sempre claro (não segue o sistema e não tem troca
  manual). Em **Perfil → Aparência** fica **Imagem de fundo** (padrão Nuvem
  ou imagem local redimensionada e salva no aparelho, com prévia e opção de
  voltar ao padrão).
- **Perfil:** dados da conta, nome do aparelho editável, **Aparência**
  (imagem de fundo) e, para o administrador, **Usuários** (criar, excluir,
  alterar senha), **Pastas permitidas** (sem opção de somente leitura),
  **Atualizações** (apenas a versão atual) e **Cloudflare Access → Token de
  serviço** no app nativo (só configurar, testar ou remover, sem explicações).
  No desktop e no celular, **Perfil** e **Cloudflare Access** seguem o mesmo
  alinhamento compacto: informação/status à esquerda e ações apenas com ícones
  à direita na mesma linha do cabeçalho, com rótulos acessíveis (no Perfil,
  **Renomear** e **Sair**; no Cloudflare, **Testar**, **Trocar/Configurar
  token** e **Remover**); no celular o avatar fica menor e não há botões
  rotulados abaixo do conteúdo. O botão **Sair** fica junto ao card de
  perfil; o topo tem o avatar
  com as iniciais no lugar do antigo botão de sair; a seção **Este aparelho**
  foi removida. No app nativo, as notificações são obrigatórias: sem notificação
  ativa, um aviso não dispensável pede a ativação com **Ativar notificações**
  (e abre as configurações do sistema se a permissão foi negada de vez). Contas
  novas são comuns e um mesmo usuário pode ficar ativo em vários aparelhos ao
  mesmo tempo.
- **Transferência entre contas:** a tela **Transferir** recebe arquivos da
  folha de compartilhamento (`expo-sharing`), escolhe a conta de destino num
  select padronizado (incluindo a própria conta, sem exigir administrador) e
  envia em blocos retomáveis; todos os aparelhos ativos da conta destinatária,
  inclusive os que entrarem depois, acessam o arquivo até cancelar ou expirar. No desktop ela usa a mesma barra lateral de arquivos, e dá para
  arrastar um arquivo da barra para a transferência. O nome e a edição do
  aparelho ficam somente em **Perfil**. Envio e histórico dividem o mesmo cartão
  em celular e desktop. O histórico reúne envios, servidor e recebidos, com
  erros de envio, expiração e sincronização visíveis. No
  Android o envio roda em um `ForegroundService` `dataSync` do módulo local
  `modules/cais-transfer` (Kotlin), com fila persistida, notificação de
  progresso, backoff, retomada pelo offset do servidor e continuidade ao
  fechar o app/remover dos recentes (sujeito às restrições de bateria do
  fabricante). No iOS/web há fallback em JS.
- **Armazenamento local:** em **Início → Armazenamento**, toque no armazenamento
  interno do Android ou em uma unidade acessível do Windows. O app mede o espaço
  livre e total do volume. No Android 11 ou posterior, o app abre as configurações
  de acesso a todos os arquivos após a explicação inicial. Você pode recusar e
  autorizar mais tarde por **Arquivos → Armazenamento local**. O servidor continua
  disponível. O Android 8 a 10 usa a permissão de armazenamento da versão do
  sistema. Em versões anteriores, o seletor de pastas continua disponível para
  transferências. Nas pastas compartilhadas autorizadas, selecione um item para
  copiar, mover, renomear ou enviar para a pasta `.Cais-Lixeira` após confirmar.
  Para recuperar, abra a pasta de lixeira e mova o item de volta. As operações
  recusam conflitos de nome e respeitam as áreas protegidas pelo Android.
- **Recebidos e ações:** o servidor guarda o blob e avisa por push Expo
  (mensagem só de dados) ou o app sincroniza metadados ao entrar na tela,
  voltar para o app, reconectar e por `expo-background-task` (mínimo de 15 min).
  O Histórico só mostra metadados; nada é baixado automaticamente. **Baixar**
  salva em `Downloads/Cais` no Android 10+ via MediaStore ou dispara o download do navegador no web, e só
  então confirma o `ack` daquele aparelho/cliente. **Compartilhar** usa a folha
  nativa/Web Share API (cancelamento e falta de suporte viram estados próprios)
  e **Abrir** usa o cache privado só no app nativo. No iOS, os arquivos
  podem ser abertos e compartilhados pela folha do sistema. O primeiro `ack` não apaga
  o blob nem bloqueia os outros aparelhos; o servidor remove o arquivo em
  cancelamento ou expiração. Caches e fila são separados por servidor e conta
  para não vazar dados ao trocar de sessão; o cache privado não conta como
  arquivo salvo.
- **PWA no navegador:** o build web é exportado pelo Expo (`web.output: single`),
  recebe manifest/ícones/meta por `scripts/patch-web-html.mjs`, ganha service
  worker gerado por `scripts/build-sw.mjs` (mesma política de cache fechada,
  network-first para navegação, sem cache de `/api`) e mostra só o aviso de
  servidor fora do ar (`PwaStatus`), sem convite de instalação. Uma versão nova
  do service worker entra sozinha (`skipWaiting` + reload único), sem botão nem
  aviso de recarregar.
- **Atualização do app Android e toast de avisos:** no Android, o app consulta
  a última release do GitHub; quando existe `cais-android.apk` de versão maior
  que a atual, baixa o APK para o cache, pede a permissão de instalar apps
  desconhecidos (`REQUEST_INSTALL_PACKAGES`) quando falta e abre o instalador
  do sistema pelo módulo `CaisAppUpdate`. Todo aviso transitório — ações,
  erros, falhas de atualização automática e andamento/erro da atualização
  Android — usa o mesmo toast global `Toast`, uma pill pequena e sem faixa
  sobreposta no rodapé (`app/src/appUpdate.ts`, `app/src/nativeUpdate.ts`).

## Estrutura

```text
app/
├── app/                    # expo-router
│   ├── _layout.tsx         # providers, tema, PWA, tarefas de fundo
│   ├── index.tsx           # AppShell universal
│   └── +native-intent.ts   # deep link do compartilhamento
├── public/                 # manifest, ícones e favicon do PWA
├── modules/cais-transfer/  # módulo local Expo (Kotlin/Android)
│   ├── index.ts
│   └── android/...         # TransferService, JobStore, TransferHttp
└── src/
    ├── AppShell.tsx        # login, navegação responsiva e estado global
    ├── api.ts              # cliente expo/fetch com Bearer para toda a API
    ├── ThemeProvider.tsx   # tema claro fixo e imagem de fundo
    ├── components/         # FileBrowser, PreviewModal, Trash, Settings,
    │                       # UI padronizada (Field, Select, DatePicker...)
    ├── screens/            # Início, Login, Arquivos, Transferir (Envio/Histórico)
    ├── pwa.ts              # registro do service worker e eventos PWA
    ├── uploadSource*.ts    # seleção/câmera e leitura em blocos por plataforma
    ├── download*.ts        # download/salvar por plataforma
    ├── transfer.ts         # outbox, envio nativo/fallback, retomada
    ├── webDrag.ts          # arrastar arquivo da barra lateral para Transferir (web)
    ├── inbox.ts            # sync/download/ack
    ├── background.ts       # TaskManager: push silencioso + sync periódico
    ├── notifications.ts    # canal, permissão e Expo push token
    └── storage.ts          # SecureStore/AsyncStorage
```

## Endpoints usados

Além dos endpoints de arquivos já existentes (`roots`, `entries`, `file`, `raw`,
operações, uploads, busca, lixeira, update e settings), o app usa:

| Método | Rota | Uso |
| --- | --- | --- |
| `POST` | `/api/auth/device-login` | Troca usuário/senha por token `cais_dt_…` e registra o aparelho (vários ativos por usuário). |
| `GET` | `/api/devices` | Lista os aparelhos ativos com o usuário de cada um, marcando o atual. |
| `GET/PATCH/DELETE` | `/api/devices/me` | Lê/edita nome e push token; revoga o aparelho atual. |
| `GET/POST` | `/api/users` | Lista usuários e cria conta comum (administrador). |
| `PUT/DELETE` | `/api/users/{id}` / `/password` | Altera senha ou exclui conta comum (administrador). |
| `GET` | `/api/share/targets` | Lista contas para destino (`id`, `username`, `current`). |
| `POST` | `/api/share/transfers` | Cria transferência para uma conta (`target_user_id`) ou aparelho legado. |
| `GET` | `/api/share/transfers` | Histórico da conta paginado por cursor. |
| `PUT` | `/api/share/transfers/{id}` | Envia bloco com `Upload-Offset` (409 devolve `offset` atual). |
| `GET` | `/api/share/transfers/{id}` | Estado e offset confirmado. |
| `POST` | `/api/share/transfers/{id}/complete` | Fecha o upload e avisa o destinatário por push. |
| `GET` | `/api/share/transfers/inbox` | Lista recebidos prontos não confirmados neste aparelho/cliente. |
| `GET` | `/api/share/transfers/{id}/download` | Baixa o blob (somente o destinatário). |
| `POST` | `/api/share/transfers/{id}/ack` | Confirma o recebimento por aparelho/cliente sem apagar o blob. |
| `POST` | `/api/roots/{root}/extract` | Extrai um `.zip` para uma pasta nova com `on_conflict`. |
| `GET` | `/api/storage` | Uso de disco por raiz permitida, sem caminho absoluto (qualquer sessão). |
| `DELETE` | `/api/share/transfers/{id}` | Cancela/descarta. |

Mutações com token Bearer não usam CSRF porque o token não é cookie ambiente.
A autenticação por cookie/CSRF continua no backend para outros clientes e
testes; a sessão SSE de um aparelho é validada por `devices.revoked_at_ms`.

## R8 no Android

O SDK 58 ativa o R8 nos builds release. O `expo-background-task` usa WorkManager/Room e,
sem regras de keep, o R8 remove o construtor reflexivo de `WorkDatabase_Impl` e o app
fecha imediatamente ao abrir. O `app.json` mantém os construtores via
`expo-build-properties.android.extraProguardRules`:

```proguard
-keep class * extends androidx.room.RoomDatabase { <init>(); }
-keep class * extends androidx.work.InputMerger { <init>(); }
```

Essas regras precisam continuar no `app.json` (não edite `android/app/proguard-rules.pro`,
que é gerado pelo prebuild). O build release local confirma o construtor no DEX com
`apkanalyzer dex packages`.

## Build e pipeline

O build oficial do app móvel é feito localmente na pipeline com Gradle, sem
EAS nem `EXPO_TOKEN`:

- `.github/workflows/android.yml`: `workflow_dispatch`, tags `v*` e PR que toca
  `app/**`; configura Node 24, Java 17 e Android SDK 37 (`platforms;android-37.0`,
  `build-tools;37.0.0`, NDK `27.1.12297006`, CMake `3.22.1`), roda `npm ci`,
  `expo prebuild --platform android --no-install --clean` e
  `./gradlew :app:assembleRelease -PreactNativeArchitectures=arm64-v8a`, confere
  a assinatura com `apksigner` e publica o artefato `cais-android-apk`.
- `.github/workflows/release.yml`: na tag `v*`, o job `mobile` gera o APK do
  mesmo jeito e o job `publish` anexa `cais-android.apk` à release; o job
  `prepare` gera o build web guardado como `web-dist` (`app/dist`) para o
  binário Rust embutir.
- O prebuild gera a keystore de debug padrão do template Expo
  (`CN=Android Debug`), a mesma usada nos builds locais; nenhum `.jks` ou senha
  fica no repositório. O APK serve para sideload e atualização pelo próprio app,
  não para a Play Store.
- `app.json` declara `REQUEST_INSTALL_PACKAGES` para o instalador da
  atualização; `extra.eas.projectId` continua no projeto só para o token de
  push do Expo.
- A cada push em `main`, `scripts/bump-version.mjs` alinha a versão em
  `package.json`, `app/package.json`, `app/package-lock.json`, `app/app.json`,
  `Cargo.toml`, `Cargo.lock` e no `build.gradle` do módulo;
  `scripts/check-version.mjs` confere o alinhamento (inclusive em tags `v*`).

Build local do web (usado pelo binário Rust):

```bash
npm --prefix app ci
npm run build          # expo export web + patch html + service worker em app/dist
```

Build local Android (mesmo caminho da pipeline; exige JDK 17 e Android SDK 37):

```bash
cd app
npm ci
npx expo prebuild --platform android --no-install --clean
cd android && ./gradlew :app:assembleRelease -PreactNativeArchitectures=arm64-v8a
```

## Limitações reais e segurança

- **Push imediato no Android exige FCM** configurado no projeto Expo; sem FCM,
  `getExpoPushTokenAsync` falha, Configurações mostra o aviso e a caixa de entrada
  sincroniza ao abrir e pela tarefa periódica de 15 min. iOS exige APNs; o
  envio em segundo plano com o app encerrado pelo sistema é limitado pelo iOS.
- **Atualização automática do Android:** baixa o APK de uma release mais nova do
  GitHub e abre o instalador do sistema; a instalação final e a permissão de
  instalar apps desconhecidos dependem da confirmação do usuário no Android. O
  APK da pipeline usa a keystore de debug do template Expo, não uma chave de
  loja.
- **Teste em aparelho real:** este ambiente não tem celular conectado. Foi
  verificado: `tsc`, export web/Android do Metro, build web estático + service
  worker, build Android Kotlin/Gradle (`assembleDebug`) com o serviço no
  manifest mesclado, E2E Playwright no web contra API mockada e contra o
  binário Rust real (login, listagem, preview/edição, criação de pasta, upload,
  busca, lixeira e ajustes).
- **Token no navegador:** no web o token Bearer fica no `localStorage`; a CSP
  restringe scripts à própria origem (`script-src 'self'`) para reduzir XSS.
  No aparelho fica no SecureStore. O Service Token do Cloudflare Access nunca
  é guardado no navegador: lá vale o login/cookie do próprio Cloudflare Access.
- **Cloudflare Access e WebSocket/EventSource:** o app não usa WebSocket nem
  EventSource hoje. No aparelho, as requisições HTTP, prévias, downloads e a
  fila nativa de envio mandam `CF-Access-Client-Id` e
  `CF-Access-Client-Secret` só para a origem do servidor; no navegador, o vídeo
  em trechos usa o service worker com o cookie same-origin do Access. Se um
  WebSocket ou EventSource for adicionado no futuro, o navegador não aceita
  cabeçalho customizado nesses protocolos: será preciso usar o cookie de sessão
  do Access (com o mesmo cuidado de origem) ou um ticket de curta duração
  emitido pela API, nunca o Service Token na URL.
- O servidor faz relay das transferências; não há descoberta local
  Bluetooth/Wi-Fi Direct. Blobs expiram por padrão em 72 h
  (`transfer_retention_hours`) e entram na limpeza agendada; cancelar antes de
  recebido ou expirar apaga o blob, enquanto o `ack` só marca aquele
  aparelho/cliente como recebido.
- O cliente HTTP nativo não segue redirecionamentos para não vazar o Bearer.
- HTTPS é obrigatório no login; HTTP só é aceito em localhost ou na mesma
  origem web para testes de desenvolvimento. O build Android usa
  `usesCleartextTraffic = false`.
