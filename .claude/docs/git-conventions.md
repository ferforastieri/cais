# Convenções de Git

Este documento é normativo para branches, commits, PRs e merges do `cais`.

## Branches

- A `main` é protegida. Nunca faça commit, push ou force push nela.
- Crie uma branch por issue a partir da `main` atualizada.
- Formato padrão: `<tipo>/<numero-da-issue>-<slug-em-kebab-case>`.
- Quando a tarefa não tiver issue, use `<tipo>/<slug>`, mas registre o motivo no PR.
- Exemplos: `feat/12-file-list`, `fix/18-path-traversal`, `docs/21-deploy-guide`.
- A branch pode ser rebaseada na `main` antes da revisão. Depois que a revisão começou, não reescreva commits já vistos; adicione commits de correção.
- Force push é aceitável apenas na própria branch de trabalho e apenas antes da revisão.

## Commits

- Mensagens em inglês, no formato Conventional Commits.
- Resumo no imperativo, minúsculo, sem ponto final, com no máximo 72 caracteres.
- Tipos permitidos: `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert`.
- Use escopo curto quando ajudar: `api`, `web`, `db`, `docs`, `ci`, `deps`.
- Corpo em inglês, com linhas de até 72 caracteres, explicando o porquê quando não for óbvio.
- Mudança incompatível leva `!` no cabeçalho e um rodapé `BREAKING CHANGE:`.
- Um commit deve ter uma intenção. Não junte refatoração ampla, correção e formatação no mesmo commit.

Exemplos:

```text
feat(api): add health endpoint
fix(web): keep focus inside the mobile drawer
docs(security): document canonical path checks
```

## Pull requests

- Todo PR aponta para a `main` e referencia a issue com `Closes #<numero>` ou `Refs #<numero>`.
- O título segue a mesma regra do commit, porque o merge pode virar um commit squash.
- A descrição responde: o que mudou, por que, como validar, riscos e próximos passos.
- O PR não mistura tarefas. Se aparecer outro assunto, abra outra branch.
- PR verde não é autorização para merge. A decisão é de quem mergeia.
- A implementação não abre PR nem faz merge por conta própria.

## Merge

- Estratégia padrão: squash merge, com o título do PR como mensagem final.
- Use merge commit apenas quando a história de vários commits precisar ser preservada e isso estiver combinado.
- Rebase da branch resolve conflito com a `main`; merge da `main` na branch é aceitável quando o time preferir preservar o histórico da revisão.
- Delete a branch remota depois do merge.

## Releases e tags

- Tags seguem SemVer com prefixo `v`, por exemplo `v0.1.0`.
- Uma release só é criada a partir de commit na `main` que passou pelo portão de qualidade.
- Artefatos assinados só são publicados pelo fluxo de release documentado em [`deployment.md`](deployment.md).

## Arquivos

- Não versione `target/`, `node_modules/`, `web/dist/`, `storage/`, bancos SQLite, `.env` ou logs.
- Arquivos gerados que precisam existir no repositório devem ter uma justificativa no PR.
- Segredos nunca entram no Git, nem em histórico antigo. Se um segredo vazar, rotacione-o antes de qualquer limpeza de histórico.
