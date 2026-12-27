# Cais

Navegador de arquivos self-hosted leve para servidores. A ideia é instalar um binário em um servidor ou LXC, apontar raízes do filesystem e usar a mesma interface universal feita em Expo (React Native Web no navegador e app nativo em Android/iOS), com lista densa, árvore de pastas, ações por item e visualizador central de mídia.

## Estado atual

O Cais já entrega o navegador de arquivos para uso real em servidor ou LXC:

- administrador e contas comuns com Argon2id, login de aparelho por token Bearer
  (além da sessão em cookie `HttpOnly`/CSRF no backend); um mesmo usuário pode
  ficar ativo em vários aparelhos e o administrador cria, exclui e altera senhas
  em **Perfil → Usuários**;
- app universal em **Expo SDK 58 + Expo Router + React Native Web**: o mesmo
  código roda no navegador (PWA) e em Android/iOS, com tela de arquivos densa,
  árvore **Meus arquivos**, listagem paginada, filtros/ordenação, ações por item
  e modal central para imagem, vídeo, áudio, PDF e texto editável com
  concorrência otimista;
- upload retomável em blocos de 4 MiB, criação de pasta/texto, renomeação,
  cópia, movimento, busca por nome/conteúdo e lixeira com restauração;
- compartilhamento nativo entre aparelhos com o Cais: o envio continua em
  segundo plano no Android (`ForegroundService` Kotlin) e o destinatário recebe
  pelo servidor Cais com push/segundo plano;
- auto-update assinado com Ed25519, aplicação imediata, snapshot do SQLite e
  rollback;
- observabilidade com logs de requisição, `/api/metrics` protegido, alertas de
  disco e teste de carga;
- release automática a cada push em `main` com bump de versão, binários musl
  x86_64/aarch64, manifestos assinados, checksums e SBOM;
- `npm run verify`, Playwright e2e e CI no GitHub Actions.

O guia de uso do dia a dia, com uploads, busca, lixeira e transferência, está em
[`.claude/docs/usage.md`](.claude/docs/usage.md). O que ainda não existe está em
[Limitações conhecidas](#limitações-conhecidas).

## Stack

| Camada | Escolha |
| --- | --- |
| API | Rust stable, axum, tokio |
| Banco | SQLite com rusqlite (`bundled`) |
| App | Expo SDK 58, Expo Router, React Native Web, TypeScript |
| Mobile | Mesmo app Expo, módulo nativo Kotlin Android |
| Deploy | Binário único e systemd em LXC |

## Estrutura

```text
cais/
├── api/                  # crate Rust do servidor
│   └── src/
│       ├── config.rs     # TOML, ambiente e validação de raízes
│       ├── db.rs         # SQLite, migrações e schema base
│       ├── auth.rs       # Argon2id, sessões, tokens e CSRF
│       ├── cli.rs        # status, doctor e uninstall
│       ├── http/         # rotas, cookies, saúde e assets embutidos
│       ├── lib.rs        # estado compartilhado e roteador
│       └── main.rs       # binário `cais`
├── app/                  # app universal Expo (web + Android/iOS)
│   ├── app/              # rotas expo-router e layout
│   ├── public/           # manifest e ícones do PWA
│   └── src/              # telas, API, tema, PWA e transferências
├── scripts/              # build web/PWA, versão, release e e2e
├── .claude/docs/         # documentação normativa
├── .github/              # templates e CI
├── install.sh            # instalador Debian/Ubuntu com systemd
├── cais.toml.example     # configuração de exemplo
├── Cargo.toml            # workspace
└── package.json          # scripts da raiz
```

## Requisitos

- Rust stable com `rustfmt` e `clippy` (o `rust-toolchain.toml` cuida do canal).
- Node.js 24 ou superior.
- npm 11 ou superior.

## Como rodar

```bash
npm install                      # Playwright do e2e
npm --prefix app ci              # dependências do app Expo
cp cais.toml.example cais.toml   # recomendado; sem arquivo o servidor recusa cookie inseguro
npm run dev:api                  # API em http://127.0.0.1:8787
npm run dev                      # app web (Expo/Metro) em http://localhost:8081
```

O app de desenvolvimento roda no Expo; a API sobe separada. Para o app web alcançar a API em outra porta sem proxy, informe `http://127.0.0.1:8787` na tela de login; `localhost`/mesma origem são aceitos em HTTP para desenvolvimento. No binário de produção o build web (`app/dist`) é embutido e servido pela própria API. O `cais.toml.example` usa `cookie_secure = "always"` com `allow_insecure_cookies = false`; para login por HTTP local em desenvolvimento, troque para `"never"` e `true`. Em produção use `always` atrás de TLS ou `auto` com `trust_proxy = true` e `trusted_proxies` listando os CIDRs do proxy.

O primeiro acesso é explícito: `GET /api/setup/status` diz se falta administrador e `POST /api/setup` cria a conta uma única vez. A tela de acesso entra com o shell do produto; até lá, o fluxo é pela API documentada em [`.claude/docs/architecture.md`](.claude/docs/architecture.md).

## Uso diário

O fluxo principal é: entrar e ver a tela **Início**, com **Envio em
andamento** e **Arquivos recentes** em linhas compactas com ícones e
miniaturas; tocar num recente abre a prévia do arquivo original e **Todos
os arquivos** (ou a aba **Arquivos**) abre o navegador, onde se escolhe a raiz
na árvore **Meus arquivos** à esquerda (ou no seletor de pasta no celular). A
lupa no topo abre um campo de busca inline ao lado do ícone, já em foco, sem
modal e sem trocar a tela ou a aba, com resultados em painel flutuante;
abrir um resultado leva para **Arquivos**. Arquivos não tem campo de busca
local, os recentes não têm botão de atualizar e, no Android, o botão físico de
voltar sobe um nível nas pastas e fecha a busca do topo antes de mudar de tela.
A ordenação, o modo lista/grade e o
filtro de **Meus arquivos** ficam salvos localmente; a listagem usa páginas de
100 itens no backend e miniaturas WebP sem perda só para exibição, sem
comprimir uploads, transferências, downloads ou o arquivo original. Os arquivos abrem no modal central, editam
com **Salvar** e podem ser enviados ou apagados pela lixeira. As ações do
arquivo ficam no botão `…` da linha, com **Mover para…** e **Copiar para…** (o
arraste foi removido para não depender de mouse/touch específico). A
**Lixeira** fica dentro de **Arquivos**, no botão **Lixeira** da barra de
ferramentas. Ao lado esquerdo da lupa no topo, o botão **Aparência** abre a
seção **Tema**, com lâmpada e interruptor para alternar claro/escuro: a
animação de luz parte do ponto clicado, apaga a tela, troca o tema e acende de
volta. A janela também tem a imagem de fundo (padrão Nuvem ou uma imagem local
do aparelho).
Em **Perfil** ficam a conta, o nome do aparelho, as notificações, o token do Cloudflare Access (no app nativo), sair e, para
o administrador, **Usuários**, **Pastas permitidas** e **Atualizações**.

- **Raízes:** nome escolhido na árvore; o cliente nunca recebe caminho
  absoluto.
- **Upload:** fila com retomada, limite configurável (10 GiB por padrão),
  câmera no Android e seleção universal de arquivos.
- **Busca:** campo no navegador de arquivos e lupa inline no topo, por nome com `*`/`?` ou conteúdo de texto, com Carregar mais; recentes, listagem e busca usam paginação por cursor no backend.
- **Desempenho sem perda:** miniaturas WebP sem perda para listas/grade (o original nunca é alterado ou comprimido), câmera na qualidade máxima, páginas de 100 itens, cache de snapshots e miniaturas limitado no servidor, sem polling de listagem no app.
- **Lixeira:** 30 dias por padrão, restauração com conflito e esvaziamento
  explícito.
- **Atalhos no navegador:** setas navegam, `Enter` abre, `F2` renomeia,
  `Delete` manda para a lixeira; no editor, `Ctrl/Cmd+K` foca a busca interna.

Detalhes e telas em [`usage.md`](.claude/docs/usage.md).

## Instalação em servidor ou LXC

O alvo é Debian/Ubuntu com systemd, sem Docker obrigatório e sem rodar como root:

```bash
cargo build --release
sudo ./install.sh --binary ./target/release/cais \
  --root dados:/srv/dados \
  --root documentos:/srv/documentos:ro
```

O instalador cria o usuário `cais`, os diretórios, a configuração inicial, a
unit do systemd com hardening e o drop-in das raízes de escrita. Config e dados
são preservados em upgrades e no `cais uninstall` padrão; o binário anterior
fica em `/usr/local/bin/cais.previous` para rollback. Ele para o timer durante
um upgrade e só o inicia depois que o serviço principal passa no health.

O instalador também cria `cais-update.timer`, que checa release assinada a cada
15 minutos e aplica assim que encontra uma versão nova. `sudo cais update --check`
só valida o manifesto e não reinicia o serviço. Detalhes em
[`.claude/docs/update.md`](.claude/docs/update.md) e no pipeline de
[release](.claude/docs/release.md).

Um binário de release pode ser instalado sem compilar:

```bash
gh release download <tag> --repo ferforastieri/cais --pattern "*"
ARCH="$(uname -m)"
chmod +x install.sh "cais-${ARCH}-unknown-linux-musl"
sudo ./install.sh --binary "./cais-${ARCH}-unknown-linux-musl"
```

Confira `SHA256SUMS` e o manifesto assinado antes de instalar uma release
publicada.

Operação:

```bash
cais status                    # config, serviço, banco, raízes e porta
cais doctor                    # permissões, disco, schema, unit e hardening
cais uninstall                 # mostra o plano, não remove
sudo cais uninstall --yes      # remove serviço e binário, preserva config/dados
```

O guia completo, com bind mount no Proxmox, permissão de grupo, raiz somente leitura e rollback, está em [`.claude/docs/deployment.md`](.claude/docs/deployment.md).

## Release e verificação de assinatura

O CI constrói os binários e o artefato **sem assinatura**. A assinatura Ed25519
acontece no job `sign`, no environment `release`; a chave é um secret do
environment, nunca do repositório. O assinador é um script Node mínimo e o
binário do artefato não recebe a chave. A cada push em `main`, o pipeline faz
bump automático da versão patch, assina e **publica a release automaticamente**
(ou `workflow_dispatch` em `main` força uma nova release).

Cada release publicada tem binários musl x86_64/aarch64, `update-x86_64.json`,
`update-aarch64.json`, `.sig` dos binários, `install.sh`, `SHA256SUMS`,
`SHA256SUMS.sig`, `sbom.cdx.json`, `RELEASE.md`, `provenance.intoto.json` e os
scripts `verify-detached-signature.mjs` e `verify-provenance.mjs`. A chave
pública fica embutida no binário.

Baixe todos os assets e rode os comandos na pasta deles. Os scripts de
verificação vão no próprio release, junto de `SHA256SUMS`.

Antes de instalar uma release baixada:

```bash
node verify-detached-signature.mjs \
  --file SHA256SUMS --signature SHA256SUMS.sig \
  --public-key cb43b58a76766f1701f5b2de131f0f9a11f0bc4fd112df33ea15423aa409f399
sha256sum -c SHA256SUMS
chmod +x "cais-$(uname -m)-unknown-linux-musl"
./cais-$(uname -m)-unknown-linux-musl update verify --manifest update-x86_64.json
./cais-$(uname -m)-unknown-linux-musl update verify --manifest update-aarch64.json
node verify-provenance.mjs --statement provenance.intoto.json --base-dir . \
  --public-key cb43b58a76766f1701f5b2de131f0f9a11f0bc4fd112df33ea15423aa409f399
```

O updater valida a assinatura do payload e o SHA-256 do binário. O `.sig` é uma
assinatura destacada do arquivo inteiro para auditoria externa. O fluxo de
build, assinatura e publicação automática está em
[`.claude/docs/release.md`](.claude/docs/release.md).

## PWA e uso no celular

O front web sai do mesmo app Expo (`app/`) com `expo export --platform web`; o build (`npm run build`) roda `scripts/patch-web-html.mjs` e `scripts/build-sw.mjs` para gerar `app/dist/manifest.webmanifest`, `app/dist/sw.js` e os assets com hash. O manifest e os ícones ficam em `app/public/`.

O service worker só é registrado no build de produção e em contexto seguro (`https://` ou `localhost`). Em desenvolvimento o Metro serve os módulos, então não há service worker para não esconder alterações; em HTTP de rede local o registro é recusado.

### Estratégia de cache

- O shell é precacheado no install: `index.html` servido em `/`, manifest, ícones e os arquivos com hash em `/_expo/static/` e `/assets/`. A lista é fechada: só esses caminhos entram no cache.
- Navegação é **network-first** e **nunca grava no cache em runtime**. Um proxy ou portal de wifi que devolva 200 para uma rota qualquer não consegue substituir o shell guardado; offline o app cai no último shell do build.
- Os caminhos precacheados (`/assets/`, `/_expo/static/`, `/icons/`, manifest e favicon) são **cache-first**. Qualquer outro GET da mesma origem que não esteja na lista é ignorado pelo service worker e segue direto para a rede: a política é negar por padrão.
- `/api/`, `/health`, `/version` e `/sw.js` nunca passam pelo cache: conteúdo de pasta e respostas de sessão não são guardados.
- Cada build gera um hash novo no nome do cache (`cais-shell-<hash>`). O hash cobre os arquivos do build e também o texto do service worker, para que uma mudança só na lógica do SW troque o cache. Ele identifica o build; **não assina** os assets nem o próprio `sw.js`. A proteção de transporte é o HTTPS; o servidor continua sendo confiável.
- O worker novo fica em espera e o app mostra “Nova versão do Cais pronta”. “Recarregar” envia `SKIP_WAITING`, ativa o worker, apaga os caches antigos no activate e recarrega uma vez. Se a pessoa ignorar o aviso e recarregar manualmente, o carregamento seguinte encontra o worker em espera, ativa e recarrega uma vez; não fica mistura de HTML novo com cache velho.
- Uma aba já aberta continua com o JavaScript antigo até recarregar. A API é compatível dentro da mesma release; depois de uma atualização, recarregue as abas antigas antes de continuar usando.
- Ao voltar a conexão, “Tentar de novo” consulta `/health` e refaz as leituras no lugar, sem recarregar a página: painel, caminho, seleção e rascunho do editor continuam onde estavam.
- A página offline de emergência só aparece se o shell ainda não tiver sido guardado. Ela responde com CSP `default-src 'none'`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` e `Permissions-Policy` sem câmera, microfone ou geolocalização.

### Testar service worker e instalação

Instalação, câmera e service worker exigem **contexto seguro**. O Cais só mostra o convite de instalação e habilita a câmera em `https://` ou em `localhost`; em `http://192.168.x.x` o navegador não registra o service worker, a câmera fica desabilitada e o app explica que é preciso HTTPS. Não use `chrome://flags` para tratar HTTP como seguro, nem em teste: isso desliga a proteção que o recurso pressupõe.

Para testar no celular na rede local:

1. Faça o build e suba o binário: `npm run build && cargo build -p cais-api`, depois rode `cais` com o `cais.toml` apontando para a raiz.
2. Coloque um proxy TLS local na frente (Caddy, nginx ou o proxy da sua rede) e abra `https://cais.exemplo.local` no aparelho. O certificado precisa ser confiável no aparelho; no iOS, instale e confie no certificado antes de abrir o Safari. Para um certificado local, use `mkcert` e confie na CA gerada no aparelho.
3. No Android, o menu do Chrome oferece “Instalar app”; no iOS, use Safari → Compartilhar → “Adicionar à Tela de Início”. O botão “Como instalar” no app mostra o passo a passo da plataforma.
4. Para conferir o shell offline, abra o app uma vez com o service worker ativo, pare o servidor e recarregue: a página deve abrir com o aviso “Servidor fora do ar”. Suba o servidor e use “Tentar de novo”; a lista deve voltar sem perder o caminho nem o rascunho aberto.
5. Para conferir a atualização, gere um build novo e recarregue com o servidor no ar: o aviso de nova versão aparece; “Recarregar” aplica. Recarregar manualmente com a versão em espera também aplica, com uma recarga única.

### Câmera e arquivos

O seletor de arquivos e a câmera enviam o arquivo escolhido. O Cais não filtra o tipo no cliente: um gerenciador de arquivos deve aceitar o que a pessoa escolheu e deixar o servidor decidir. A fila mostra o nome, o tipo informado pelo navegador e o motivo exato quando o servidor recusa. Fotos tiradas pela câmera podem carregar metadados EXIF, inclusive GPS: o Cais não remove esses metadados e avisa isso na fila de envio.

## App universal (Expo) e transferência entre aparelhos

O app fica em [`app/`](app/README.md) e usa Expo SDK 58 com Expo Router e React
Native Web: o mesmo código atende navegador (PWA) e Android/iOS, sem Vite,
Tauri ou WebView. Ele faz login com a conta do Cais, registra o aparelho com
token próprio e lista os usuários com aparelho conectado. A interface reúne
arquivos, busca, lixeira, editor/visualizador, perfil/configurações,
atualizações e transferências entre usuários.

- **Enviar:** compartilhe um arquivo de qualquer app escolhendo **Cais** na
  folha de compartilhamento do sistema, ou use **Novo envio**. Selecione
  o aparelho de destino (um usuário pode ter vários); o arquivo vai em blocos
  retomáveis de 4 MiB para `data_dir/share` no servidor Cais. No navegador o
  envio acontece enquanto a página está aberta, com progresso, cancelamento e
  retentativa; no desktop a tela **Transferir** tem a mesma barra lateral de
  arquivos, e dá para arrastar um arquivo da barra para a transferência. O nome
  deste aparelho fica editável dentro do cartão **Envio em andamento**; a tela
  tem só duas partes, **Envio em andamento** e **Histórico**, com envio à
  esquerda e o histórico unificado (envios, servidor e recebidos) à direita,
  sem divisória entre as colunas, mostrando erros de envio, expiração e
  sincronização no próprio cartão.
- **Segundo plano:** no Android, um `ForegroundService` Kotlin do módulo
  `modules/cais-transfer` mantém a fila persistida, mostra progresso na
  notificação, espera e retoma a rede e continua com o app em segundo plano ou
  removido dos recentes (sujeito às restrições de bateria do fabricante).
- **Receber:** o servidor avisa o aparelho destinatário por push do Expo
  (mensagem só de dados, configurando FCM/APNs no projeto Expo), ou o app
  sincroniza ao abrir e por `expo-background-task` (mínimo de 15 min). O app
  baixa, confirma o recebimento e o servidor apaga o blob. Sem FCM, o push
  imediato fica indisponível e a sincronização periódica/ao abrir continua.
- **Arquivos recebidos:** ficam no armazenamento privado do app; a aba
  **Recebidos** abre, compartilha ou salva em `Downloads/Cais` no Android 10+.
- **Backend:** `POST /api/auth/device-login` cria o token de aparelho;
  `GET /api/devices` lista os aparelhos ativos com o usuário de cada um,
  `PATCH/DELETE /api/devices/me` edita/revoga o aparelho atual e
  `/api/users` gerencia contas comuns e senhas (administrador);
  `POST/GET/PUT /api/share/transfers`, `/inbox`, `/complete`, `/download` e
  `/ack` fazem a transferência. Blobs expiram em 72 horas por padrão
  (`transfer_retention_hours`) e entram na limpeza agendada. Push pode ser
  desligado com `push_enabled = false`.

O build oficial é o EAS Build com o perfil `production` (APK) na conta pessoal
`fernandoexpodev` (`@fernandoexpodev/cais-mobile`). O workflow
`.github/workflows/android.yml` roda em `workflow_dispatch`, tags `v*` e PR de
`app/**`; o job `mobile` do `release.yml` também gera o APK na tag e o job
`publish` o anexa à release mais recente, sem bloquear a publicação do servidor
se o Expo falhar. O secret `EXPO_TOKEN` é obrigatório para o build no CI; a
keystore fica no EAS, não no repositório. Os detalhes, limitações (push sem FCM,
iOS e teste em aparelho real) e endpoints estão em
[`app/README.md`](app/README.md).

## Verificação

```bash
npm --prefix app ci
npm run verify
```

O comando roda checagem de tipos e build web/PWA do Expo (`app/dist`) antes de formatação Rust, Clippy e testes Rust. O build web vem primeiro porque o `rust-embed` embute `app/dist` no binário. O CI executa o mesmo comando e um smoke e2e Playwright (`npm run test:e2e`).

## Observabilidade e capacidade

- Cada requisição recebe um `x-request-id` e uma linha estruturada com a rota
  casada, o status e a duração. Query, corpo, cookie e nome de arquivo não
  entram no log; a rota é o padrão (`/api/roots/{root}/entries`), não o caminho
  cru.
- `GET /api/metrics` exige a sessão do administrador e devolve contadores de
  requisição e erro, latência p50/p95/p99, uso por rota, disco do `data_dir` e
  das raízes, estado da atualização e alertas.
- `/health` inclui alertas de disco sem o espaço livre atual nem caminhos. O
  processo grava `disco_baixo` no journal quando o limite de 1 GiB é atingido e
  `disco_critico` no limite de 256 MiB. Os valores atuais ficam em
  `/api/metrics`. A interface já mostra “Servidor fora do ar” quando a API não
  responde.
- Logs ficam em `journalctl -u cais`; use `log_format = "json"` para coleta.
  O systemd limita o processo a `MemoryMax=1G`.

Testes de ponta a ponta e carga:

```bash
npm --prefix app ci
npm install
npm run build
cargo build -p cais-api
npx playwright install chromium   # uma vez
npm run test:e2e                  # smoke do app universal (login, arquivos, busca, lixeira, configurações, envio/recebidos)

LOAD_FILES=100000 LOAD_UPLOAD_MIB=2048 npm run load:test
```

O CI roda o Playwright em todo push e pull request. O teste de carga é manual
(`workflow_dispatch`) e grava um relatório JSON.

Medição de referência em 10/12/2026, build debug, SSD local e cache quente:

| Cenário | Medida |
| --- | --- |
| Pasta com 100 mil arquivos: primeira listagem | 445 ms (500 itens por página) |
| Listagens seguintes da mesma pasta | 9 ms |
| Busca por nome na pasta de 100 mil | 560 ms |
| Upload de 2 GiB em blocos de 4 MiB | 13,4 s (152,6 MiB/s) |
| `/health` durante o upload | p95 de 5,9 ms |
| Memória do processo | 19,2 MiB em repouso, pico de 54,1 MiB |
| Erros 5xx no teste | 0 |

O limite de memória do systemd é 1 GiB; o pico medido ficou em 54,1 MiB. Números
de outra máquina, com cache frio ou build release, podem ser diferentes.

## Limitações conhecidas

- **Contas comuns.** O administrador cria, exclui e altera senhas em **Perfil →
  Usuários**; contas comuns não administram pastas nem usuários, e um mesmo
  usuário pode ficar ativo em vários aparelhos ao mesmo tempo.
- **Atualização do banco.** O rollback restaura o binário e o snapshot do
  SQLite, mas uma migração incompatível precisa de release aditiva e backup.
- **Android/iOS.** O APK é gerado pelo EAS e anexado à release; push imediato
  exige credenciais FCM/APNs no projeto Expo e o teste em aparelho real com o
  app fechado continua manual. No iOS, o envio em segundo plano com o app
  encerrado é limitado pelo sistema.
- **Sem stack externa de métricas.** Não há Prometheus/Grafana nesta versão;
  `/api/metrics` é para leitura autenticada.
- **Vídeo no navegador.** A reprodução por trechos depende do service worker e
  de o Cais estar no mesmo endereço do servidor. Sem isso, vídeos acima de
  64 MiB pedem download. O salto por `Range` também depende do índice do
  arquivo: sem `moov`/cues o navegador pode ler do início até o ponto escolhido.
- **Carga.** Os números do README são de um host local com cache quente, build
  debug; não são garantia para todo servidor.
- **Release.** O pipeline publica automaticamente uma nova release patch a cada
  push em `main`; o environment `release` ainda depende da política de aprovação
  configurada no GitHub.

## Fluxo de trabalho

Leia [`.claude/docs/workflow.md`](.claude/docs/workflow.md) antes de abrir branch. Em resumo:

- issue primeiro;
- uma branch por tarefa, criada a partir da `develop`;
- menor mudança que atende aos critérios;
- `npm run verify` verde;
- PR revisado, merge na `develop` por quem decide;
- a `main` só recebe o PR de release `develop` → `main`;
- nunca commit ou push direto na `main` nem na `develop`.

Convenções de commit e branch: [`.claude/docs/git-conventions.md`](.claude/docs/git-conventions.md).

## Documentação

- [Fluxo](.claude/docs/workflow.md)
- [Git](.claude/docs/git-conventions.md)
- [Qualidade](.claude/docs/quality-pipeline.md)
- [Arquitetura](.claude/docs/architecture.md)
- [Segurança](.claude/docs/security.md)
- [Frontend](.claude/docs/frontend-guidelines.md)
- [Uso diário](.claude/docs/usage.md)
- [Modelo de ameaças](.claude/docs/threat-model.md)
- [Implantação](.claude/docs/deployment.md)
- [Atualização assinada](.claude/docs/update.md)
- [Release assinada](.claude/docs/release.md)

## Licença

A licença será definida antes da primeira release pública.
