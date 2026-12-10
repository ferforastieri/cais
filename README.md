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
- front React embutido no binário com fallback de SPA;
- SQLite com WAL, foreign keys e migrações de usuário e sessão;
- portão `npm run verify` e CI no GitHub Actions;
- documentação normativa em [`.claude/docs/`](.claude/docs/README.md).

A listagem e a navegação por diretórios entram na API a partir da issue #3. Ainda não há leitura de conteúdo, escrita, lixeira, MCP, telas de produto nem app mobile; cada um entra em issue própria.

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
│       ├── http/         # rotas, cookies, saúde e assets embutidos
│       ├── lib.rs        # estado compartilhado e roteador
│       └── main.rs       # binário `cais`
├── web/                  # Vite + React + TypeScript + Tailwind
│   └── src/
├── .claude/docs/         # documentação normativa
├── .github/              # templates e CI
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

## PWA e uso no celular

O front é instalável como PWA. O manifest fica em `web/public/manifest.webmanifest`, os ícones em `web/public/icons/` e o service worker é gerado no build por `web/scripts/build-sw.mjs` em `web/dist/sw.js`. Não há dependência nova: o gerador só usa `node:fs` e `node:crypto`.

O service worker só é registrado no build de produção (`npm run build`). Em desenvolvimento o Vite serve módulos sem hash, então não há service worker para não esconder alterações.

### Estratégia de cache

- O shell é precacheado no install: `index.html` servido em `/`, manifest, ícones e os arquivos com hash em `/assets/`.
- Navegação é **network-first**: online sempre busca o HTML novo; offline cai no último shell guardado.
- `/assets/` e `/icons/` são **cache-first**, porque os nomes têm hash e são imutáveis.
- `/api/`, `/health`, `/version` e `/sw.js` nunca passam pelo cache: conteúdo de pasta e respostas de sessão não são guardados.
- Cada build gera um hash novo no nome do cache (`cais-shell-<hash>`). O install baixa o shell novo em segundo plano e o worker fica em espera; o app mostra “Nova versão do Cais pronta” e “Recarregar” envia `SKIP_WAITING`, ativa o worker novo, apaga os caches antigos no activate e recarrega. Ao voltar a conexão, o aviso “Servidor fora do ar” some e “Tentar de novo” recarrega a versão atual.
- A página offline de emergência só aparece se o shell ainda não tiver sido guardado.

### Testar service worker e instalação

Service worker e instalação exigem **HTTPS** ou **localhost**. Em `http://127.0.0.1` ou `http://localhost` funciona; em `http://192.168.x.x` o navegador não registra o service worker.

Para testar no celular na rede local:

1. Faça o build e suba o binário: `npm run build && cargo build -p cais-api`, depois rode `cais` com o `cais.toml` apontando para a raiz.
2. Coloque um proxy TLS local na frente (Caddy, nginx ou o proxy da sua rede) e abra `https://cais.exemplo.local` no aparelho. O certificado precisa ser confiável no aparelho; no iOS, instale e confie no certificado antes de abrir o Safari.
3. Android/Chrome: use um proxy TLS ou, só em teste, `chrome://flags/#unsafely-treat-insecure-origin-as-secure` com a origem `http://IP:PORTA`. iOS não tem esse atalho; use HTTPS.
4. No Android, o menu do Chrome oferece “Instalar app”; no iOS, use Safari → Compartilhar → “Adicionar à Tela de Início”. O botão “Como instalar” no app mostra o passo a passo da plataforma.
5. Para conferir o shell offline, abra o app uma vez com o service worker ativo, pare o servidor e recarregue: a página deve abrir com o aviso “Servidor fora do ar”. Suba o servidor e use “Tentar de novo”.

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

## Licença

A licença será definida antes da primeira release pública.
