# Portão de qualidade

Este documento é normativo. O comando `npm run verify` é a única definição de "verde" para código local e para o CI.

## Comando único

Na raiz do repositório:

```bash
npm ci
npm run verify
```

O comando encadeia web e Rust, nessa ordem. Se qualquer etapa falhar, o portão falha.

## Etapas

| # | Comando | O que cobre | Falha quando |
| --- | --- | --- | --- |
| 1 | `npm run types:check` | TypeScript em modo projeto, sem emitir. | Erro de tipo. |
| 2 | `npm run lint` | Oxlint sobre o código da web, com warnings como erro. | Erro ou warning de lint. |
| 3 | `npm run test` | Checagem de versão e typecheck do app Expo. | Erro de tipo/versão. |
| 4 | `npm run build` | Export web do Expo + manifest/PWA + service worker em `app/dist`. | Build quebra ou bundle inválido. |
| 5 | `cargo fmt --all --check` | Formatação Rust. | Qualquer arquivo fora do `rustfmt`. |
| 6 | `cargo clippy --workspace --all-targets -- -D warnings` | Lint e análise estática Rust, incluindo testes. | Qualquer warning vira erro. |
| 7 | `cargo test --workspace` | Testes unitários e de integração Rust. | Teste falha ou não compila. |

O build web vem antes do Rust porque `rust-embed` embute `app/dist` no binário. Em debug, o `build.rs` cria um `index.html` de placeholder para permitir compilar em clone limpo, mas o teste de assets recusa esse placeholder. Em release, o build falha se `app/dist` estiver ausente ou for placeholder.

O CI roda exatamente o mesmo comando. Não existe "passa local mas falha no CI" por diferença de etapa.

## Requisitos locais

- Rust stable, conforme `rust-toolchain.toml`, com `rustfmt` e `clippy`.
- Node.js 24 ou superior.
- npm 11 ou superior.
- Nenhum banco ou serviço externo é necessário para o portão atual.

`npm ci` usa o `package-lock.json` da raiz. Não use `npm install` para validar um PR; ele pode atualizar o lock sem intenção.

## Política de testes

- Correção de bug deve ter teste que falha antes e passa depois.
- Nova função deve cobrir o caminho feliz e pelo menos um caminho de erro relevante.
- Melhoria de interface deve ter teste de componente quando o comportamento for observável; layout puramente visual pode ser validado por checklist e captura.
- Teste não pode depender de rede, relógio real, ordem de execução ou estado global compartilhado.
- Teste ignorado precisa de issue e justificativa no código.
- Não use snapshot amplo como substituto de asserção de comportamento.

## O que não entra no diff

- `target/`, `node_modules/`, `app/dist/`, `storage/`.
- Bancos SQLite locais, logs e arquivos `.env`.
- Capturas de tela, salvo quando a issue pedir explicitamente e o time decidir versionar.
- Credenciais, tokens, chaves e dados de produção.

## CI

O workflow `.github/workflows/ci.yml` roda em todo pull request e em push na `main` e na `develop`. Ele instala Rust e Node, usa cache e executa `npm ci` mais `npm run verify`. Um job separado compila o binário, instala o Chromium do Playwright e roda `npm run test:e2e`; o teste de carga de 100 mil arquivos e 2 GiB é manual, por `workflow_dispatch`.

Regras:

- Os checks `verify` e `e2e` são obrigatórios para merge.
- Não desabilite etapa, `cfg(test)` ou teste para fazer o CI passar.
- Falha intermitente deve ser investigada; não basta repetir até passar.
- Mudança no pipeline entra em PR próprio ou no PR que precisa dela, com justificativa.

## Tempo e feedback

O alvo é um portão completo em até cinco minutos em runner padrão. Se uma etapa passar disso, primeiro investigue cache e dependências; não remova verificação para ganhar tempo.

## Solução de problemas

- **`npm ci` falha:** confira Node e o lock; não apague o lock para contornar.
- **Clippy falha em dependência:** atualize a dependência ou isole a exceção com justificativa; não use `allow` global.
- **Testes do app:** use `npm --prefix app run typecheck` e o smoke `npm run test:e2e`.
- **Build web do Expo falha:** rode `npm --prefix app run build:web` isolado para ver o erro real.
- **Cargo usa toolchain errada:** rode `rustup show` e confirme o `rust-toolchain.toml`.
