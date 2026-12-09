# Arquitetura

Este documento registra as decisões estruturais do `cais`. As decisões abaixo não devem ser reabertas em issues de funcionalidade; mudanças exigem issue própria e registro aqui.

## Visão geral

```mermaid
flowchart LR
    B[Navegador / PWA] -->|HTTP| A[API axum]
    A --> F[(Filesystem configurado)]
    A --> D[(SQLite: sessão, auditoria, lixeira, config)]
    A --> M[Endpoint MCP]
    M --> H[opencode serve]
    A -. assets embutidos .-> W[web/dist]
```

O produto é um navegador de arquivos self-hosted. O usuário instala um binário em um servidor ou LXC, aponta raízes permitidas e acessa a interface pelo navegador. O servidor é a única parte que toca o filesystem.

## Monorepo

| Caminho | Conteúdo | Regra |
| --- | --- | --- |
| `api/` | Crate Rust do servidor HTTP. | Dono do filesystem, SQLite e MCP. |
| `web/` | Aplicação React, Vite, TypeScript e Tailwind. | Só conversa com a API; nunca acessa arquivos diretamente. |
| `native/` | Futuro app Android com Tauri v2. | Entra em issue própria; não criar antes da hora. |
| `.claude/docs/` | Documentação normativa. | Toda decisão relevante deve estar aqui. |
| `.github/` | Templates e CI. | Mudanças de fluxo passam por PR. |

## Backend

- **Rust stable**, edição 2024.
- **axum** sobre **tokio**, com binário único `cais`.
- **rusqlite** com feature `bundled`: sem dependência de libsqlite do sistema.
- **rust-embed** para servir o build da web dentro do binário.
- **tower-http** para compressão e tracing HTTP.
- **tracing** para logs estruturados.

### Estado atual da fundação

A fundação entrega:

- workspace Cargo com o crate `cais-api`;
- endpoints de diagnóstico `/api/health` e `/api/version`;
- configuração por ambiente (`CAIS_BIND`, `CAIS_DATA_DIR`);
- conexão SQLite com WAL, foreign keys e tabela `schema_migrations`;
- build da web separado.

Ainda não há: catálogo de arquivos, autenticação, upload, lixeira, MCP ou embutimento dos assets. Esses itens entram nas issues de produto. O `rust-embed` só será ligado quando houver um pipeline que gere `web/dist` antes do binário, evitando build circular.

## Fronteiras de código

```text
handler HTTP -> serviço -> repositório / filesystem
```

- `handler` valida entrada, autentica e monta resposta; não contém SQL nem manipulação de caminho.
- `serviço` aplica regra de negócio, autorização e canonicalização.
- `repositório` fala com SQLite.
- `filesystem` fica atrás de um módulo próprio, com uma única porta de entrada para leitura, escrita, lixeira e restauração.

Nenhum handler abre arquivo por conta própria. Nenhum componente React recebe um caminho absoluto do servidor.

## Frontend

- **Vite + React + TypeScript strict**.
- **Tailwind** como sistema de estilo; sem kit de UI pesado.
- Identidade herdada do modelo de dois painéis do FileZilla, com acabamento moderno: densidade, atalhos e leitura rápida.
- Acessibilidade AA, foco visível e suporte a teclado desde a primeira tela.
- PWA primeiro; app Android depois, com Tauri v2.

## Dados

SQLite guarda apenas estado do servidor:

| Uso | Conteúdo |
| --- | --- |
| Sessão | Sessões autenticadas e expiração. |
| Auditoria | Quem fez o quê, quando, em qual raiz e com qual resultado. |
| Lixeira | Itens removidos, metadados e caminho de restauração. |
| Configuração | Raízes, preferências e estado local do servidor. |

Arquivos do usuário ficam no filesystem, fora do banco. O banco não é backup do filesystem.

## IA

A camada de IA tem duas portas separadas:

1. **MCP**: endpoint autenticado por token de escopo, com ferramentas que passam pelas mesmas regras de caminho da API.
2. **Chat**: interface que conversa com um harness externo (`opencode serve`); o app nunca guarda chave de modelo.

Detalhes em [`ai-layer.md`](ai-layer.md).

## Segurança

As invariantes de caminho, lixeira, autenticação e segredos estão em [`security.md`](security.md). Nenhuma issue de produto pode enfraquecê-las sem decisão explícita registrada.

## Operação

Instalação por binário e systemd em LXC, sem Docker obrigatório. Layout, unit e atualização estão em [`deployment.md`](deployment.md).

## Decisões que exigem issue própria

- Trocar axum, tokio, rusqlite ou rust-embed.
- Adicionar Docker como requisito.
- Mover o front para outro framework ou kit de UI pesado.
- Guardar chave de modelo no app.
- Alterar a política de delete para lixeira.
- Criar banco externo ou serviço de fila.
