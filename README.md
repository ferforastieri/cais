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
