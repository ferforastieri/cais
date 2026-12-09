# Cais

Navegador de arquivos self-hosted leve para servidores. A ideia é instalar um binário em um servidor ou LXC, apontar raízes do filesystem e usar uma interface de dois painéis no navegador, com a densidade do FileZilla e acabamento moderno.

## Estado atual

**Fundação.** Este repositório tem a base técnica, não o produto:

- workspace Rust com axum, tokio, rusqlite e tracing;
- app React com Vite, TypeScript e Tailwind;
- endpoints de diagnóstico `/api/health` e `/api/version`;
- SQLite com WAL, foreign keys e tabela de controle de schema;
- portão `npm run verify` e CI no GitHub Actions;
- documentação normativa em [`.claude/docs/`](.claude/docs/README.md).

Ainda não há telas de produto, API de arquivos, autenticação, MCP ou app mobile. Cada um entra em issue própria.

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
│       ├── config.rs     # ambiente e diretório de dados
│       ├── db.rs         # SQLite e schema base
│       ├── lib.rs        # roteador e saúde
│       └── main.rs       # binário `cais`
├── web/                  # Vite + React + TypeScript + Tailwind
│   └── src/
├── .claude/docs/         # documentação normativa
├── .github/              # templates e CI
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
npm run dev:api      # API em http://127.0.0.1:8787
npm run dev          # web em http://localhost:5173
```

O front de desenvolvimento roda no Vite; a API sobe separada. Ainda não há proxy automático entre os dois na fundação.

## Verificação

```bash
npm ci
npm run verify
```

O comando roda formatação Rust, Clippy com warnings como erro, testes Rust, checagem de tipos, lint, Vitest e build do Vite. O CI executa o mesmo comando.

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
