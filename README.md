# Cais

Navegador de arquivos self-hosted leve para servidores. A ideia é instalar um binário em um servidor ou LXC, apontar raízes do filesystem e usar uma interface de dois painéis no navegador, com a densidade do FileZilla e acabamento moderno.

## Estado atual

**Servidor base.** Este repositório tem a base técnica, não o produto:

- workspace Rust com axum, tokio, rusqlite, argon2, rust-embed e tracing;
- configuração TOML com bind, diretório de dados, usuário de serviço, cookies, logs e raízes canonicalizadas;
- primeiro acesso explícito que cria o administrador com Argon2id, sem usuário ou senha padrão;
- sessão em cookie `HttpOnly` com token hasheado no SQLite, expiração e logout;
- CSRF obrigatório em toda mutação da API;
- `/health` e `/api/health` com versão, commit e uptime;
- atualização automática assinada com Ed25519, janela de manutenção e rollback;
- servidor MCP com oito ferramentas de arquivo, token de escopo e auditoria;
- chat no navegador ligado a um `opencode serve`, com sessão por pasta, SSE e aprovação de permissões;
- front React embutido no binário com fallback de SPA;
- SQLite com WAL, foreign keys e migrações de usuário e sessão;
- portão `npm run verify` e CI no GitHub Actions;
- documentação normativa em [`.claude/docs/`](.claude/docs/README.md).

A API cobre navegação, leitura e escrita, lixeira, busca, uploads, atualização assinada, o servidor MCP e o chat no navegador. MCP de upload/restauração e telas administrativas maiores entram em issues próprias; o app mobile é a issue #9.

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

## Instalação em servidor ou LXC

O alvo é Debian/Ubuntu com systemd, sem Docker obrigatório e sem rodar como root:

```bash
cargo build --release
sudo ./install.sh --binary ./target/release/cais \
  --root dados:/srv/dados \
  --root documentos:/srv/documentos:ro
```

O instalador cria o usuário `cais`, os diretórios, a configuração inicial, a unit do systemd com hardening e o drop-in das raízes de escrita. Config e dados são preservados em upgrades e no `cais uninstall` padrão; o binário anterior fica em `/usr/local/bin/cais.previous` para rollback. O instalador também cria `cais-update.timer`, que checa release assinada a cada 15 minutos e aplica dentro da janela de manutenção; detalhes em [`.claude/docs/update.md`](.claude/docs/update.md).

Operação:

```bash
cais status                    # config, serviço, banco, raízes e porta
cais doctor                    # permissões, disco, schema, unit e hardening
cais mcp                       # MCP por stdio; token em CAIS_MCP_TOKEN
cais uninstall                 # mostra o plano, não remove
sudo cais uninstall --yes      # remove serviço e binário, preserva config/dados
```

O guia completo, com bind mount no Proxmox, permissão de grupo, raiz somente leitura e rollback, está em [`.claude/docs/deployment.md`](.claude/docs/deployment.md).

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
- [Implantação](.claude/docs/deployment.md)
- [Atualização assinada](.claude/docs/update.md)

## Licença

A licença será definida antes da primeira release pública.
