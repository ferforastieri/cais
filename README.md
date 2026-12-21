# Cais

Navegador de arquivos self-hosted leve para servidores. A ideia é instalar um binário em um servidor ou LXC, apontar raízes do filesystem e usar uma tela de arquivos no navegador, com lista densa, árvore de pastas, ações no botão direito e um visualizador central de mídia.

## Estado atual

O Cais já entrega o navegador de arquivos para uso real em servidor ou LXC:

- administrador único com Argon2id, sessão em cookie `HttpOnly`, CSRF e
  renovação de sessão;
- tela de arquivos com uma lista e a árvore **Meus arquivos**, listagem
  paginada, ações no botão direito, arrastar para mover e um modal central para
  imagem, vídeo, PDF e texto editável com concorrência otimista e download com
  Range;
- upload retomável em blocos de 4 MiB, criação, renomeação, cópia, movimento,
  busca por nome/conteúdo e lixeira com restauração;
- PWA instalável e app Android Tauri que abre a mesma interface;
- auto-update assinado com Ed25519, aplicação imediata, snapshot do SQLite e
  rollback;
- servidor MCP com oito ferramentas de arquivo, token de escopo, taxa e
  auditoria (sem painel na tela principal; o token é criado pela API);
- agente no navegador: o botão **Agente** mostra como instalar e conecta um `opencode serve`
  local sem pedir URL nem token, e o chat usa SSE, permissões e histórico por
  pasta;
- observabilidade com logs de requisição, `/api/metrics` protegido, alertas de
  disco e teste de carga;
- release automática a cada push em `main` com bump de versão, binários musl
  x86_64/aarch64, manifestos assinados, checksums e SBOM;
- `npm run verify`, Playwright e2e e CI no GitHub Actions.

O guia de uso do dia a dia, com uploads, busca, lixeira, chat e MCP, está em
[`.claude/docs/usage.md`](.claude/docs/usage.md). O que ainda não existe está em
[Limitações conhecidas](#limitações-conhecidas).

## Stack

| Camada | Escolha |
| --- | --- |
| API | Rust stable, axum, tokio |
| Banco | SQLite com rusqlite (`bundled`) |
| Assets | Vite, React, TypeScript, Tailwind |
| Mobile | PWA primeiro; Tauri v2 depois |
| Deploy | Binário único e systemd em LXC |
| IA | Endpoint MCP próprio; chat via `opencode serve` |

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
├── web/                  # Vite + React + TypeScript + Tailwind
│   └── src/
├── native/               # app Android Tauri v2 e ponte de compartilhamento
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
npm install
cp cais.toml.example cais.toml   # recomendado; sem arquivo o servidor recusa cookie inseguro
npm run dev:api                  # API em http://127.0.0.1:8787
npm run dev                      # web em http://localhost:5173
```

O front de desenvolvimento roda no Vite; a API sobe separada. Ainda não há proxy automático entre os dois; no binário de produção o build da web é embutido e servido pela própria API. O `cais.toml.example` usa `cookie_secure = "always"` com `allow_insecure_cookies = false`; para login por HTTP local em desenvolvimento, troque para `"never"` e `true`. Em produção use `always` atrás de TLS ou `auto` com `trust_proxy = true` e `trusted_proxies` listando os CIDRs do proxy.

O primeiro acesso é explícito: `GET /api/setup/status` diz se falta administrador e `POST /api/setup` cria a conta uma única vez. A tela de acesso entra com o shell do produto; até lá, o fluxo é pela API documentada em [`.claude/docs/architecture.md`](.claude/docs/architecture.md).

## Uso diário

O fluxo principal é: entrar, escolher a raiz na árvore **Meus arquivos** à
esquerda, abrir arquivos no modal central, editar com **Salvar**, buscar
com `Ctrl+K`, enviar por **Enviar** e apagar pela lixeira. As ações do arquivo
ficam no botão direito (ou no botão `…` da linha), não numa barra no topo.
Em **Ajustes → Pastas permitidas** o administrador escolhe quais pastas o Cais
pode acessar, inclusive `/`, com escrita e exclusão liberadas por padrão.

- **Raízes:** nome escolhido na árvore; o cliente nunca recebe caminho
  absoluto. Arraste uma linha sobre uma pasta da árvore para mover.
- **Upload:** fila com retomada, limite configurável (10 GiB por padrão),
  câmera e aviso de EXIF.
- **Busca:** nome com `*`/`?` ou conteúdo de texto, com Parar e Carregar mais.
- **Lixeira:** 30 dias por padrão, restauração com conflito e esvaziamento
  explícito.
- **Atalhos:** `Ctrl+K` comandos, `Enter` abre, `Espaço` visualiza, `F2` renomeia, `Delete` manda
  para a lixeira.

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
cais mcp                       # MCP por stdio; token em CAIS_MCP_TOKEN
cais uninstall                 # mostra o plano, não remove
sudo cais uninstall --yes      # remove serviço e binário, preserva config/dados
```

O guia completo, com bind mount no Proxmox, permissão de grupo, raiz somente leitura e rollback, está em [`.claude/docs/deployment.md`](.claude/docs/deployment.md).

## MCP

O painel de MCP saiu da tela principal. O endpoint `POST /mcp` continua
exposto, com oito ferramentas de arquivo e token de capacidade (crie o token por
`POST /api/mcp/tokens`). O token tem raízes, operações (`read`/`write`), globs negados,
validade, limite de bytes e taxa por minuto; o valor aparece uma vez e fica
guardado como hash. `fs_delete` sempre usa a lixeira, `fs_write` exige
`if_match` e toda chamada fica auditada.

O modo stdio (`cais mcp`) usa `CAIS_MCP_TOKEN` ou arquivo `0600` e serve para um
harness no mesmo host. Detalhes em [`.claude/docs/ai-layer.md`](.claude/docs/ai-layer.md).

## Agente e chat

O botão **Agente** abre a tela de conexão: **Iniciar** baixa e inicia o
`opencode serve` em `127.0.0.1:4096`, sem comando, URL ou token, já com o MCP
do Cais integrado para todas as pastas permitidas. O agente é instalado junto
do Cais no servidor, não nas pastas abertas. Cada pasta tem uma sessão, o
histórico fica no SQLite e as respostas chegam por SSE. Permissões aparecem
como cartões com Aprovar, Sempre (com confirmação de escopo), Editar e Recusar;
**Parar** cancela o turno local e pede interrupção ao harness.

O MCP integrado dá ao harness as ferramentas de arquivo do Cais, mas as
ferramentas nativas do harness continuam rodando com o usuário do harness.
Para escopo estrito, desligue shell e arquivo nativos; a interface mostra esse
aviso.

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

O front é instalável como PWA. O manifest fica em `web/public/manifest.webmanifest`, os ícones em `web/public/icons/` e o service worker é gerado no build por `web/scripts/build-sw.mjs` em `web/dist/sw.js`. Não há dependência nova: o gerador só usa `node:fs` e `node:crypto`.

O service worker só é registrado no build de produção e em contexto seguro (`https://` ou `localhost`). Em desenvolvimento o Vite serve módulos sem hash, então não há service worker para não esconder alterações; em HTTP de rede local o registro é recusado.

### Estratégia de cache

- O shell é precacheado no install: `index.html` servido em `/`, manifest, ícones e os arquivos com hash em `/assets/`. A lista é fechada: só esses caminhos entram no cache.
- Navegação é **network-first** e **nunca grava no cache em runtime**. Um proxy ou portal de wifi que devolva 200 para uma rota qualquer não consegue substituir o shell guardado; offline o app cai no último shell do build.
- Os caminhos precacheados (`/assets/` e `/icons/`, manifest e favicon) são **cache-first**. Qualquer outro GET da mesma origem que não esteja na lista é ignorado pelo service worker e segue direto para a rede: a política é negar por padrão.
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

## App Android

O app fica em [`native/`](native/README.md) e usa Tauri v2. A tela local só
configura o servidor por URL ou QR, testa `/health` e abre a mesma interface
servida pelo Cais no WebView; a sessão fica no armazenamento privado do app e é
renovada por `/api/auth/renew` enquanto há uso. O Android também recebe
`ACTION_SEND`: o Kotlin copia o arquivo, pede confirmação e envia para a pasta
ativa usando o cookie da sessão.

O caminho oficial de build é o workflow `.github/workflows/android.yml`, em
`workflow_dispatch` e tags `v*`. Ele instala SDK/NDK, compila o APK release e
assina com os secrets `ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD` e
`ANDROID_KEY_ALIAS`. O artefato `cais-android-<ref>` contém o APK e o job imprime
tamanho e SHA-256. Sem SDK local, o build Android não roda nesta máquina.

## Verificação

```bash
npm ci
npm run verify
```

O comando roda checagem de tipos, lint, Vitest e build do Vite antes de formatação Rust, Clippy e testes Rust. A web vem primeiro porque o `rust-embed` embute o `web/dist` real no binário. O CI executa o mesmo comando.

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
npm run build
cargo build -p cais-api
npx playwright install chromium   # uma vez
npm run test:e2e                  # login, navegação, upload, edição, busca, MCP e chat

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
| MCP `fs_list`, 200 chamadas, concorrência 2 | 123,8 chamadas/s, p95 de 38,3 ms |
| Rajada de 16 chamadas MCP no mesmo token | 12 recusas 429 (teto de 2 por token) |
| Memória do processo | 19,2 MiB em repouso, pico de 54,1 MiB |
| Erros 5xx no teste | 0 |

O limite de memória do systemd é 1 GiB; o pico medido ficou em 54,1 MiB. Números
de outra máquina, com cache frio ou build release, podem ser diferentes.

## Limitações conhecidas

- **Um administrador.** Não há criação de outros usuários nem papéis na
  interface; a coluna `role` existe para evolução.
- **Chat externo.** O harness não é uma sandbox do Cais. O escopo de arquivos
  do Cais só vale pelo MCP; o aviso na interface e no modelo de ameaças é
  explícito.
- **MCP sem upload/restauração.** As oito ferramentas não incluem upload de
  arquivo novo nem restauração de lixeira. `fs_write` não guarda a versão
  anterior; use `if_match` e backup.
- **Atualização do banco.** O rollback restaura o binário e o snapshot do
  SQLite, mas uma migração incompatível precisa de release aditiva e backup.
- **Android.** O APK é gerado pelo workflow Android e ainda não é anexado à
  release do servidor; o teste em aparelho real continua manual.
- **Sem stack externa de métricas.** Não há Prometheus/Grafana nesta versão;
  `/api/metrics` é para leitura autenticada.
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
- [IA](.claude/docs/ai-layer.md)
- [Uso diário](.claude/docs/usage.md)
- [Modelo de ameaças](.claude/docs/threat-model.md)
- [Implantação](.claude/docs/deployment.md)
- [Atualização assinada](.claude/docs/update.md)
- [Release assinada](.claude/docs/release.md)

## Licença

A licença será definida antes da primeira release pública.
