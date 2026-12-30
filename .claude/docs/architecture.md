# Arquitetura

Este documento registra as decisões estruturais do `cais`. As decisões abaixo não devem ser reabertas em issues de funcionalidade; mudanças exigem issue própria e registro aqui.

## Visão geral

```mermaid
flowchart LR
    B[Navegador / PWA (Expo Web)] -->|Bearer| A[API axum]
    M[App Expo Android/iOS] -->|Bearer / transferências| A
    A --> F[(Filesystem configurado)]
    A --> D[(SQLite: sessão, aparelhos, transferências, auditoria, lixeira, config)]
    A -. assets embutidos .-> W[app/dist]
```

O produto é um navegador de arquivos self-hosted. O usuário instala um binário em um servidor ou LXC, aponta raízes permitidas e acessa a interface pelo navegador. O servidor é a única parte que toca o filesystem.

## Monorepo

| Caminho | Conteúdo | Regra |
| --- | --- | --- |
| `api/` | Crate Rust do servidor HTTP. | Dono do filesystem e SQLite. |
| `app/` | App universal Expo SDK 58 + Expo Router + React Native Web (web/PWA, Android, iOS) e módulo nativo Android. | Único front; consome a API com token de aparelho e não duplica regra de arquivos. |
| `scripts/` | Build web/PWA, versão, release, e2e e utilitários. | Scripts Node auditáveis. |
| `.claude/docs/` | Documentação normativa. | Toda decisão relevante deve estar aqui. |
| `.github/` | Templates e CI. | Mudanças de fluxo passam por PR. |

## Backend

- **Rust stable**, edição 2024.
- **axum** sobre **tokio**, com binário único `cais`.
- **rusqlite** com feature `bundled`: sem dependência de libsqlite do sistema.
- **rust-embed** para servir o build da web dentro do binário.
- **tower-http** para compressão, tracing HTTP e cabeçalhos de segurança.
- **tracing** para logs estruturados.
- **argon2** para senhas do administrador e das contas comuns.

### Servidor base (issue #2)

O servidor base já entrega:

- configuração TOML em `/etc/cais/config.toml`, `./cais.toml` ou no caminho de `CAIS_CONFIG`, com precedência ambiente > arquivo > padrão;
- bind, porta, diretório de dados, usuário de serviço e raízes canonicalizadas na inicialização;
- primeiro acesso explícito: `GET /api/setup/status` informa se falta administrador e `POST /api/setup` cria o único administrador enquanto a tabela `users` está vazia; não existe usuário nem senha padrão;
- Argon2id com `m=19456 KiB` (19 MiB), `t=2`, `p=1`, versão `0x13`, sal de 16 bytes e saída de 32 bytes;
- sessões no SQLite com hash SHA-256 do token; o valor em claro existe apenas no cookie `cais_session`, `HttpOnly`, `SameSite=Lax`, `Path=/`, `Secure` configurável e prazo padrão de 24 horas;
- CSRF em toda mutação sob `/api`: cookie e cabeçalho antes do login, token ligado ao hash da sessão depois;
- limite de login em memória: 5 falhas por par IP+conta e 20 por IP em 60 segundos, sem bloqueio global;
- logs estruturados com nível por `RUST_LOG` ou `log_level`, em texto ou JSON, sem senha, token, cookie ou caminho absoluto;
- `GET /health` e `GET /api/health` com `status`, `version`, `commit`, `uptime_seconds` e `alerts` de disco, sem o espaço livre atual nem caminhos;
- front embutido com `rust-embed` e fallback de SPA para qualquer rota que não seja `/api` nem `/health`.

O build web (`app/dist`) precisa existir antes da compilação Rust para que os assets reais sejam embutidos. Por isso o `npm run verify` roda `verify:web` antes de `verify:rust`. Em debug, o `build.rs` cria um placeholder para permitir compilar em clone limpo, mas o teste de assets recusa esse placeholder. Em release, o build falha se `app/dist/index.html` estiver ausente ou for placeholder.

Depois da fundação entraram: leitura e edição (#4), operações e lixeira (#5), busca (#6), update assinado (#10), observabilidade/e2e (#15), endurecimento (#14), release (#16), o app Android (#9) e o app Expo com transferência entre aparelhos (migração de schema 10). A remoção de IA/MCP/chat e da paleta Comandos entrou na issue #37 (schema 12). A issue #40 trouxe contas comuns, gestão de usuários no perfil, vários aparelhos ativos por usuário, biblioteca única de componentes e barra de arquivos no Transferir (schema 13). A issue #60 adicionou `cross_mounts` por raiz (schema 15), a issue #62 trouxe a lixeira na mesma montagem com `trash_dir` por item (schema 16) e a transferência por conta ganhou vínculo de usuários e recibos por aparelho/cliente (schema 17).

### Raízes e navegação (issue #3)

- O cliente escolhe uma raiz pelo **nome configurado** e envia somente um caminho relativo; nome de raiz não vira caminho livre.
- `GET /api/roots` devolve o nome (e `read_only` sempre `false` por
  compatibilidade), nunca o caminho absoluto. A lista ativa vem das raízes
  persistidas no SQLite, semeadas pelo TOML na primeira subida e editáveis em
  **Perfil → Pastas permitidas** pelo administrador:
  `GET/POST /api/settings/roots` e `PUT/DELETE /api/settings/roots/{name}`
  exigem sessão de administrador (e CSRF nas mutações), devolvem 403 para
  contas comuns, mostram o caminho absoluto só ao administrador, aceitam
  qualquer pasta existente, inclusive `/`, e toda pasta permitida tem
  permissão máxima (editar, enviar, criar, mover, copiar e apagar); campos
  legados `read_only` são ignorados e o banco é migrado para permissão máxima.
  Cada raiz tem ainda `cross_mounts` (padrão `false`, adicionado pela migração
  15): quando `true`, operações e busca podem atravessar mounts aninhados
  dentro dessa raiz, mas o próprio ponto de montagem e árvores que contêm outro
  mount abaixo do alvo continuam recusados com 409 `ponto_de_montagem`.
  A inclusão de `/` ou de uma raiz com `cross_mounts` gera aviso no log; os
  arquivos removidos continuam indo para a lixeira.
- `GET /api/roots/{root}/entries` lista diretórios com `path`, `limit` (1 a 500, padrão 100), `cursor`, `sort` (`name`, `size`, `modified`), `order` (`asc`, `desc`) e `ext`.
- A listagem devolve `name`, `kind` (`file`, `directory`, `symlink`, `other`), `size`, `modified_ms` e `hidden`. Diretórios aparecem mesmo com filtro de extensão; o filtro vale para arquivos e symlinks.
- O cursor é keyset (última chave ordenada + nome), não offset. Ele continua utilizável quando a pasta muda; itens removidos antes do cursor não quebram a próxima página. O nome vai no cursor em bytes (hex), então arquivos com nome fora de UTF-8 aparecem com replacement na resposta mas não são pulados nem repetidos na paginação.
- Cada varredura para em 100.000 entradas ou 5 segundos, com erro claro (`limite_de_entradas` ou `limite_de_tempo`), para não carregar uma pasta inteira em memória. O filtro `ext` roda antes do teto: só entram na contagem as entradas que casariam com o filtro. A interface virtualiza a lista e pede páginas de 500 entradas por cursor; abrir uma pasta de 100 mil nomes monta apenas a janela visível.
- A paginação guarda por 15 s uma cópia ordenada e compacta do diretório, invalidada por mudança de `mtime`/`ctime` ou troca de inode. As páginas seguintes fazem busca binária no cursor e não relêem os 100 mil nomes; o custo cai de centenas de milissegundos para poucos milissegundos por página. O cache tem teto de 4 diretórios e 200 mil entradas somadas. Listagens simultâneas têm teto configurável no processo e por sessão (`list_max_concurrent`, padrão 4; `list_max_concurrent_per_session`, padrão 2); acima disso a resposta é 429 `listagem_ocupada`, e o cliente que cai cancela a varredura e libera a vaga.
- `GET /api/roots/{root}/events` abre SSE não recursivo para o diretório. Cada sessão tem no máximo 4 conexões e o processo tem um teto global configurável (`sse_max_connections`, padrão 64); acima disso a resposta é 429. O stream é amarrado à sessão: antes de cada evento o servidor confere no SQLite que ela ainda existe e não expirou, e o logout derruba os streams daquela sessão na hora com `event: session_ended`. Também fecha quando o cliente cai, quando o watcher falha ou quando a raiz é removida (`event: root_removed`).
- Todo caminho relativo é canonicalizado e comparado com a raiz canônica antes de qualquer abertura. Symlink interno é permitido; symlink para fora, caminho inexistente e alvo removido devolvem o mesmo 404.
- Pela configuração TOML, a raiz `/` e raízes que contenham ou estejam contidas no `data_dir` são recusadas na subida; `allow_dangerous_roots = true` é a exceção explícita de desenvolvimento. Pela tela de ajustes autenticada, o administrador pode cadastrar qualquer pasta existente, inclusive `/`, com aviso no log e permissão de escrita/exclusão por padrão.
- No Linux, a abertura confirma pelo descritor (`/proc/self/fd/N`) que o alvo real continua dentro da raiz, cobrindo a troca de symlink entre a canonicalização e a abertura. Sem `/proc` montado, o processo não sobe e explica a limitação; outras plataformas ainda não são suportadas.

### Usuários, aparelhos e transferências

- O primeiro acesso cria o administrador único (`POST /api/setup`). O
  administrador gerencia contas comuns em **Perfil → Usuários**:
  `GET/POST /api/users`, `PUT /api/users/{id}/password` e
  `DELETE /api/users/{id}` (só administrador; 403 para contas comuns). Contas
  novas nascem com papel `user`, senha Argon2id e não administram pastas nem
  usuários. O administrador não pode excluir a si mesmo; excluir um usuário
  apaga sessões e aparelhos em cascata e o desconecta. Alterar a senha de outro
  usuário revoga todas as sessões e aparelhos dele; alterar a própria preserva
  a sessão/aparelho atual.
- `POST /api/auth/device-login` autentica usuário/senha com o mesmo throttle do
  login web e registra ou atualiza o aparelho, devolvendo um token `cais_dt_…`
  cujo SHA-256 fica em `devices.token_hash`. O token não é cookie; por isso
  `AuthSession` aceita `Authorization: Bearer` e o guard CSRF dispensa CSRF
  quando o Bearer é válido (e isenta o próprio login de aparelho). Um mesmo
  usuário pode ficar ativo em vários aparelhos ao mesmo tempo; cada login só
  rotaciona o aparelho informado e, se o `device_id` do navegador pertencer a
  outra conta, o novo aparelho recebe outro id.
- `GET /api/devices` lista os aparelhos ativos de todos os usuários (com
  `username`), marcando o atual; `GET/PATCH/DELETE /api/devices/me` lê/edita
  nome e push token e revoga o aparelho atual. `platform` é `android`, `ios`
  ou `web`; nomes e tokens são validados e nunca expõem hash.
- `GET /api/share/targets` devolve a lista mínima de contas (`id`, `username`,
  `current`) ordenada por nome para escolher o destino (inclui a própria
  conta), sem exigir administrador nem expor papel, datas ou aparelhos.
- `POST /api/share/transfers` cria a transferência vinculada às contas
  remetente e destinatária (`target_user_id`; `target_device_id` legado ainda
  é aceito para derivar a conta), inclusive para a própria conta e mesmo sem
  aparelho ativo, com tamanho até `max_upload_bytes`, nome saneado e MIME
  conservador. Linhas novas guardam `sender_user_id`/`target_user_id`; linhas
  legadas anteriores à migração 17 têm os dois nulos e continuam restritas aos
  aparelhos originais. O blob fica em `data_dir/share/<uuid>.bin` com diretório
  `0700` e arquivo `0600`; o SQLite guarda offset, status (`uploading`, `ready`,
  `received`, `canceled`, `expired`) e expiração (`transfer_retention_hours`,
  72 h por padrão).
- `PUT /api/share/transfers/{id}` recebe blocos com `Upload-Offset` (até 4 MiB
  por corpo, com lease em memória por id), reconcilia o tamanho real do blob e
  devolve 409 com o offset atual quando o cliente ficou para trás;
  `POST .../complete` confere o tamanho, marca `ready`, tira snapshot do nome
  do destinatário e dispara o push de chegada quando `push_enabled = true` para
  todos os aparelhos ativos e não revogados da conta destinatária (ou o
  aparelho legado), com tokens deduplicados.
- `GET /api/share/transfers?limit=&cursor=` lista envios e recebidos da conta
  (ou aparelho legado) em páginas com `next_cursor` opaco; a inbox
  (`GET /api/share/transfers/inbox`) usa recibos por aparelho/cliente
  (`share_transfer_receipts`), então o primeiro `ack` de um aparelho não esconde
  o arquivo dos demais. `GET .../download` autoriza qualquer sessão válida da
  conta destinatária (ou o aparelho legado; terceiros recebem 404) em `ready`
  ou `received` e faz streaming com `Content-Length`, `Content-Type` e
  `Content-Disposition` attachment. `POST .../ack` marca `received` para aquele
  aparelho/cliente e mantém o blob; `DELETE ...` cancela/descarta e remove o
  blob somente antes de recebido. A limpeza agendada (`cleanup_expired`) apaga
  linhas vencidas, recibos e blobs.
- O push do Expo envia apenas dados (id, nome, remetente, tamanho e expiração),
  nunca o conteúdo. Se o token push do destinatário não existe ou o Expo falha,
  a transferência continua disponível no Histórico/inbox, sincronizada ao
  entrar na tela, ao voltar para o app, ao reconectar ou pela tarefa periódica
  de 15 min.

### Leitura e edição (issue #4)

- `GET /api/roots/{root}/file` lê texto por faixa: `path`, `start_line`, `max_lines` (até 200.000) e `max_bytes` (até 4 MiB); `full=1` carrega o arquivo inteiro até o limite configurado para o editor.
- A resposta traz `hash` SHA-256 do arquivo inteiro (`sha256:...`), `encoding`, `binary`, `editable`, `read_only`, `mime`, `content`, `start_line`, `end_line`, `total_lines`, `truncated` e `warnings`. O `hash` só sai em leitura completa e sem truncamento: uma faixa parcial é somente leitura e nunca permite montar um PUT incompleto. Faixa pedida depois do fim devolve `content` vazio, `start_line = total_lines + 1` e `end_line = total_lines`.
- O front usa a leitura paginada em vez de `full=1` quando o arquivo passa de 2.000 linhas ou 256 KiB: o leitor busca janelas de 200 linhas e renderiza só as visíveis. Acima desse limite o arquivo abre em leitura simples, com aviso, para não montar um textarea gigante.
- A leitura completa reaproveita o hash em cache por (dispositivo, inode, tamanho e mtime); a leitura paginada não calcula hash. Arquivos acima de `max_text_file_bytes` (5 MiB por padrão) recebem 413 com a mensagem do limite; acima de 200.000 linhas a edição completa é recusada como truncada.
- Binário é detectado por amostra de até 8 KiB (byte nulo e proporção de controles), sem ler o arquivo gigante inteiro. UTF-8 e UTF-16 com BOM são reconhecidos; codificação desconhecida é decodificada com replacement e aviso, nunca silêncio.
- `GET /api/roots/{root}/raw` serve imagem, áudio, vídeo e binários. PDF, HTML, SVG e outros tipos ativos saem com `Content-Disposition: attachment`, nunca inline na origem do app. Suporta single range (`bytes=start-end`, `bytes=start-`, `bytes=-suffix`), devolve 206 com `Content-Range`, 416 fora do tamanho e 200 inteiro só sem `Range`. ETag forte por tamanho/mtime, `Last-Modified`, `If-None-Match`/`If-Modified-Since` produzem 304 e `If-Range` só libera 206 quando o validador é o da versão atual; caso contrário serve 200 inteiro.
- `PUT /api/roots/{root}/file` recebe o texto inteiro em `text/plain` e exige `If-Match` com o hash atual. Hash diferente devolve 409 `conflito_de_conteudo` com `current_hash` e `current_size`. Arquivo binário, UTF-16 ou sem UTF-8 válido devolve 415 `arquivo_nao_editavel`, salvo `encoding=utf-8` explícito para conversão.
- Um corpo que é exatamente um intervalo de linhas do arquivo atual é recusado com 409 `conteudo_parcial` para impedir que uma faixa lida por engano apague o restante. A remoção intencional de um bloco inteiro é confirmada com `allow_partial=1`. A resposta de gravação devolve `path`, `size`, `hash`, `total_lines` e `modified_ms`, para o cabeçalho e a lista lateral atualizarem sem recarregar.
- A gravação usa arquivo temporário 0600 no mesmo diretório e rename, preservando o original se a escrita falhar. Dono, modo, ACL e xattrs são copiados do original para o temporário; quando o sistema recusa um atributo, o log avisa e a gravação continua. O log registra usuário, raiz, caminho relativo, hash antes, hash depois e tamanho, nunca o conteúdo, com campos escapados contra quebra de linha.

### Operações, lixeira e uploads (issue #5)

- `POST /api/roots/{root}/directories`, `/rename`, `/copy` e `/move` exigem `on_conflict` explícito (`refuse`, `rename` ou `overwrite`). Não existe default perigoso; `overwrite` manda o destino anterior para a lixeira antes de gravar e `mkdir` não aceita `overwrite`.
- `DELETE /api/roots/{root}/delete` move a entrada para a lixeira e registra no SQLite raiz, caminho original, tipo, tamanho, modo, autor, data, expiração e o diretório físico alternativo (`trash_dir`, NULL para a lixeira central). Quando a origem está no mesmo mount do `data_dir`, usa `data_dir/trash/<id>`; quando está em outra raiz ou mount, usa `.cais-trash/<id>` no topo da raiz ou do mount (escolhido pelo `mnt_id`/`st_dev` do descritor), com `rename` instantâneo sem cópia e sem espaço extra. `.cais-trash` é reservado, criado em `0700` com marcador, fica escondido e recusado em listagem, busca, eventos, upload, extração ZIP e operações da API; symlink ou diretório comum sem marcador nunca é seguido nem reaproveitado e cai no fallback de cópia conferida para `data_dir/trash`. Delete, move e restore usam `renameat`/`unlinkat` relativos ao descritor do pai, abrem o pai sem seguir symlink e conferem dev+ino, tipo e tamanho do alvo antes e depois; troca no meio da operação é recusada e o alvo é devolvido. A remoção recursiva mantém o descritor de cada diretório aberto, percorre por `unlinkat`/`rmdir` relativos e confere dev+ino antes de cada remoção; se a árvore sair da raiz ou mudar de identidade, aborta com 409 `remocao_abortada` e preserva o que restou.
- `GET /api/trash` lista os itens com cursor `(deleted_at_ms, id)` e `next_cursor`, como a listagem de arquivos; `POST /api/trash/{id}/restore` exige política de conflito; `DELETE /api/trash` esvazia de verdade. Restaurar, esvaziar, expirar, reconciliar reservas pendentes e limpar órfãos localizam cada objeto pelo `trash_dir` gravado, validando o marcador e o caminho canônico da lixeira escondida. A limpeza horária remove itens vencidos e temporários de upload órfãos, logando sucesso e falha por item. Objetos físicos sem linha no banco, manifestos sem objeto e temporários `.cais-upload-*` sem metadado também são varridos em todas as lixeiras conhecidas (central, raízes, mounts aninhados e diretórios registrados), com limite de tempo/entradas e log por remoção.
- Cópia entre raízes é cópia real, com validação de caminho no destino; movimento entre raízes copia e depois manda a origem para a lixeira. Cópia preserva modo, mtime, dono quando permitido, ACL e xattrs comuns, nunca copia `security.*`/capabilities, nunca eleva privilégio e nunca aplica setuid, setgid ou sticky. A recursão mantém o descritor do diretório aberto e navega por `/proc/self/fd`, sem reconstruir caminho depois de fechar o fd.
- Fronteiras de mount são verificadas antes e durante a operação. Por padrão, alvo que é ponto de montagem, filho com `st_dev` diferente da raiz da operação ou caminho listado no `/proc/self/mountinfo` devolve 409 `ponto_de_montagem` sem alterar nada; o mesmo vale para destino de cópia, upload e restauração dentro de mount aninhado. Com `cross_mounts = true` na raiz, caminhos internos a mounts aninhados são aceitos para listar, buscar, copiar, mover, renomear, criar pasta, extrair ZIP, enviar, apagar para a lixeira, restaurar e esvaziar ou limpar a lixeira; o próprio ponto de montagem e árvores com outro mount abaixo do alvo continuam recusados, e a árvore física de cada objeto na lixeira mantém a checagem estrita (a lixeira escondida fica no topo do mount, fora do objeto, e é validada por marcador e caminho canônico). Delete, cópia e movimento fazem a varredura antes de qualquer efeito; a remoção relativa a descritor repete a checagem de `mnt_id` a cada diretório. A lixeira não esvazia item cuja árvore física toque um mount e, em raiz sem `cross_mounts`, também preserva item cujo caminho original aponte para um mount; a cópia órfã de um fallback abortado é removida com a mesma checagem.
- Lixeira e restauração aceitam raiz em outro mount que o `data_dir`: o caminho normal é `rename` para `.cais-trash` na mesma montagem (mesmo `mnt_id` conferido por descritor), sem copiar; a restauração também usa `rename` quando o destino está na mesma montagem. Se a lixeira da mesma montagem não puder ser criada ou validada, ou se o `rename` devolver `EXDEV`, a entrada é copiada para `data_dir/trash`, conferida por nome, tipo, modo, mtime e hash SHA-256, e só então removida da origem. A remoção da origem é por descritor e aborta se a árvore mudar de lugar, de identidade ou tocar um mount, preservando o que restou. Se a remoção abortar, a cópia já colocada na lixeira é retirada com a mesma checagem; se a limpeza falhar, a varredura de órfãos a remove depois e o log registra o EXDEV.
- Upload é streaming em chunks de até 4 MiB para um temporário 0600 no diretório de destino. `POST /api/roots/{root}/uploads` cria a sessão persistida, `PATCH /api/uploads/{id}` com `Upload-Offset` retoma do deslocamento atual, `POST /api/uploads/{id}/complete` finaliza e `DELETE /api/uploads/{id}` aborta. O offset real do arquivo é reconciliado a cada etapa, então uma queda de conexão não perde o que já chegou. Cada gravação e a conclusão seguram um lease curto no SQLite (120 s) e um `flock` no temporário: um segundo PATCH concorrente recebe 409 `upload_em_andamento` ou `offset_incorreto` em vez de entrelaçar bytes, e um lease abandonado expira sozinho.
- O upload confere `max_upload_bytes` e o espaço livre em todas as rotas de escrita. O temporário fica 0600 até o rename; o modo final de um destino novo respeita o umask e remove bits especiais, e a sobrescrita preserva modo, dono, ACL e xattrs comuns do arquivo substituído, capturados antes da lixeira. Se a preservação falhar, o overwrite é recusado com 409 e o original fica intacto. O modo e o mtime entram por `fchmod`/`futimens` no descritor e o rename é relativo ao pai; symlink no lugar do temporário devolve `upload_alterado`. Mtime do cliente tem prioridade sobre o do alvo. `upload_temp_ttl_hours` limpa temporários abandonados.
- Nomes passam por NFC e recusam controle, `/`, `\`, `:`, nomes reservados do Windows, prefixo `.cais-upload-`, ponto/espaço no fim, componente acima de 255 bytes e caminho acima de 4096 bytes. A API devolve `display_name` com controles e bidi escapados e `unsafe_name` para bytes inválidos; a interface marca esses nomes. Conflito de destino devolve 409 `conflito_destino`; falta de espaço devolve 507 `espaco_insuficiente`.

### Busca (issue #6)

- `GET /api/roots/{root}/search` recebe `q`, `mode` (`name` ou `content`), `path` opcional, `limit` (1 a 200, padrão 50), `cursor`, `search_id` e `generation`. A resposta agrupa resultados por arquivo, com `path`, `display_name`, `kind`, tamanho, data e, no modo conteúdo, `matches` com `line` e `text`.
- A travessia é streaming e ordenada por componente de caminho, sem carregar a árvore inteira. O cursor é a última posição varrida, comparável em bytes mesmo para nomes fora de UTF-8; ele volta mesmo quando a página não tem resultados (tempo ou lote grande), então a próxima página continua de onde a anterior parou. A primeira entrada é sempre processada antes de o tempo encerrar a página, então o cursor avança; quando uma página para antes de qualquer entrada (por exemplo, cancelada), o cursor é o opaco `start`, que retoma do início do escopo sem pular nem repetir. Itens removidos antes do cursor não quebram a página e itens novos depois dele aparecem normalmente.
- Nome aceita glob com `*`, `?` e `[..]`, sem diferenciar maiúscula e sem regex arbitrária. Sem metacaractere, o termo é substring. Conteúdo busca só em arquivo de texto, por amostra de binário e com teto de bytes por arquivo; o trecho volta com controles e bidi escapados e nunca é HTML.
- `.gitignore` de cada pasta é aplicado com negação e regra de último casamento; `.git`, `node_modules`, `target`, `dist`, `storage` e a lista configurada não são percorridos. A busca nunca sai da raiz, não segue symlink na leitura de conteúdo e não atravessa mount point por padrão: base que é mount aninhado devolve 409 `ponto_de_montagem`. Com `cross_mounts = true` na raiz, a busca atravessa mounts aninhados contidos nela, inclusive com base em um mount point, mantendo a contenção da raiz e os mesmos limites.
- Tempo, resultados, profundidade, entradas por diretório e bytes por arquivo são configuráveis. Ao estourar, a resposta volta com `truncated`, `reason` (`tempo`, `limite`, `entradas`, `profundidade`, `arquivo_grande`, `permissao` ou `cancelada`) e as contagens em `stats`, nunca 500. Um diretório grande é lido em lotes ordenados de no máximo `search_max_dir_entries`; a página vazia ainda traz `next_cursor`. Se o orçamento terminar depois de a travessia começar, a busca responde 200 com `reason` e cursor mesmo sem resultados, e a primeira entrada é processada antes do corte para o cursor avançar; se o lote de nomes nem for lido, responde 422 `limite_tempo` com mensagem para aumentar `search_timeout_ms`. 422 `limite_de_entradas` é exclusivo da listagem de diretório (`/entries`) e não da busca. `DELETE /api/search/{search_id}` para a consulta; uma geração maior da mesma busca cancela a anterior com aborto real na travessia, e cursor inválido é recusado antes de consumir a geração. Cada requisição segura a vaga só enquanto está em andamento; `search_max_pages` limita as páginas de uma mesma busca (a primeira mais as continuações) e, ao estourar, devolve 422 `limite_de_paginas` sem segurar vaga.
- A interface abre com Ctrl+K, mostra estado vazio, agrupa por arquivo, destaca o trecho como texto e oferece Parar e Carregar mais. Parar mantém os resultados parciais já recebidos. Dentro do editor, Ctrl+K foca a busca do próprio arquivo e não abre a busca global. Busca por conteúdo registra no log usuário, raiz, padrão truncado e duração, sem conteúdo de arquivo.

### Superfície HTTP atual

| Método | Rota | Autenticação | Observação |
| --- | --- | --- | --- |
| `GET` | `/health`, `/api/health` | pública | status, versão, commit, uptime e alertas. |
| `GET` | `/api/metrics` | sessão admin | contadores, latência, disco, update e alertas. |
| `GET` | `/api/version` | pública | versão e commit. |
| `GET` | `/api/update/status` | sessão | estado do auto-update; a interface só lê. |
| `GET` | `/api/setup/status` | pública | informa `needs_setup`. |
| `GET` | `/api/auth/csrf` | pública | emite token CSRF; com sessão, liga ao hash da sessão. |
| `POST` | `/api/setup` | CSRF anônimo | cria o primeiro administrador e abre sessão. |
| `POST` | `/api/auth/login` | CSRF anônimo | autentica e abre sessão nova. |
| `GET` | `/api/auth/session` | sessão | devolve usuário e papel. |
| `POST` | `/api/auth/logout` | sessão + CSRF | apaga a sessão no SQLite e limpa cookies. |
| `GET/POST` | `/api/users` | sessão admin (+ CSRF no POST) | lista usuários e seus aparelhos ativos; cria conta comum. |
| `PUT` | `/api/users/{id}/password` | sessão admin + CSRF | altera a senha e revoga as outras sessões/aparelhos do usuário. |
| `DELETE` | `/api/users/{id}` | sessão admin + CSRF | exclui conta comum; recusa excluir a si mesmo. |
| `GET/POST` | `/api/settings/roots` | sessão admin (+ CSRF no POST) | lista com caminho absoluto e `cross_mounts`; adiciona pasta permitida (inclusive `/`). |
| `PUT/DELETE` | `/api/settings/roots/{name}` | sessão admin + CSRF | altera nome, caminho ou `cross_mounts` (permissão sempre máxima); remove da lista sem tocar nos arquivos. |
| `GET` | `/api/devices` | sessão | aparelhos ativos de todos os usuários, com o atual marcado. |
| `GET/PATCH/DELETE` | `/api/devices/me` | sessão (+ CSRF sem Bearer) | lê/edita nome e push token; revoga o aparelho atual. |
| `GET` | `/api/share/targets` | sessão | contas mínimas para destino da transferência (`id`, `username`, `current`). |
| `GET` | `/api/share/transfers` | sessão | histórico da conta paginado (`limit`, `cursor`, `next_cursor`). |
| `POST` | `/api/share/transfers` | sessão | cria transferência por conta (`target_user_id`) ou aparelho legado. |
| `POST` | `/api/share/transfers/{id}/ack` | sessão | confirma recebimento por aparelho/cliente sem apagar o blob. |
| `GET` | `/api/share/transfers/inbox` | sessão | recebidos prontos não confirmados neste aparelho/cliente. |
| `DELETE` | `/api/share/transfers/{id}` | sessão | cancela/descarta e remove o blob antes de recebido. |
| `GET` | `/api/roots` | sessão | nomes (e `read_only` sempre `false` por compatibilidade), sem caminho absoluto. |
| `GET` | `/api/storage` | sessão | uso de disco (`total_bytes`, `free_bytes`, `used_percent`, `status`) por raiz permitida, sem caminho absoluto. |
| `GET` | `/api/roots/{root}/entries` | sessão | listagem paginada por cursor, com ordenação e filtro. |
| `GET` | `/api/roots/{root}/search` | sessão | busca por nome ou conteúdo, paginada e truncável. |
| `DELETE` | `/api/search/{search_id}` | sessão + CSRF | para a busca corrente. |
| `GET` | `/api/roots/{root}/events` | sessão | SSE de mudanças do diretório, limitado por sessão. |
| `GET` | `/api/roots/{root}/file` | sessão | texto por faixa, hash e avisos de binário/codificação. |
| `PUT` | `/api/roots/{root}/file` | sessão + CSRF + `If-Match` | grava o texto inteiro com concorrência otimista; recusa trecho contíguo sem `allow_partial=1`. |
| `GET` | `/api/roots/{root}/raw` | sessão | mídia e binário com Range e cache condicional. |
| `POST` | `/api/roots/{root}/directories` | sessão + CSRF | cria pasta com `on_conflict` explícito. |
| `POST` | `/api/roots/{root}/rename` | sessão + CSRF | renomeia com `on_conflict` explícito. |
| `POST` | `/api/roots/{root}/copy` | sessão + CSRF | copia para outra raiz/caminho com política explícita. |
| `POST` | `/api/roots/{root}/move` | sessão + CSRF | move com rename ou cópia mais lixeira. |
| `POST` | `/api/roots/{root}/extract` | sessão + CSRF | extrai um `.zip` para uma pasta nova, recusando traversal e symlinks. |
| `DELETE` | `/api/roots/{root}/delete` | sessão + CSRF | move a entrada para a lixeira. |
| `POST` | `/api/roots/{root}/uploads` | sessão + CSRF | inicia upload retomável. |
| `PATCH` | `/api/uploads/{id}` | sessão + CSRF | acrescenta um chunk no offset informado. |
| `POST` | `/api/uploads/{id}/complete` | sessão + CSRF | finaliza o upload e aplica conflito/metadados. |
| `DELETE` | `/api/uploads/{id}` | sessão + CSRF | aborta e apaga o temporário. |
| `GET` | `/api/trash` | sessão | lista a lixeira. |
| `POST` | `/api/trash/{id}/restore` | sessão + CSRF | restaura com política de conflito. |
| `DELETE` | `/api/trash` | sessão + CSRF | esvazia a lixeira de verdade. |

### Configuração

| Campo | Padrão | Efeito |
| --- | --- | --- |
| `bind` | `127.0.0.1:8787` | endereço e porta de escuta. |
| `data_dir` | `./storage` | SQLite e dados locais do servidor. |
| `service_user` | vazio | usuário esperado; divergência gera aviso e `root` é recusado salvo `allow_root`. |
| `cookie_secure` | `auto` | `auto`, `always` ou `never` para o atributo `Secure`; `auto` exige `trust_proxy = true` e peer confiável. |
| `allow_insecure_cookies` | `false` | opt-in explícito para cookie sem `Secure` em desenvolvimento. |
| `allow_root` | `false` | opt-in explícito para rodar como root em desenvolvimento. |
| `allow_dangerous_roots` | `false` | opt-in explícito para aceitar raiz `/` ou sobreposição com `data_dir` em desenvolvimento. |
| `sse_max_connections` | `64` | teto global de conexões SSE no processo, entre 1 e 4096. |
| `max_text_file_bytes` | `5242880` | limite de leitura e gravação de texto, entre 1 KiB e 64 MiB. |
| `max_upload_bytes` | `10737418240` | limite total de um upload, entre 1 MiB e 1 TiB. |
| `trash_retention_days` | `30` | dias que um item fica na lixeira, entre 1 e 3650. |
| `upload_temp_ttl_hours` | `24` | horas até limpar um upload abandonado, entre 1 e 720. |
| `search_timeout_ms` | `1500` | tempo máximo de uma busca, entre 50 e 30000 ms. |
| `search_max_results` | `500` | resultados máximos por consulta, entre 1 e 5000. |
| `search_max_depth` | `32` | profundidade máxima da travessia, entre 1 e 128. |
| `search_max_file_bytes` | `262144` | bytes lidos por arquivo na busca por conteúdo. |
| `search_max_matches_per_file` | `20` | trechos devolvidos por arquivo. |
| `search_max_concurrent` | `2` | buscas simultâneas no processo; excedente recebe 429 `busca_ocupada`. |
| `search_max_concurrent_per_session` | `1` | buscas simultâneas por sessão; uma geração nova pode substituir a anterior. |
| `search_max_dir_entries` | `50000` | entradas por lote ao ler um diretório; o restante continua pelo cursor. |
| `search_max_pages` | `100` | páginas de uma mesma busca, da primeira às continuações; acima disso, 422 `limite_de_paginas`. |
| `search_ignored_dirs` | lista segura | nomes de pasta ignorados em toda busca. |
| `list_max_concurrent` | `4` | listagens de diretório simultâneas no processo; excedente recebe 429 `listagem_ocupada`. |
| `list_max_concurrent_per_session` | `2` | listagens simultâneas por sessão; a lista e a árvore podem carregar juntos. |
| `session_ttl_hours` | `24` | validade da sessão, entre 1 e 720 horas. |
| `update_enabled` | `true` | liga a checagem agendada do auto-update assinado. |
| `update_manifest_url` | `update-<arch>.json` da release `latest` | manifesto assinado por arquitetura; exige `https` fora de loopback. |
| `trust_proxy` | `false` | usa `X-Forwarded-Proto`/`X-Forwarded-For` apenas de peers em `trusted_proxies`. |
| `trusted_proxies` | vazio | CIDRs de proxies reversos confiáveis; vazio nunca confia no cabeçalho e é obrigatório com `trust_proxy = true`. |
| `log_level` | `info` | filtro usado quando `RUST_LOG` não existe. |
| `log_format` | `text` | `text` ou `json`. |
| `[[roots]]` | vazio | bootstrap: nome, caminho e `cross_mounts` (padrão `false`; o legado `read_only` é ignorado; permissão sempre máxima); depois da primeira subida a lista ativa fica no SQLite e é editável pelos ajustes. |

Uma raiz inexistente, duplicada por nome, duplicada por caminho canônico, aninhada dentro de outra, igual a `/` ou sobreposta ao `data_dir` impede o start, salvo `allow_dangerous_roots = true`. `trust_proxy = true` sem `trusted_proxies`, CIDR inválido ou prefixo fora da faixa também impedem o start. O processo não troca de usuário sozinho: o systemd roda com `User=cais`, o binário recusa root sem `allow_root = true` e apenas avisa quando o usuário efetivo diverge do configurado.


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

- **Expo SDK 58 + Expo Router + React Native Web + TypeScript strict** em `app/`; o mesmo código gera web/PWA e Android/iOS.
- Estilos com `StyleSheet` e tokens semânticos claro/escuro em `app/src/theme.ts`; sem Vite/Tailwind.
- Identidade de uma tela de arquivos densa, com árvore de pastas, ações por item e modal central de mídia: atalhos e leitura rápida.
- Acessibilidade AA, foco visível e suporte a teclado no web; navegação por abas (Arquivos, Transferir, Perfil) no celular.
- O app usa login de aparelho (`/api/auth/device-login`) e token Bearer em todas as chamadas; cookie/CSRF continuam no backend para outros clientes e testes.
- O app Expo fala com a API por token de aparelho (`Bearer`) e usa o módulo
  local `modules/cais-transfer` para envio em `ForegroundService` no Android;
  no navegador, o fallback JS mantém o `Blob` em memória enquanto a página está
  aberta e envia os blocos pelo mesmo `PUT` com `Upload-Offset`, progresso,
  cancelamento e retentativa.
- O manifest (`app/public/manifest.webmanifest`) declara nome, tema, `display: standalone`, ícones 192/512 e um ícone maskable; `scripts/patch-web-html.mjs` injeta manifest, ícones, metas iOS e viewport no `app/dist/index.html`.
- O service worker é gerado por `scripts/build-sw.mjs` após o export web. O hash cobre os assets e o texto do worker; ele identifica o build, não assina os arquivos. O precache é fechado: `/`, manifest, favicon, ícones, `/assets/` e `/_expo/static/`. Navegação é network-first, mas não grava no cache em runtime; só caminhos da lista são cache-first; qualquer outro GET da mesma origem fica fora do service worker (negar por padrão); `/api/`, `/health`, `/version` e `/sw.js` nunca entram no cache. O worker novo entra sozinho: `install` chama `skipWaiting`, `activate` apaga os caches antigos e faz `clients.claim`; a aba recarrega uma vez no `controllerchange`, sem botão ou aviso de recarregar. Conteúdo de pasta nunca é cacheado.
- **Vídeo no web:** a rota `/__cais_video/<id>` é tratada pelo worker só com controle da página e mesma origem; a cada `Range` o worker pergunta à aba por `MessageChannel` o caminho e o header `Authorization` do preview aberto, repassa o `Range`, transmite a resposta com contrapressão e aborta o `fetch` upstream quando o preview fecha (`STOP_VIDEO`) ou o player para de consumir. O token não entra na URL, no cache nem no storage do worker. Sem worker controlando a página ou em outra origem, o vídeo autenticado vira blob até 64 MiB e os maiores pedem **Baixar** antes de baixar.
- **Vídeo no app:** `expo-video` usa `contentType: 'progressive'`, header `Authorization` e, no Android, buffer mínimo de 0,75 s, alvo de 15 s à frente e teto de 32 MiB. O servidor responde `Range` em blocos de 64 KiB para o primeiro quadro chegar sem baixar tudo. Falha do player/servidor ou demora acima de 15 s no primeiro quadro mostra mensagem e **Tentar novamente**, que recria o player e o pedido.
- O registro do service worker e a câmera web exigem contexto seguro (HTTPS ou localhost); não há atalho de `chrome://flags`. Em rede local, use um proxy TLS confiável no aparelho. A instalação do PWA continua disponível pelo menu do próprio navegador, mas o app não mostra convite de instalação.
- O aviso de servidor fora do ar fica no topo em fluxo (`PwaStatus`), sem cobrir o cabeçalho; a atualização do shell é automática, sem botão nem aviso de recarregar. Todo aviso transitório — ações, erros, falhas de atualização automática do servidor e andamento/erro da atualização do app Android — usa o mesmo toast global pequeno (`Toast`, pill de 1–2 linhas sobreposta no rodapé, sem faixa e sem empurrar a tela). No Android, o app baixa o `cais-android.apk` mais novo da release no GitHub e abre o instalador do sistema com `REQUEST_INSTALL_PACKAGES`. “Tentar de novo” refaz as leituras no lugar, sem recarregar: painel, caminho, seleção e rascunho continuam.
- Upload aceita o seletor de arquivos e a câmera (`expo-image-picker` no Android), pelo painel e pelo botão Novo. O cliente não filtra o tipo: a fila mostra nome, tipo informado e o motivo da recusa do servidor. Fotos de câmera não têm EXIF/GPS removido.
- O app tem 4 seções (**Início**, **Arquivos**, **Transferir**, **Perfil**): o header no desktop e o rodapé no celular mostram 3 opções (**Início**, **Arquivos**, **Transferir**), sem a antiga aba **Mais**; **Perfil** é aberto pelo avatar com as iniciais da pessoa no topo, no desktop e no celular. As telas não repetem título nem subtítulo no conteúdo. A **Início** mostra dois cards, **Favoritos** e **Armazenamento** (lado a lado no desktop e empilhados no celular), sem Lixeira, envio, mini aba Arquivos ou endpoint de arquivos recentes. **Favoritos** guarda localmente no aparelho (`cais.favorites.v1`) arquivos e pastas marcados pelo menu de contexto de **Arquivos**, abre pastas em **Arquivos**, abre arquivos na prévia e permite remover pela estrela. **Armazenamento** lista o uso de disco de cada raiz permitida via `GET /api/storage` (sem caminho absoluto) e abre a raiz em **Arquivos** ao clicar. Um clique no desktop ou toque no celular abre pastas e arquivos; o menu de contexto abre ancorado no ponto do clique/toque, dentro da tela. **Arquivos** tem modo de seleção múltipla com caixas na lista/grade, **Selecionar todos** (no desktop em lista, o checkbox fica no cabeçalho, na linha de **Modificado**; em grade e no celular, acima da lista/grade), contador, cancelar e ações em lote de favoritar, mover, copiar e apagar (com confirmação para a lixeira); falhas parciais mantêm os itens falhos selecionados. A barra lateral esquerda mostra a árvore de pastas e arquivos em **Arquivos** e **Transferir**; no Transferir do navegador dá para arrastar um arquivo da barra para a transferência. A **Lixeira** fica dentro de **Arquivos**, na barra de ferramentas, com linhas simples de um **Restaurar** por linha (política `refuse`, sem Select por item) e **Esvaziar tudo** com confirmação. **Transferir** traz o nome do aparelho editável no topo da tela, envia para o aparelho escolhido num select (um usuário pode ter vários) e mostra **Recebidos** em duas colunas no desktop sem divisória, empilhados no celular. **Perfil** concentra conta, aparelho, **Aparência** (imagem de fundo; o tema é sempre claro) e, para o administrador, usuários, pastas permitidas e **Atualizações** (apenas a versão atual). O botão **Sair** fica junto ao card de perfil; no desktop e no celular, **Perfil** e **Cloudflare Access** alinham informação/status à esquerda e ações apenas de ícone à direita na mesma linha do cabeçalho, com rótulos acessíveis e sem botões rotulados abaixo no celular. O **Token de serviço** (Cloudflare Access) aparece só no app nativo para configurar, testar ou remover, sem textos explicativos; o Perfil não tem a seção **Este aparelho**. Botões, inputs, pickers, selects, ícones e datas usam a mesma medida do card de navegação do desktop (36 px de altura e raio 18) em todas as telas, no desktop e no celular. No app nativo, as notificações são obrigatórias: sem notificação ativa, um aviso não dispensável pede a ativação antes de usar o app. **Arquivos** usa a busca global do topo (no desktop o header é compacto e mantém a busca; não há campo **Filtrar arquivos** na barra lateral nem em **Meus arquivos**), navegador de pastas para **Mover para…**, **Copiar/Colar**, **Extrair ZIP** e prévia embutida de PDF e Word (no Android o PDF é renderizado localmente por `PdfRenderer`).

## Dados

SQLite guarda apenas estado do servidor:

| Uso | Conteúdo |
| --- | --- |
| Usuário | Administrador ou conta comum, papel e hash Argon2id da senha. |
| Sessão | Sessões autenticadas, hash do token, hash CSRF e expiração. |
| Auditoria | Quem fez o quê, quando, em qual raiz e com qual resultado. |
| Lixeira | Itens removidos, metadados, diretório físico (`trash_dir`) e caminho de restauração. |
| Configuração | Raízes, preferências e estado local do servidor. |
| Aparelhos | Id, nome, plataforma, push token, hash do token Bearer, `last_seen` e revogação. |
| Transferências | Remetente/destinatário, arquivo, tamanho, offset, status e expiração; blobs em `data_dir/share`. |

Arquivos do usuário ficam no filesystem, fora do banco. O banco não é backup do filesystem.

## Segurança

As invariantes de caminho, lixeira, autenticação e segredos estão em [`security.md`](security.md). Nenhuma issue de produto pode enfraquecê-las sem decisão explícita registrada.

## Operação

Instalação por binário e systemd em LXC, sem Docker obrigatório. Layout, unit e atualização estão em [`deployment.md`](deployment.md).

## Decisões que exigem issue própria

- Trocar axum, tokio, rusqlite ou rust-embed.
- Adicionar Docker como requisito.
- Mover o front para outro framework ou kit de UI pesado.
- Alterar a política de delete para lixeira.
- Criar banco externo ou serviço de fila.
