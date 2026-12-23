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
- token de aparelho do app móvel (hash no SQLite; valor claro no SecureStore) e
  keystore Android no EAS (fora do repositório);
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

- **API HTTP:** sessão em cookie `HttpOnly` + CSRF e login de aparelho por token
  Bearer (mutação com Bearer dispensa CSRF porque não é cookie ambiente), mesma
  origem, CSP restritiva (`script-src 'self'`; estilos inline e mídia `blob:`
  liberados para o React Native Web) e limites de corpo por rota.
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
- **App móvel / Android:** login por `POST /api/auth/device-login` devolve
  token Bearer de aparelho (hash SHA-256 no SQLite, revogável em
  `DELETE /api/devices/me`); mutações com Bearer dispensam CSRF porque o token
  não é cookie ambiente; HTTPS obrigatório (exceto localhost em teste) e o
  cliente nativo não segue redirecionamento. O envio no Android roda em
  `ForegroundService dataSync` via EAS; a keystore fica no EAS. O
  compartilhamento externo é recebido pelo plugin do `expo-sharing`, copiado
  para o cache do app e imediatamente para `Paths.document/share-staging`.
  Transferências no servidor têm acesso só pelo aparelho remetente (upload) ou
  destinatário (download/ack), blobs `0700`/`0600` em `data_dir/share`, nome
  saneado, expiração e remoção após `ack`; o push do Expo leva só metadados,
  nunca o arquivo. Android 10+ salva em `Downloads/Cais` via MediaStore.

## Riscos residuais assumidos

| Risco | Severidade | Situação |
| --- | --- | --- |
| Harness de chat tem ferramentas nativas fora do escopo do Cais | alto | fallback documentado e avisado na UI; escopo real exige configuração do operador |
| Harness recebe o caminho absoluto da pasta | médio | documentado; a API do harness não oferece identificador estável |
| Parar o chat pode deixar a thread de leitura até 300 s se o harness não fechar o SSE | médio | reserva e stream do navegador são liberados; processo do harness é externo |
| Hardlink local pode apontar para fora; MCP recusa `nlink > 1` | médio | TOCTOU local continua; não há ferramenta MCP para criar hardlink |
| `fs_write` do MCP não guarda a versão anterior na lixeira | médio | `if_match` protege concorrência; confirmação humana segue necessária |
| Auditória MCP pode ficar `pendente` se o processo morrer no meio | baixo | a linha pendente fica visível; a ação só começa depois dela |
| Token de aparelho vazado permite agir como aquele aparelho | médio | SecureStore no aparelho, `localStorage` + CSP no web, hash no servidor e revogação por aparelho; single-user |
| Push silencioso do Expo pode atrasar ou não chegar em Doze/forçar parada | baixo | inbox sincroniza ao abrir e por WorkManager de 15 min; arquivo só baixa autenticado |
| Blob de transferência ocupa disco até a expiração | baixo | permissão privada, retenção configurável (72 h) e limpeza agendada |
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
