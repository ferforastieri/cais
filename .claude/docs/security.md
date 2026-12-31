# Segurança

Este documento é normativo. O `cais` expõe um filesystem inteiro pela rede; uma falha de caminho ou de autenticação é incidente de segurança, não bug comum.

## Invariantes

1. **Raízes explícitas.** O servidor só acessa raízes permitidas cadastradas na configuração ou na tela de ajustes autenticada. Não existe acesso ao filesystem inteiro por padrão; cadastrar `/` é uma escolha explícita do administrador, registrada no log.
2. **Caminho canonicalizado.** Todo caminho é resolvido e canonicalizado antes do acesso. `..`, caminho absoluto vindo do cliente, symlink e bind mount são tratados como hostis até prova em contrário; mounts aninhados só são atravessados quando a raiz tem `cross_mounts = true` explícito do administrador.
3. **Nada de shell.** Nomes de arquivo e caminhos nunca são interpolados em comando de shell.
4. **Delete é lixeira.** Remoção move para a lixeira com metadados de restauração; não há `unlink` direto em operação de produto.
5. **Privilégio mínimo.** O processo roda com usuário dedicado, sem root, com acesso somente às raízes configuradas.
6. **Segredo fora do repositório.** Chaves, tokens, senhas e `.env` nunca entram no Git, em logs ou em mensagens de erro.

## Caminhos e filesystem

- Canonicalize a raiz na inicialização e guarde o caminho final. Recuse raiz que não exista ou que não seja diretório.
- Recuse raízes sobrepostas no TOML: uma raiz dentro de outra cria precedência ambígua. Na tela de ajustes, o administrador pode cadastrar `/` e pastas sobrepostas de forma explícita; a inclusão de `/` gera aviso no log.
- Pela configuração TOML, recuse a raiz `/` e qualquer raiz que contenha ou esteja contida no `data_dir` do aplicativo. `allow_dangerous_roots = true` é exceção explícita de desenvolvimento, com aviso visível no log; em produção o padrão é falhar na subida.
- A tela de ajustes exige sessão administrativa, CSRF nas mutações e devolve caminhos absolutos só nessa rota; `/api/roots` continua sem caminho absoluto.
- Para cada requisição, junte componentes ao caminho da raiz, canonicalize e confirme que o resultado começa pela raiz canônica com separador de path, não por prefixo textual.
- A raiz é escolhida pelo nome configurado; o cliente manda apenas caminho relativo. Nome de raiz, caminho absoluto, `.` e `..` não viram acesso direto.
- Caminho inexistente, symlink para fora e alvo removido devolvem o mesmo 404 `caminho_nao_encontrado`, sem dizer se o alvo existe fora da raiz. O 404 também vale quando o alvo externo existe mas está sem permissão; 403 fica reservado para acesso negado dentro da raiz.
- Recuse nomes com byte nulo, componente vazio, `.` ou `..` quando vierem do cliente.
- Nome de arquivo é dado opaco: a paginação usa os bytes reais no cursor, não a versão convertida para UTF-8, para não pular nem repetir entradas com nome inválido em UTF-8.
- Trate symlink de forma explícita: symlink interno é resolvido e permitido; symlink que sai da raiz é recusado. O tipo `symlink` aparece na listagem, mas a navegação sempre canonicaliza o alvo.
- Evite janela TOCTOU: no Linux, depois de canonicalizar, abra o diretório e confirme pelo descritor (`/proc/self/fd/N`) que o caminho real continua dentro da raiz antes de listar. A listagem usa o descritor, não uma segunda resolução por string.
- O binário exige Linux com `/proc` montado e falha na subida, com mensagem clara, quando `/proc/self/fd` não existe. Nenhuma plataforma sem essa checagem sobe com a garantia desligada em silêncio.
- Limite profundidade, tamanho de caminho e quantidade de entradas por listagem. A listagem atual para em 100.000 entradas ou 5 segundos e devolve erro claro; o cursor é keyset e continua válido após mudanças na pasta. A cópia ordenada usada entre páginas é invalidada por mudança de diretório e expira em 15 s. Listagens simultâneas têm teto global e por sessão, com 429 `listagem_ocupada`; a vaga só volta quando a varredura termina, e uma desconexão cancela a varredura em andamento.
- SSE tem assinatura não recursiva por diretório, no máximo 4 conexões por sessão e um teto global configurável (`sse_max_connections`, padrão 64). O stream é amarrado à sessão: antes de cada evento confere no SQLite que ela continua válida, e o logout derruba os streams daquela sessão na hora com `event: session_ended`. Também fecha quando a raiz é removida. Eventos não incluem caminho absoluto do servidor.
- Leitura e gravação de texto têm limite configurável (`max_text_file_bytes`); arquivo maior falha com 413 e a mensagem do limite, sem carregar tudo na resposta. A leitura completa calcula o hash em streaming e o guarda em cache por metadados; a leitura paginada não calcula hash.
- Faixa de texto é somente leitura e não devolve hash; o editor só habilita gravação depois de uma leitura completa. Um PUT cujo corpo é exatamente um intervalo de linhas do arquivo atual é recusado com 409 `conteudo_parcial`; a remoção intencional de um bloco exige `allow_partial=1`.
- Binário não é renderizado como texto: a amostra inicial detecta byte nulo/controles e a resposta traz aviso. Codificação desconhecida usa replacement com aviso explícito. Gravação em arquivo binário, UTF-16 ou sem UTF-8 válido é recusada com 415, salvo `encoding=utf-8` explícito; acima de 200.000 linhas a edição completa é recusada para não salvar um trecho truncado.
- Concorrência de edição usa SHA-256 do arquivo inteiro. `PUT` exige `If-Match`; hash divergente devolve 409 com `current_hash` e `current_size`, nunca sobrescreve em silêncio. Só a leitura completa devolve hash; faixa parcial é somente leitura.
- Toda raiz ativa tem permissão máxima; o antigo campo `read_only` é aceito apenas por compatibilidade e normalizado para `false`, inclusive nas raízes persistidas (migração 14). A migração 15 adiciona `cross_mounts` por raiz com padrão `0` (desligado); a migração 16 adiciona `trash_dir` em `trash_items` (NULL continua significando `data_dir/trash`, sem tocar nos itens antigos). A gravação usa temporário 0600 no mesmo diretório e rename, copia dono, modo, ACL e xattrs do original e avisa quando o sistema recusa um atributo. O modo final só é aplicado imediatamente antes do rename. Registra auditoria sem conteúdo e com campos escapados contra quebra de linha.
- Toda destruição de arquivo do usuário passa pela lixeira. `delete` só move para a lixeira, nunca faz `unlink`; apagar de verdade existe apenas no esvaziamento explícito da lixeira e na limpeza de itens vencidos. A lixeira central fica fora das raízes em `data_dir/trash`, criada em `0700`, e é usada quando a origem está no mesmo mount do `data_dir`. Para origem em outra raiz ou mount (inclusive mounts aninhados com `cross_mounts = true`), a lixeira fica em `.cais-trash` no topo da raiz ou do mount atingido, criada em `0700` pelo descritor sem seguir symlink, com um arquivo marcador regular; o caminho físico da lixeira de cada item fica em `trash_items.trash_dir` (schema 16). `.cais-trash` é nome reservado: não aparece em listagem, busca ou eventos SSE, não pode ser criado por ZIP, upload ou qualquer operação da API e é recusado com 404. Se já existir um symlink, arquivo ou diretório sem marcador válido nesse nome, o Cais não toca nele e usa o fallback de cópia conferida para `data_dir/trash`. Delete, move e restore operam por `renameat`/`unlinkat` relativos ao descritor do pai, sem seguir symlink, e conferem dev+ino, tipo e tamanho do alvo antes e depois; uma troca no intervalo é recusada e devolvida. A remoção recursiva do fallback e das limpezas mantém o descritor de cada diretório aberto, percorre com `unlinkat`/`rmdir` relativos e confere dev+ino imediatamente antes de cada remoção: se a árvore mudar de lugar ou de identidade, a operação aborta com 409 `remocao_abortada` e preserva o restante. Nada é apagado por `remove_dir_all` ou caminho reconstruído; no fallback de cópia a cópia é conferida por hash antes de remover a origem e, se a remoção falhar, a cópia que a lixeira recebeu é retirada com a mesma checagem e o destino íntegro não fica órfão. Restaurar, esvaziar, expirar, reconciliar pendentes e limpar órfãos localizam o objeto pelo `trash_dir` validado (marcador, modo `0700`, canônico e sem symlink); um diretório alternativo inválido ou ausente é preservado e nunca vira alvo de remoção.
- Fronteira de mount é hostil por padrão. Sem opt-in, antes de copiar, mover, apagar, restaurar, esvaziar ou limpar, a árvore é percorrida sem seguir symlink; se o alvo for ponto de montagem, se algum filho tiver `st_dev` diferente da raiz da operação ou se o caminho aparecer no `/proc/self/mountinfo`, a operação é recusada com 409 `ponto_de_montagem` sem mover nem apagar nada. O destino de cópia, upload e restauração também não pode estar dentro de um mount aninhado sob a raiz declarada. A checagem continua durante a remoção por descritor; a lixeira não esvazia item cuja árvore física ou cujo caminho original aponte para um mount. A escolha de `.cais-trash` confere o `mnt_id` do descritor da origem e do destino antes de renomear: a lixeira escondida só é usada se estiver no mesmo mount; caso contrário, ou se o `rename` devolver `EXDEV`, o Cais usa a cópia conferida para `data_dir/trash`.
- `cross_mounts = true` é um opt-in explícito por raiz, aceito no TOML, persistido no SQLite e editável só pela API administrativa de pastas permitidas (sessão admin e CSRF). Nessa raiz, caminhos internos a mounts aninhados podem ser listados, pesquisados, copiados, movidos, renomeados, criados, enviados, extraídos, apagados para a lixeira, restaurados e ter a lixeira esvaziada ou limpa; o caminho original em um mount deixa de bloquear o esvaziamento. O próprio ponto de montagem continua recusado como alvo (409 `ponto_de_montagem`), assim como copiar, mover ou apagar uma árvore que tenha outro ponto de montagem abaixo do alvo, para nunca esvaziar um filesystem montado nem tentar remover o mount point. A remoção por descritor continua conferindo `mnt_id` de pai e filho, a árvore física da lixeira continua sob a checagem estrita de mount e symlinks para fora da raiz continuam devolvendo 404; a canonicalização e a conferência por `/proc/self/fd` dentro da raiz valem para todos os caminhos.
- Sobrescrita exige `on_conflict` explícito em cada endpoint. `overwrite` move o destino anterior para a lixeira antes de gravar; `rename` escolhe um nome livre; `refuse` devolve 409 `conflito_destino`. Restaurar também exige política.
- Cópia e movimento validam o destino pela mesma canonicalização e checagem de descritor da navegação. Cópia entre raízes é cópia real; movimento entre raízes copia e manda a origem para a lixeira. A cópia preserva modo, mtime, dono quando permitido, ACL e xattrs comuns, mas nunca copia `security.*` nem capabilities, para não elevar privilégio; o processo nunca chown para elevar privilégio e remove setuid, setgid e sticky do modo copiado.
- Upload grava em temporário 0600 no diretório de destino, em streaming, e só renomeia depois de conferir tamanho, offset e descritor dentro da raiz. O temporário é aberto com `O_NOFOLLOW` e a identidade dev+ino do descritor é conferida contra o caminho antes de qualquer mudança; o modo final entra por `fchmod` no descritor já verificado, nunca por `chmod` de caminho, e o rename é `renameat` relativo aos pais abertos. Um symlink plantado no lugar do temporário faz o complete devolver 409 `upload_alterado` sem tocar no arquivo externo. O offset confirmado é reconciliado com o tamanho real do arquivo, então queda de conexão não perde nem duplica bytes. O limite total (`max_upload_bytes`), o espaço livre e o TTL do temporário são checados separadamente do limite de corpo da requisição. PATCH e conclusão seguram um lease de 120 s por upload id; lock abandonado expira e um segundo escritor recebe 409.
- O temporário do upload fica 0600 até o rename. O modo final de um destino novo respeita o umask e nunca inclui bits especiais; sobrescrever preserva modo, dono (quando o processo pode aplicar) e ACL/xattrs comuns do arquivo substituído, capturados antes de o alvo ir para a lixeira. Se a preservação falhar, a sobrescrita é recusada com 409 `metadados_nao_preservados` e o original fica intacto; atributos `security.*`, como capabilities, não são copiados para não elevar privilégio. Mtime do alvo é mantido quando o cliente não envia outro. Nome passa por NFC e recusa controle, separadores, nomes reservados do Windows, prefixo `.cais-upload-`, ponto/espaço no fim e limites de componente/caminho. O prefixo `.cais-upload-` é reservado para temporários, não aparece na listagem e é recusado em leitura, download e operações. A listagem devolve `display_name` com bidi/controles escapados e `unsafe_name` para bytes inválidos, e a interface marca esses nomes.
- Auditoria registra toda operação destrutiva ou de sobrescrita com usuário, raiz, caminho relativo, tamanho e resultado, sem conteúdo e com campos JSON-escapados. A limpeza da lixeira e dos uploads registra cada remoção e cada falha, sem silêncio.
- Busca por nome e conteúdo usa a mesma resolução de raiz e descritor da navegação, não atravessa mount point por padrão e não segue symlink na leitura de conteúdo; com `cross_mounts = true` na raiz, a travessia entra nos mounts aninhados contidos nela (inclusive quando a base da busca é um mount point), mantendo a canonicalização, a conferência por descritor e a recusa de symlink para fora. A travessia é streaming, com teto de tempo, resultados, profundidade, entradas por diretório e bytes por arquivo; ao estourar devolve o que encontrou com `truncated`, motivo e cursor de retomada, nunca 500. O teto de entradas é aplicado em lotes ordenados: uma pasta com 200 mil nomes é relida só por nome para escolher o próximo lote, e a página vazia por tempo ou por lote continua com `next_cursor`. Quando o corte é por profundidade, tamanho de arquivo ou permissão, o motivo é `profundidade`, `arquivo_grande` ou `permissao` e as contagens aparecem em `stats`. O prazo e o cancelamento são conferidos dentro da travessia, do glob e da aplicação de `.gitignore`, e um arquivo é lido em blocos abortáveis. `.gitignore` é limitado a 2.000 regras por arquivo. Hardlink com `nlink > 1` não tem o conteúdo lido, porque o caminho não prova que o inode está dentro da raiz. A abertura usa `O_NOFOLLOW` e `O_NONBLOCK`, com `fstat` antes de ler, para FIFO trocado no meio não bloquear a thread. Buscas simultâneas têm teto global e por sessão (429 `busca_ocupada`), a vaga é por requisição em andamento e é devolvida ao fim de cada página; `search_max_pages` limita a primeira página mais as continuações da mesma busca, com 422 `limite_de_paginas`. O cliente que cai cancela a tarefa pelo guard do handler. O registro de cancelamento limita cada sessão e nunca cancela busca ativa de outra sessão por pressão de capacidade. O trecho volta como texto escapado, nunca HTML, e nomes são exibidos em NFC com `unsafe_name` quando o nome bruto difere. Uma geração nova da mesma busca cancela a anterior por token; cursor inválido é recusado antes de abrir a geração, sem cancelar a busca corrente. Busca por conteúdo registra usuário, raiz, padrão truncado e duração sem conteúdo de arquivo.
- O destaque de sintaxe do editor usa um tokenizador linear, sem regex; o custo cresce com os bytes e uma única linha muito longa e densa pode ficar lenta. O limite atual é de 2.000 linhas ou 256 KiB para edição com destaque; acima disso o arquivo abre em leitura simples por janelas de 200 linhas.
- Range é single range e validado contra o tamanho; `Range` inválido devolve 416. O corpo da mídia é transmitido em streaming, sem carregar o arquivo inteiro. `If-Range` é comparado com o ETag forte (tamanho/mtime) ou `Last-Modified`; validador de outra versão faz a resposta cair para 200 inteiro, nunca 206 misturado.
- Upload e download têm limite de tamanho configurável; arquivo maior falha com erro claro, não estoura memória.
- Não execute, interprete ou renderize conteúdo enviado pelo usuário. Pré-visualização usa tipo seguro e nunca HTML arbitrário no domínio do app. PDF é servido como download/bytes autenticados e a prévia embutida usa blob em iframe no web ou páginas renderizadas localmente pelo `PdfRenderer` no Android. Extração de ZIP recusa caminhos traversal, links simbólicos e tipos especiais e só escreve na pasta nova.

## Autenticação e sessão

### Implementação atual (issue #2)

- **Primeiro acesso explícito.** `GET /api/setup/status` informa se falta administrador e `POST /api/setup` cria a conta somente enquanto `users` está vazia. Não existe usuário nem senha padrão.
- **Senha com Argon2id.** Versão `0x13`, `m=19456 KiB` (19 MiB), `t=2`, `p=1`, sal de 16 bytes e saída de 32 bytes. Mínimo de 12 caracteres; sem regra artificial de composição. Parâmetros vivem em `api/src/auth.rs` e aqui; mudança exige issue própria.
- **Sessão com token hasheado.** Token de 32 bytes aleatórios em hexadecimal; o SQLite guarda só o SHA-256. Cookie `cais_session` com `HttpOnly`, `SameSite=Lax`, `Path=/`, `Secure` configurável e `Max-Age` igual à validade da sessão (24 horas por padrão).
- **Expiração no servidor.** Cada requisição confere `expires_at`; sessão vencida é apagada e responde 401. Logout apaga a linha no SQLite, não só o cookie.
- **CSRF obrigatório.** Toda mutação sob `/api` exige o cabeçalho `X-CSRF-Token`. Antes do login, vale o par cookie `cais_csrf` + cabeçalho emitido por `GET /api/auth/csrf`; depois do login, o hash do token fica na sessão e o cookie é rotacionado. Requisição sem par válido responde 403.
- **Força bruta.** Cinco falhas por par IP+conta e 20 por IP em 60 segundos respondem 429. Não existe bloqueio global: um atacante em um IP não impede o acesso do admin legítimo por outro IP. O limite é em memória e zera no restart; rate limit distribuído entra quando houver múltiplas instâncias.
- **Rajada de Argon2id.** O processo limita a dois hashes simultâneos, inclusive de IPs distintos; a requisição excedente recebe 429 e pode ser repetida em instantes. O teto protege a CPU de uma rajada distribuída sem bloquear a conta, ao custo de recusar picos curtos acima de duas verificações.
- **Cabeçalho de proxy com peer confiável.** `X-Forwarded-For` e `X-Forwarded-Proto` só são aceitos quando a conexão vem de um IP em `trusted_proxies` (CIDR no TOML). `trust_proxy = false` ou lista vazia é fail closed: vale o IP do socket, e o cabeçalho rejeitado gera aviso no log. `trust_proxy = true` sem lista é recusado no start. Na cadeia de `X-Forwarded-For`, todas as linhas são unidas na ordem de chegada e os hops confiáveis são descartados da direita para a esquerda; o primeiro não confiável é o cliente, então valores injetados à esquerda não mudam o rate limit. A cadeia inteira precisa ser de IPs válidos: qualquer valor inválido faz o limite usar o IP do socket (fail closed), o que pode agrupar clientes atrás do mesmo proxy por até a janela de 60 segundos. Para `X-Forwarded-Proto`, vale o último valor não vazio, que é a visão do proxy mais próximo; `https, http` resulta em cookie sem `Secure`.
- **Cookie seguro por padrão.** `cookie_secure = never` ou `auto` sem `trust_proxy` só sobe com `allow_insecure_cookies = true`, um opt-in explícito de desenvolvimento. Em produção, use `always` atrás de TLS ou `auto` com `trust_proxy = true` e `trusted_proxies` preenchido.
- **Root recusado.** O processo não sobe como root nem aceita `service_user = "root"` sem `allow_root = true`; o override é só para desenvolvimento e gera aviso no log.
- **Sem enumeração de usuário.** Usuário inexistente e senha errada devolvem a mesma mensagem e pagam o mesmo custo de Argon2id.
- **Debug redigido.** `Credentials`, `User`, `Session` e `SessionTokens` implementam `Debug` manual que troca senha, hash e tokens por `[REDACTED]`.
- **Papéis.** O primeiro acesso cria o administrador; **Perfil → Usuários** permite ao administrador criar, excluir e alterar a senha de contas comuns (`user`). Só o administrador gerencia usuários, pastas permitidas, métricas e atualizações; contas comuns usam Arquivos, Transferir e o próprio Perfil. Um mesmo usuário pode ficar ativo em vários aparelhos ao mesmo tempo; cada login rotaciona só o aparelho informado. Alterar a senha de outro usuário revoga todas as sessões e aparelhos dele; excluir apaga em cascata.

### Regras permanentes

- Senhas usam hash lento e reconhecido, com parâmetros atualizáveis. Nunca guarde senha em texto puro nem hash rápido.
- Sessão usa cookie `HttpOnly`, `Secure` quando houver TLS, `SameSite=Lax` ou mais restritivo, com expiração e rotação no login.
- Formulários e chamadas mutáveis exigem proteção CSRF.
- Login, recuperação e endpoints sensíveis têm rate limit e mensagens que não revelam se um e-mail existe.
- Logout invalida a sessão no servidor, não só o cookie.
- Sessão administrativa é separada de sessão comum quando o produto tiver papéis. Endpoints administrativos conferem o papel no servidor.

## Autorização

- Toda operação verifica permissão no servidor. Esconder botão na interface não é autorização.
- Ações destrutivas exigem confirmação e ficam na auditoria.
- Um usuário não recebe caminho absoluto de outro contexto sem necessidade.

## Lixeira e auditoria

- A lixeira guarda item, caminho original, raiz, autor, data e motivo quando houver.
- Restaurar valida que o caminho original ainda pertence à raiz e não sobrescreve arquivo existente sem confirmação.
- Expurgo da lixeira é política explícita, com prazo configurável e registro.
- Auditoria registra login, logout, leitura sensível, upload, delete, restauração e mudança de configuração.
- Log de auditoria não guarda conteúdo de arquivo nem segredo; guarda metadados suficientes para investigar.

## Logs

- Nunca logue senha, token, cookie, hash de senha ou caminho absoluto do servidor.
- `tracing` registra método, rota, status e latência; cabeçalhos e corpo não entram no log.
- Eventos de login e logout podem registrar o nome de usuário, nunca a senha nem o token.
- Erro interno de banco só aparece em nível `debug`, sem valor de bind e sem SQL com dado do usuário.
- `/health` não devolve caminho, configuração, raiz ou segredo.

## Rede e implantação

- Por padrão, escute em `127.0.0.1`. Expor em `0.0.0.0` só atrás de proxy confiável e com TLS.
- O proxy deve enviar cabeçalhos de segurança e preservar o IP real de forma controlada.
- HSTS, CSP, `X-Content-Type-Options`, `Referrer-Policy` e frame policy entram no hardening da aplicação.
- O processo roda em usuário dedicado, com `NoNewPrivileges`, `ProtectSystem` e `ProtectHome` quando compatíveis com as raízes.
- Backup do SQLite não pode ser feito por cópia crua com WAL ativo; use backup consistente.

## Dependências e supply chain

- Dependência nova precisa de justificativa, manutenção ativa e licença compatível.
- `cargo audit` e `npm audit` ainda não estão no gate automatizado. Rode os
  dois manualmente antes de release e trate vulnerabilidade alta; a automação
  entra em issue própria quando as advisories conhecidas forem atualizadas.
- Lockfiles são versionados.
- Release assinada e atualização automática só consomem artefato verificado por assinatura.
- Não adicione script de pós-instalação que baixe binário arbitrário.

### Atualização automática

- O manifesto é JSON com `payload` e assinatura Ed25519 separada. A chave pública
  fica embutida no binário; a privada nunca entra no repositório, no processo ou
  no log.
- A assinatura cobre schema, versão, arquitetura, SHA-256, tamanho, URL e notas.
  O updater recusa schema desconhecido, arquitetura diferente, hash errado,
  tamanho fora do teto e URL que não seja `https` (fora de loopback de teste).
- Versão igual ou menor que a atual não é instalada, mesmo com assinatura
  válida, para impedir downgrade assinado.
- O processo HTTP não escreve em `/usr/local/bin`. Quem troca o binário é
  `cais update`, como root, pelo `cais-update.service`; o estado fica em
  `/var/lib/cais-update`, fora do `data_dir` do serviço.
- O download vai para temporário `0700` (root-only e executável), o SHA-256 é
  recalculado, e a troca usa
  `rename` atômico. O binário anterior fica em `cais.previous` e é restaurado
  se o health check falhar.
- O updater recusa diretório de binário ou de estado que não seja do root,
  seja symlink ou aceite escrita de grupo/outros.

### Release

- O pipeline de [`release`](release.md) roda a cada push em `main`: faz bump
  automático da versão patch, constrói binários musl x86_64/aarch64 e publica
  primeiro um artefato **sem assinatura** (binários, manifestos com `signature`
  vazia, `install.sh`, SBOM, notas, proveniência não assinada e `SHA256SUMS`).
- O job `sign` roda no environment `release`, lê o secret
  `CAIS_UPDATE_SIGNING_KEY` e assina o artefato. A chave não fica no
  repositório e nunca é passada ao binário do artefato: a assinatura usa
  `scripts/sign-release-dist.sh` e assinadores Node mínimos.
- O signer recalcula manifestos, confere `install.sh`/verificadores contra o
  checkout e valida a proveniência contra `build.json`. O job `publish` revalida
  checksums, `.sig`, manifestos e proveniência com a chave pública embutida,
  cria a tag anotada e publica a release imediatamente, sem draft.
- `scripts/release-sign.sh` e `scripts/release-publish.sh` são fallback local
  de emergência. O `publish` exige tag anotada, commit em `origin/main` e usa
  uma lista explícita de assets.
- Antes de instalar uma release baixada, rode `chmod +x install.sh` e
  `chmod +x cais-$(uname -m)-unknown-linux-musl` (os assets baixam sem
  permissão de execução), confira `SHA256SUMS.sig`, `sha256sum -c SHA256SUMS`
  e rode `./cais-$(uname -m)-unknown-linux-musl update verify --manifest
  update-<arch>.json`. O updater verifica a assinatura do payload e o SHA-256;
  o `.sig` destacado é auditoria extra.
- O SBOM lista componentes; ele não substitui `cargo audit`/`npm audit` nem
  prova ausência de vulnerabilidade.

## Checklist de PR sensível

- [ ] O caminho é canonicalizado e confinado à raiz?
- [ ] Symlink e `..` têm teste de recusa?
- [ ] A operação exige autorização no servidor?
- [ ] Delete vai para a lixeira?
- [ ] A ação fica na auditoria?
- [ ] Nenhum segredo, caminho absoluto ou conteúdo de arquivo vazou para log?
- [ ] Upload tem limite e tipo seguro?
- [ ] A mudança tem teste de regressão?

## Divulgação

Vulnerabilidade não é discutida em issue pública. O contato e o prazo de resposta serão definidos no arquivo `SECURITY.md` antes da primeira release pública.


## Armazenamento local no aplicativo Windows

A janela Tauri carrega os arquivos embarcados e limita navegação à origem
local `http://tauri.localhost`. A capacidade local autoriza apenas listar e
ler arquivos e gravar um download em destino confirmado no seletor. Num
lote, o aplicativo guarda a pasta escolhida em memória e emite um identificador
para temporário por arquivo. O identificador da pasta é encerrado ao sair do
lote. A gravação final recusa caminhos existentes. A leitura
e a gravação têm limite por bloco. O processo usa as permissões da conta
Windows, e o instalador NSIS é por usuário.

A API aceita CORS para a origem local da janela, sem credenciais de navegador.
As operações autenticadas continuam exigindo o token do aparelho e as
permissões já aplicadas no servidor. Não há alteração no CSRF das sessões
web. Caminhos da listagem local ficam no aplicativo. Somente os arquivos
selecionados são encaminhados à fila de upload.
