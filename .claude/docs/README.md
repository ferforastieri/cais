# Documentação normativa

Os documentos desta pasta descrevem como o `cais` é construído. Eles são normativos: uma mudança que contradiz um deles precisa de issue própria e atualização da documentação no mesmo PR.

| Documento | Assunto |
| --- | --- |
| [`workflow.md`](workflow.md) | Issue, branch, revisão, PR, merge e handoff. |
| [`git-conventions.md`](git-conventions.md) | Branches, commits, PRs, merge e tags. |
| [`quality-pipeline.md`](quality-pipeline.md) | `npm run verify`, etapas e CI. |
| [`architecture.md`](architecture.md) | Stack, monorepo, fronteiras e decisões fixas. |
| [`usage.md`](usage.md) | Uso diário: raízes, uploads, busca, lixeira, PWA, chat e MCP. |
| [`security.md`](security.md) | Caminhos, autenticação, lixeira, auditoria e IA. |
| [`frontend-guidelines.md`](frontend-guidelines.md) | Identidade, acessibilidade, estado e performance. |
| [`ai-layer.md`](ai-layer.md) | MCP, chat, tokens e prompt injection. |
| [`deployment.md`](deployment.md) | Binário, systemd, LXC, proxy e atualização. |
| [`release.md`](release.md) | Pipeline de release assinada e publicada automaticamente. |
| [`threat-model.md`](threat-model.md) | Ativos, limites de confiança e riscos residuais. |
| [`update.md`](update.md) | Manifesto assinado, chave, timer e rollback do auto-update. |

## Ordem de leitura para uma tarefa nova

1. `workflow.md` para o processo.
2. `git-conventions.md` para branch e commit.
3. O documento da área tocada: `architecture.md`, `security.md`, `frontend-guidelines.md`, `ai-layer.md` ou `deployment.md`.
4. `quality-pipeline.md` antes de publicar.

## Regra de atualização

- Decisão de arquitetura muda aqui, não só no código.
- Documento que descreve comportamento futuro deve dizer claramente "previsto" ou "fora de escopo".
- Exemplo de configuração deve funcionar como exemplo, não como promessa de recurso já entregue.
