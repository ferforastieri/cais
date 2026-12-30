# Modelo de ameaças

Este documento resume os ativos, os limites de confiança e os riscos que o
Cais aceita hoje. Ele é normativo para revisão de segurança e deve ser
atualizado quando um limite mudar.

## Ativos

- arquivos e metadados das raízes configuradas;
- senha do administrador e das contas comuns, cookies de sessão e tokens CSRF;
- banco SQLite, snapshot de atualização e lixeira;
- chave privada da release (secret do environment `release` e backup fora do repo);
- token de aparelho do app móvel (hash no SQLite; valor claro no SecureStore) e
  chave de assinatura Android do APK sideload (keystore de debug padrão do
  template Expo, reproduzida pelo prebuild e fora do repositório).

## Atores e limites

| Ator | Confiança | O que pode fazer |
| --- | --- | --- |
| Operador local | alta | instala, configura raízes, roda `cais update` como root, lê o journal |
| Administrador no navegador | alta, com sessão e CSRF | navega, edita, apaga para a lixeira, configura pastas e gerencia usuários |
| Conta comum no navegador | média, com sessão e CSRF | navega, edita e apaga para a lixeira; envia para outros usuários; não administra pastas/usuários |
| Conteúdo de arquivo | não confiável | exibido como dado, nunca como HTML executável nem instrução |
| Rede/proxy | não confiável | só TLS e `trusted_proxies` explícitos valem |

## Fronteiras

- **API HTTP:** sessão em cookie `HttpOnly` + CSRF e login de aparelho por token
  Bearer (mutação com Bearer dispensa CSRF porque não é cookie ambiente), mesma
  origem, CSP restritiva (`script-src 'self'`; estilos inline e mídia `blob:`
  liberados para o React Native Web) e limites de corpo por rota.
- **Update:** manifesto Ed25519, chave pública embutida, hash antes do rename,
  snapshot do SQLite, rollback e staging root-only fora do `data_dir`.
- **App móvel / Android:** login por `POST /api/auth/device-login` devolve
  token Bearer de aparelho (hash SHA-256 no SQLite, revogável em
  `DELETE /api/devices/me`); mutações com Bearer dispensam CSRF porque o token
  não é cookie ambiente; HTTPS obrigatório (exceto localhost em teste) e o
  cliente nativo não segue redirecionamento. O envio no Android roda em
  `ForegroundService dataSync` pelo módulo local Kotlin; o APK da pipeline é
  assinado com a keystore de debug padrão do template Expo. O app Android
  baixa o APK mais novo de uma release do próprio repositório GitHub por HTTPS,
  confere o asset `cais-android.apk`, pede a permissão de instalar apps
  desconhecidos (`REQUEST_INSTALL_PACKAGES`) e abre o instalador do sistema.
  O compartilhamento externo é recebido pelo plugin do `expo-sharing`, copiado
  para o cache do app e imediatamente para `Paths.document/share-staging`.
  Transferências novas no servidor são vinculadas às contas remetente e
  destinatária e autorizadas por `user_id` em qualquer aparelho/sessão válida
  da conta (o terceiro recebe 404 mesmo com o ID); linhas legadas sem vínculo
  de conta continuam restritas ao aparelho original, sem ampliar acesso. O
  envio só é permitido ao remetente, cada aparelho/cliente destinatário tem
  seu próprio recibo e o blob só sai em cancelamento ou expiração. Blobs
  `0700`/`0600` em `data_dir/share`, nome saneado, retenção de 72 h por padrão
  e o push do Expo leva só metadados, nunca o arquivo. Android 10+ salva em
  `Downloads/Cais` via MediaStore.

## Riscos residuais assumidos

| Risco | Severidade | Situação |
| --- | --- | --- |
| Token de aparelho vazado permite agir como aquele usuário | médio | SecureStore no aparelho, `localStorage` + CSP no web, hash no servidor, revogação individual e queda de todos os aparelhos ao trocar a senha |
| Push silencioso do Expo pode atrasar ou não chegar em Doze/forçar parada | baixo | inbox sincroniza ao abrir e por WorkManager de 15 min; arquivo só baixa autenticado |
| Blob de transferência ocupa disco até a expiração | baixo | permissão privada, retenção configurável (72 h) e limpeza agendada |
| `/health` público expõe alerta de disco (sem o espaço livre atual) | baixo | detalhes de disco ficaram só em `/api/metrics` |
| Log de acesso `info` pode ser inundado por 401/404 | baixo | sem rate limit geral; journal é local |
| Trace do Playwright poderia levar token de teste | médio | trace desligado; artefato não grava cabeçalhos |
| Migração de banco não é revertida pelo rollback do binário | médio | releases devem usar migração aditiva; backup antes de release |
| APK Android sideload é assinado com keystore de debug pública | médio | instalador do Android exige confirmação do usuário; chave própria de release fica para distribuição oficial |

## O que não é prometido

- resistência a root comprometido ou a processo local que já pode ler o
  `data_dir`, o keystore ou a chave privada;
- TLS sem proxy confiável;
- atualização de dependências do sistema ou migração destrutiva automática;
- auditoria imutável no host: o banco local pode ser alterado por root.
