# Modelo de ameaças

Este documento resume os ativos, os limites de confiança e os riscos que o
Cais aceita hoje. Ele é normativo para revisão de segurança e deve ser
atualizado quando um limite mudar.

## Ativos

- arquivos e metadados das raízes configuradas;
- senha do administrador, cookies de sessão e tokens CSRF;
- tokens MCP (hash no SQLite, valor em claro só na criação);
- banco SQLite, snapshot de atualização e lixeira;
- chave privada da release (secret do environment `release` e backup fora do repo);
- chave de assinatura do APK (secrets do GitHub e backup fora do repo);
- credencial do harness/modelo, que fica no harness, nunca no Cais.

## Atores e limites

| Ator | Confiança | O que pode fazer |
| --- | --- | --- |
| Operador local | alta | instala, configura raízes, roda `cais update` como root, lê o journal |
| Administrador no navegador | alta, com sessão e CSRF | navega, edita, apaga para a lixeira, cria tokens MCP e configura o chat |
| Cliente MCP | média, por token | só raiz, operação, globs, bytes e taxa do token |
| Harness de chat | baixa | processo externo; ferramentas nativas rodam com o usuário do harness |
| Modelo | não confiável | texto e pedidos de ferramenta; não é autorização |
| Conteúdo de arquivo | não confiável | pode conter prompt injection; nunca vira instrução do Cais |
| Rede/proxy | não confiável | só TLS e `trusted_proxies` explícitos valem |

## Fronteiras

- **API HTTP:** sessão em cookie `HttpOnly`, CSRF em mutação, mesma origem,
  CSP e limites de corpo por rota.
- **MCP:** token de capacidade com raiz, operação, globs, bytes e taxa. O
  caminho é canonicalizado antes do escopo; hardlink com `nlink > 1` é
  recusado; auditoria destrutiva é gravada como `pendente` antes da ação.
- **Chat:** o Cais fala HTTP com um harness externo. A pasta é entregue em
  `location.directory`, mas as ferramentas nativas do harness **não** passam
  pelo serviço de arquivos do Cais. O aviso na interface e em `ai-layer.md` é
  parte do controle; para escopo real, o operador deve configurar o harness
  para usar o MCP do Cais e desligar shell/arquivo nativos, ou restringir o
  harness por container/usuário de SO.
- **Update:** manifesto Ed25519, chave pública embutida, hash antes do rename,
  snapshot do SQLite, rollback e staging root-only fora do `data_dir`.
- **Android:** origem exata e nativa, `ACTION_SEND` só `content://`, cópia em
  background com teto, câmera negada fora da UI local e keystore só no passo de
  assinatura.

## Riscos residuais assumidos

| Risco | Severidade | Situação |
| --- | --- | --- |
| Harness de chat tem ferramentas nativas fora do escopo do Cais | alto | fallback documentado e avisado na UI; escopo real exige configuração do operador |
| Harness recebe o caminho absoluto da pasta | médio | documentado; a API do harness não oferece identificador estável |
| Parar o chat pode deixar a thread de leitura até 300 s se o harness não fechar o SSE | médio | reserva e stream do navegador são liberados; processo do harness é externo |
| Hardlink local pode apontar para fora; MCP recusa `nlink > 1` | médio | TOCTOU local continua; não há ferramenta MCP para criar hardlink |
| `fs_write` do MCP não guarda a versão anterior na lixeira | médio | `if_match` protege concorrência; confirmação humana segue necessária |
| Auditória MCP pode ficar `pendente` se o processo morrer no meio | baixo | a linha pendente fica visível; a ação só começa depois dela |
| `webView.url()` do Android pode nomear navegação pendente | médio | host no diálogo reduz impacto; correção estrutural pendente |
| `/health` público expõe alerta de disco (sem o espaço livre atual) | baixo | detalhes de disco ficaram só em `/api/metrics` |
| Log de acesso `info` pode ser inundado por 401/404 | baixo | sem rate limit geral; journal é local |
| Trace do Playwright poderia levar token de teste | médio | trace desligado; artefato não grava cabeçalhos |
| Migração de banco não é revertida pelo rollback do binário | médio | releases devem usar migração aditiva; backup antes de release |

## O que não é prometido

- isolamento do harness de chat sem configuração externa;
- resistência a root comprometido ou a processo local que já pode ler o
  `data_dir`, o keystore ou a chave privada;
- TLS sem proxy confiável;
- atualização de dependências do sistema ou migração destrutiva automática;
- auditoria imutável no host: o banco local pode ser alterado por root.
