# Uso do Cais

Guia do dia a dia. Para instalar, veja [`deployment.md`](deployment.md). Para o
auto-update, [`update.md`](update.md); para o pipeline de release,
[`release.md`](release.md).

## Primeiro acesso

1. Abra o endereço do Cais no navegador.
2. Enquanto não existe usuário, a tela pede para criar o administrador único.
   A senha precisa ter pelo menos 12 caracteres.
3. Depois do primeiro acesso, entre com usuário e senha. A sessão fica em um
   cookie `HttpOnly` e é renovada enquanto a aba está em uso.
4. O administrador cria, exclui e altera a senha de contas comuns em
   **Perfil → Usuários**. Contas novas são comuns e não administram pastas nem
   usuários. Um mesmo usuário pode ficar ativo em vários aparelhos ao mesmo
   tempo.
5. O botão **Sair** apaga a sessão no servidor, não só o cookie.

Não existe usuário ou senha padrão. Crie o administrador antes de expor a porta
ao proxy ou à rede.

## Cloudflare Access no app

- Quando o servidor está atrás do Cloudflare Access e o aparelho está fora da
  rede local, ative **O servidor usa Cloudflare Access** no login do app
  (Android/iOS) e cole o Service Token como as duas linhas
  `CF-Access-Client-Id: ...` e `CF-Access-Client-Secret: ...` ou como
  `client-id:client-secret`. O token também pode ser configurado, testado ou
  removido em **Perfil → Cloudflare Access**.
- O token fica no cofre seguro do aparelho, associado ao endereço do servidor,
  e só é enviado para essa origem. Sem token, o app continua funcionando na LAN
  ou em servidor sem Access; fora da LAN com Access, aparece uma mensagem
  pedindo o token em vez de uma página HTML.
- No navegador/PWA não há campo de token: o login e a sessão do Cloudflare
  Access são feitos pela própria página. Nenhum token do Access é guardado no
  navegador.

## Raízes e a tela de arquivos

- Uma **raiz** é uma pasta permitida que o Cais expõe no servidor. A tela
  **Perfil → Pastas permitidas** (administrador) lista, adiciona e remove
  pastas, com caminho absoluto visível apenas para o administrador. O caminho
  aceita qualquer pasta existente, inclusive `/` para ver o servidor inteiro;
  toda pasta permitida tem permissão máxima (leitura, escrita, envio,
  organização e exclusão), inclusive as já cadastradas.
- **Impacto da atualização (schema 22)**. Contas comuns, inclusive as existentes,
  começam sem pastas do servidor. O administrador mantém as raízes atuais.
  Em **Perfil → Usuários**, abra **Pastas** na conta ou **Novo usuário**.
  Use **Explorar**, entre na subpasta e escolha **Permitir esta pasta**.
  Repita para outras pastas pessoais ou compartilhadas (até 64, sem sobreposição).
  Salve. Permitir toda a raiz inclui todos os descendentes. Evite conceder
  o diretório pai do servidor. Para revogar, remova a pasta e salve. Sem
  concessões, Fotos, backup e arquivos locais continuam independentes.
- A concessão inclui escrita e exclusão. Cada conta recebe um identificador
  próprio para a pasta. Remover ou trocar a raiz invalida o acesso. Antes de
  revogar, conclua os uploads e restaure o necessário da lixeira, pois uma nova
  concessão não retoma os identificadores anteriores. A revogação bloqueia
  novas requisições, sem recolher cópias baixadas ou bytes já transmitidos.
- No LXC, monte separadamente os diretórios de Arquivos e Fotos. Nunca publique
  a mesma árvore privada como outra raiz, bind mount ou via hardlinks. Caminhos
  canônicos, dispositivo, inode e subárvore em mountinfo são conferidos ao
  conceder e a cada uso. Mantenha Fotos, fontes e dados acessíveis ao serviço
  para essa verificação. Exporte apenas pastas seguras no LXC. Volumes
  reapresentados com identidades diferentes, hardlinks e alterações por root
  exigem isolamento no host. Concessões comuns exigem
  /proc/self/mountinfo e não atravessam montagens aninhadas. Cadastre o ponto
  montado como raiz própria quando necessário.
- Uploads vencidos são limpos pelo serviço mesmo após revogar a pasta ou
  excluir a conta. Mantenha a montagem original até a limpeza. Se a identidade
  mudar, o serviço preserva o arquivo e tenta novamente após uma hora.
- Fotos reconhece BMP, WMV, AVI e TIFF (também TIF) na próxima varredura e
  no backup. A prévia depende dos codecs disponíveis. Use **Baixar original**
  para abrir o arquivo em outro aplicativo, sem conversão.
- O TOML continua sendo o bootstrap das raízes na primeira subida; depois que
  a tela de ajustes altera a lista, o SQLite passa a ser a fonte da verdade.
- Ao entrar, o app abre a tela **Início** (home), separada de **Arquivos**,
  com dois cards: **Favoritos** e **Armazenamento**. No desktop ficam lado a
  lado, com a mesma altura e a margem lateral das demais telas; no celular
  ficam empilhados. **Favoritos** mostra os arquivos e pastas marcados em
  **Arquivos** pelo menu **Favoritar** (ou **Remover dos favoritos**), salvos
  localmente neste aparelho: toque numa pasta para abrir **Arquivos** nela,
  num arquivo para ver a prévia com o original, ou na estrela para remover; sem
  favoritos, o botão **Abrir Arquivos** leva ao navegador completo.
  **Armazenamento** lista cada raiz permitida com espaço livre, total e
  percentual usado; toque numa raiz para abrir **Arquivos** nela. O card tem
  **Atualizar** e estados de carregando, vazio e erro. A Início não tem
  Lixeira, não mostra envio nem mini Arquivos, e o endpoint de arquivos
  recentes foi removido. A lupa no
  topo abre um campo de busca inline animado para a esquerda, já em foco, sem
  modal e sem trocar a tela ou a aba ativa, mantendo a logo visível no celular
  e o bloco do usuário no desktop, com resultados num painel flutuante colado
  abaixo do campo de busca (abrir um resultado leva para **Arquivos**). O logo
  **Cais** também volta ao início.
- No desktop, o header compacto traz a navegação principal (**Início**,
  **Arquivos**, **Transferir**) no card menor de 36 px, a busca no topo e o
  avatar de **Perfil**; a
  barra lateral esquerda mostra a árvore de pastas e arquivos em **Arquivos** e
  **Transferir** (no celular ela abre pelo seletor de pasta na barra de
  ferramentas), sem campo de filtro. As raízes entram abertas na árvore, que
  expande pastas; clicar num arquivo abre a visualização em Arquivos e o
  adiciona à transferência em Transferir.
- A **Lixeira** fica dentro de **Arquivos**, no botão **Lixeira** da barra de
  ferramentas; ela abre com o botão **Arquivos** para voltar. A tela tem linhas
  simples com um botão **Restaurar** em cada linha (política de conflito
  `refuse`, sem Select por item) e **Esvaziar tudo** com confirmação.
- Para abrir uma pasta ou arquivo, clique uma vez no desktop ou toque uma vez
  no mobile; o caminho aparece na trilha e volta clicando em **Arquivos**.
- Todas as pastas permitidas têm permissão máxima; não há checkbox, botão ou
  pill de somente leitura. Raízes antigas com `read_only` são normalizadas.
  A opção `cross_mounts` de uma raiz (atravessar mounts aninhados dentro dela)
  nasce desligada e é definida pelo administrador no TOML, no SQLite ou pela
  API de pastas permitidas; quando ligada, o Cais navega e opera dentro dos
  mounts contidos naquela raiz, sem liberar symlink para fora nem apagar o
  próprio ponto de montagem.
- **Novo** abre as opções de nova pasta, novo texto, enviar foto/vídeo/arquivo e tirar foto ou vídeo; a busca fica na lupa do topo (campo inline), sem campo de busca local em Arquivos. No celular, seletor de pasta, **Novo**, **Selecionar**, lixeira, o botão que alterna lista/grade e **Ordenar** ficam na mesma linha sem rolagem nem corte; **Ordenar** abre Nome, Modificado, Tamanho e a direção crescente/decrescente. A ordenação, a direção e o modo lista/grade ficam salvos neste aparelho e se mantêm ao trocar de aba ou reabrir o app. A listagem pede páginas de 100 itens ao servidor e carrega a próxima pelo cursor ao rolar ou em **Carregar mais**; imagens usam miniaturas sem perda nas listas e grades, e a prévia continua abrindo o original.
- **Selecionar** na barra ou no menu de contexto entra no modo de seleção
  múltipla: marque itens na lista/grade, use **Selecionar todos** na barra de
  seleção ao lado do contador (no desktop com o rótulo visível; no celular só
  com o checkbox), veja o contador e cancele com **Cancelar seleção** ou `Esc`.
  As ações em lote são
  **Favoritar**/**Remover dos favoritos**, **Mover selecionados** (navegador de
  pastas e política de conflito), **Copiar selecionados** e **Apagar
  selecionados** (confirmação; cada item vai para a lixeira). Falhas parciais
  são informadas e os itens falhos continuam selecionados.
- O menu de contexto abre com o botão direito, com `Shift+F10`/tecla Menu ou
  por toque longo no mobile, ancorado no ponto do clique/toque e sempre dentro
  da tela: **Visualizar**, **Editar texto**, **Baixar**, **Extrair ZIP**
  (em `.zip`), **Favoritar** (ou **Remover dos favoritos**), **Selecionar**,
  **Renomear**, **Mover para…**, **Copiar**, **Colar** (quando há item copiado)
  e **Apagar**. **Mover para…** abre um
  navegador de pastas estilo Windows, sem input de destino: escolha a raiz,
  entre/suba nas pastas e confirme a pasta atual. **Copiar** guarda um ou vários
  itens na área de transferência interna; entre na pasta de destino e use
  **Colar** no menu, no botão **Colar** do desktop ou `Ctrl/Cmd+V`
  (`Ctrl/Cmd+C` copia).
- Arraste uma linha sobre uma pasta da árvore para mover. Conflito de nome pede
  a política de conflito antes de concluir.
- Atalhos da lista: setas e PageUp/PageDown navegam, `Enter` abre, `Espaço`
  visualiza, `F2` renomeia, `Delete` manda para a lixeira e, na seleção
  múltipla, `Ctrl/Cmd+A` seleciona todos, `Ctrl/Cmd+C` copia os selecionados e
  `Delete` apaga a seleção.

## Upload e câmera

- **Novo → Enviar foto, vídeo ou arquivo** abre o seletor e aceita vários de uma vez. O envio é
  em blocos de 4 MiB, com retomada por offset e sem compressão: os bytes do
  arquivo escolhido chegam ao servidor iguais aos originais. A câmera do
  aparelho usa a qualidade máxima.
- A fila mostra nome, tipo informado pelo navegador, progresso e o motivo exato
  de uma recusa.
- A política de conflito **recusar**, **renomear** ou **sobrescrever** vale para
  a fila. Sobrescrever manda o destino anterior para a lixeira.
- Fotos da câmera podem carregar EXIF, inclusive GPS. O Cais não remove esses
  metadados e avisa isso na fila.
- Câmera e instalação PWA exigem HTTPS ou `localhost`. Em HTTP de rede local o
  navegador desabilita as duas.

## Editor

- Abra um arquivo de texto para editar no modal central. O editor virtualiza
  arquivos grandes e usa busca interna (`Ctrl+K` dentro do editor).
- **Salvar** exige que o arquivo não tenha mudado fora do editor. Se outra
  pessoa alterou, aparece o conflito e a opção de recarregar.
- Um arquivo binário ou com codificação desconhecida abre em leitura com aviso.
  Acima do limite de edição (`max_text_file_bytes`, 5 MiB por padrão) a gravação
  é recusada.
- **Descartar** volta ao conteúdo original. Fechar a aba com alteração pendente
  pede confirmação.

## Mídia

- Imagem, vídeo e áudio abrem no modal central com metadados, download e
  navegação entre os arquivos da pasta.
- **Vídeo:** no navegador com HTTPS (ou localhost) e o Cais no mesmo endereço do
  servidor, o vídeo começa pelos primeiros trechos e busca o resto por `Range`
  conforme o avanço, sem baixar tudo antes. Sem essa condição (HTTP legado,
  service worker bloqueado ou servidor em outra origem), vídeos de até 64 MiB
  abrem baixando o blob autenticado e os maiores pedem **Baixar**. Se o servidor
  falhar ou o primeiro quadro demorar mais de 15 s, aparece a mensagem e o botão
  **Tentar novamente**. O salto por trecho depende do índice do arquivo (MP4
  com `moov` ou WebM com cues); sem índice o navegador pode ler até o ponto
  escolhido.
- PDF abre no modal do Cais: no navegador, um iframe recebe um blob autenticado; no Android, as páginas são renderizadas localmente com `PdfRenderer` pelo módulo `CaisPdf`, sem abrir Drive ou outro app. O servidor continua entregando o PDF como bytes autenticados.
- Texto e Word (.docx) abrem no editor dentro do modal; o Word preserva o texto e salva um DOCX limpo. **Novo texto** cria um arquivo vazio e já abre a edição. Outros tipos abrem pelo visualizador do sistema no aparelho ou por download no navegador.

## Busca

- A lupa do topo expande um campo inline ao lado do ícone, sem modal e sem
  trocar a tela ou a aba, no desktop e no celular; os resultados aparecem num
  painel flutuante colado abaixo do campo de busca (com a mesma largura no
  desktop) e abrir um resultado leva para **Arquivos**. Não há campo de busca local na listagem de Arquivos, campo
  **Filtrar arquivos** na barra lateral ou em **Meus arquivos**, tela separada
  de busca nem filtros por tipo.
- O nome aceita `*`, `?` e `[..]`; sem curinga, procura o trecho no nome.
- A busca lê a pasta ativa e subpastas, com debounce, cancelamento no servidor
  e **Carregar mais** pelo cursor.
- Pastas como `.git`, `node_modules`, `target` e `dist` são ignoradas por
  padrão; a lista é configurável.

## Operações e lixeira

- **Nova pasta**, **Novo texto**, **Renomear**, **Copiar**, **Mover** e
  **Apagar** ficam no menu de contexto e pedem a política de conflito quando faz
  sentido.
- **Apagar** sempre move para a lixeira, que guarda o caminho, o autor e a data
  de expiração. No mesmo filesystem do `data_dir` a lixeira fica em
  `data_dir/trash`; em outra raiz ou mount (inclusive mounts aninhados com
  `cross_mounts = true`), fica numa pasta escondida `.cais-trash` no topo da
  raiz/mount e o delete é um `rename` instantâneo, sem cópia e sem ocupar
  espaço em dobro. `.cais-trash` não aparece na listagem nem na busca e não
  pode ser aberta, editada ou apagada pela API. Se o Cais não conseguir criar
  ou validar essa lixeira (por exemplo, sem permissão de escrita no topo do
  mount), o delete usa o fallback de cópia conferida para `data_dir/trash`.
- **Restaurar** exige política de conflito.
- **Esvaziar lixeira** apaga de verdade. A limpeza agendada remove itens
  vencidos depois de `trash_retention_days` (30 dias por padrão).
- Cópia entre raízes é cópia real; movimento entre raízes copia e manda a
  origem para a lixeira. Mount point no meio do caminho é recusado por padrão;
  em uma raiz com `cross_mounts = true`, arquivos e pastas dentro de mounts
  aninhados podem ser copiados, movidos, apagados para a lixeira, restaurados e
  ter a lixeira esvaziada, mas o próprio ponto de montagem e pastas que contêm
  outro mount continuam protegidos.

## App universal (Expo) e PWA

- O front é um único app Expo SDK 58 com Expo Router e React Native Web em
  [`../../app/README.md`](../../app/README.md): o mesmo código roda no
  navegador (PWA) e em Android/iOS. O service worker guarda o shell e mostra
  “Servidor fora do ar” quando a API não responde.
- O app faz login com um usuário, registra o aparelho com token Bearer e lista
  as contas existentes para envio (sem exigir administrador e incluindo a
  própria conta), sem expor papel, datas ou aparelhos de cada conta. No navegador ficam disponíveis
  arquivos, busca, lixeira, editor/visualizador e perfil; no desktop e no
  celular a navegação principal tem 3 opções (**Início**, **Arquivos**,
  **Transferir**), sem **Mais**, e o **Perfil** é aberto pelo avatar com as
  iniciais da pessoa no topo; no desktop a barra lateral esquerda é só para a
  árvore de arquivos.
  A tela **Início** é separada do navegador e mostra os cards **Favoritos** e
  **Armazenamento** (lado a lado no desktop, empilhados no celular), sem
  Lixeira, envio nem mini Arquivos. A lupa no topo abre um campo de busca
  inline ao lado do ícone, já em foco, sem modal e sem trocar a tela ou a aba,
  com resultados em painel flutuante abaixo do campo; abrir um resultado leva
  para **Arquivos**. No desktop, o header é compacto, o card de navegação tem
  36 px e a busca fica no topo. Botões, inputs, pickers, selects, ícones e
  datas usam exatamente o tamanho do card de navegação do desktop: 36 px de
  altura e raio 18, no desktop e no celular, inclusive nas variantes
  compactas. A barra
  inferior não tem divisória e o conteúdo/modal usam KeyboardAvoidingView para
  o teclado não cobrir os campos. As abas móveis mantêm a mesma distância entre
  o topo e o footer e rolam com cantos arredondados clipados; no Android, o
  botão físico de voltar fecha a busca do topo, sai da Lixeira, sobe um nível
  nas pastas e volta para **Início** nas demais abas, saindo do app só em
  **Início** sem nada aberto. O login não repete avisos de HTTP.
- O tema é sempre claro: não há botão de Aparência/tema no topo, modal de
  tema, animação de luz nem leitura do tema do sistema. Em **Perfil →
  Aparência**, a seção **Imagem de fundo** permite **Escolher imagem** (ou
  **Trocar imagem**) para usar uma imagem do aparelho como fundo do login e das
  telas, mostra a prévia e oferece **Usar padrão** para voltar à Nuvem; a
  preferência fica salva só neste aparelho e qualquer falha aparece na própria
  seção. **Perfil** concentra a conta, o nome do aparelho editável, Aparência
  (imagem de fundo) e, para o administrador, **Usuários** (criar, excluir e
  alterar senha, com os aparelhos ativos de cada usuário), **Pastas
  permitidas**, **Atualizações** (só a versão atual) e **Cloudflare Access →
  Token de serviço** no app nativo (apenas configurar, testar ou remover, sem
  explicações). No desktop e no celular, os cards de **Perfil** e de
  **Cloudflare Access** seguem o mesmo alinhamento compacto: avatar, nome,
  papel e **Aparelho · nome** (ou título e status) à esquerda, e ações apenas
  com ícones alinhados à direita na mesma linha do cabeçalho, com rótulos
  acessíveis; no celular não há botões rotulados abaixo do conteúdo. O topo tem o
  avatar com iniciais de **Perfil** no lugar do antigo botão de sair; o rodapé do celular
  tem só 3 abas (**Início**, **Arquivos** e **Transferir**). O card de
  **Notificações** saiu do Perfil: no app nativo, se o aparelho ainda não
  estiver com notificação ativa, um aviso obrigatório pede a ativação com
  **Ativar notificações** (e leva às configurações do sistema se a permissão
  foi negada de vez). A seção **Este aparelho** foi removida do Perfil.
- A tela **Transferir** tem apenas duas partes: **Envio em andamento** e
  **Histórico**. O cartão de envio mostra destino, progresso, arquivos e
  **Novo envio**; o nome e a edição do aparelho ficam somente em **Perfil**.
  No desktop, o cartão **Histórico** usa linhas e espaçamentos um pouco mais
  compactos. O cartão **Histórico**
  reúne numa lista só os envios recentes, o histórico do servidor e os
  **Recebidos** (disponíveis, recebidos, já baixados e expirados), com
  **Baixar** e **Compartilhar** separados (e **Abrir** no app nativo) e
  **Tentar** nos envios que falharam; erros de sincronização, falha ao
  atualizar o histórico do servidor, erro de envio e transferência expirada
  ficam visíveis ali. A lista mostra só metadados: nada é baixado
  automaticamente; **Baixar** pede o destino no Android e Windows ou entrega o arquivo ao navegador no PWA, enquanto
  **Compartilhar** usa a folha do sistema/Web Share API e trata cancelamento,
  permissão e falta de suporte. O primeiro download ou confirmação de um
  aparelho não bloqueia os outros aparelhos da conta, e a cópia no servidor
  dura até cancelar ou expirar (72 h por padrão). No desktop ela mostra a mesma
  barra lateral de arquivos, com arquivos arrastáveis para a transferência (ou
  clique no arquivo), e as duas partes ficam lado a lado; no celular ficam
  empilhadas.
- No celular, compartilhe um arquivo de qualquer app escolhendo **Cais** ou use
  **Novo envio**; escolha a conta de destino (todos os aparelhos ativos dela
  recebem, inclusive um aparelho que entre depois). No Android, o envio continua em segundo plano com
  notificação de progresso mesmo fechando o app ou removendo dos recentes, e
  retoma do último bloco confirmado se a rede cair.
- No navegador, **Novo envio** pega o arquivo real e envia em blocos de
  4 MiB para o servidor enquanto a página estiver aberta, com progresso,
  cancelamento e **Tentar** de novo em caso de falha; recarregar a página perde
  o arquivo em memória e pede escolhê-lo outra vez. Erros aparecem na própria
  tela, sem depender de caixa de diálogo do navegador.
- O destinatário recebe pelo servidor Cais; com push (FCM/APNs configurados no
  Expo) e permissão de notificações o aviso chega fechado para todos os
  aparelhos ativos da conta; sem push, o **Histórico** sincroniza ao entrar na
  tela, voltar para o app, reconectar e pela tarefa periódica a cada 15 minutos.
  A sincronização busca só metadados e não baixa bytes em lote.
- **Recebidos** no **Histórico** têm **Baixar**, **Compartilhar** e (no app
  nativo) **Abrir** separados. **Baixar** pede o destino no Android e Windows.
  No PWA, entrega o arquivo ao navegador. No iOS, use **Abrir** ou **Compartilhar**. O
  primeiro download ou `ack` de um aparelho não apaga o blob nem bloqueia os
  outros aparelhos da conta; os blobs no servidor expiram em 72 h por padrão ou
  são apagados ao cancelar antes de recebido.
- O APK é gerado localmente na pipeline (`android.yml` e job `mobile` do
  `release.yml`) com `expo prebuild` + Gradle (`:app:assembleRelease`,
  `arm64-v8a`), sem EAS/`EXPO_TOKEN`, e anexado à release do servidor como
  `cais-android.apk`.
- No PWA, o service worker novo aplica sozinho (`skipWaiting` + reload único),
  sem botão nem aviso de recarregar; `PwaStatus` fica só com o aviso de
  servidor fora do ar (sem convite de instalação).
- No app Android, o app consulta a última release do GitHub; se houver
  `cais-android.apk` de versão maior que a atual, baixa o APK para o cache,
  pede a permissão de instalar apps desconhecidos quando faltar e abre o
  instalador do sistema. Todo aviso transitório — andamento e falhas da
  atualização Android, falhas de atualização automática do servidor, ações e
  erros — aparece no mesmo toast global pequeno (`Toast`), sobreposto no
  rodapé e sem empurrar a tela.

## Atualização

- A interface mostra o estado da última checagem em **Perfil → Atualizações**
  (administrador). Ela não instala nem reinicia nada.
- O `cais-update.timer` roda a cada 15 minutos e chama `cais update` como root.
  Em todo tick ele confere a release mais recente e instala assim que encontra
  uma versão nova, sem janela ou intervalo extra.
- `sudo cais update --check` só valida o manifesto e não reinicia o serviço.
- `sudo cais update` testa agora e instala se houver versão nova; `--force`
  continua aceito por compatibilidade.
- Antes da troca, o updater tira snapshot do SQLite e preserva o binário
  anterior. Se o health falhar, restaura binário e banco e registra o resultado.
- `cais update status` e `journalctl -u cais-update` mostram o que aconteceu.
- Detalhes de chave, manifesto e rollback em [`update.md`](update.md).

## Observabilidade

- `/health` é público e devolve status, versão, commit, uptime e alertas de
  disco, sem o espaço livre atual nem caminhos.
- `/api/metrics` exige sessão de administrador e devolve contadores, latência,
  disco do `data_dir` e das raízes, estado do update e alertas.
- Cada requisição tem `x-request-id` e uma linha com rota casada, status e
  duração. Logs ficam em `journalctl -u cais`.
- O log registra `disco_baixo` quando o limite de 1 GiB é atingido e
  `disco_critico` no limite de 256 MiB, sem o espaço livre atual na resposta
  pública. Não há Prometheus/Grafana nesta versão.

## Segurança e limitações

- Use HTTPS no proxy. O cookie `Secure` e o PWA dependem disso.
- O Cais não executa conteúdo de arquivo, não abre shell e não segue symlink
  para fora da raiz.
- O SBOM da release é uma lista de componentes, não um scanner de
  vulnerabilidades.
- O rollback do binário não desfaz uma migração de banco incompatível; releases
  precisam de migração aditiva e backup.
- O APK é gerado localmente na pipeline e anexado à release como
  `cais-android.apk`; sem FCM configurado no projeto Expo, o push imediato fica
  inativo. A atualização automática do app baixa o APK e depende da confirmação
  do instalador do Android.
- O modelo de ameaças completo está em [`threat-model.md`](threat-model.md).

Em Arquivos, na prévia e no Histórico de Transferir, **Baixar** mostra
**Preparando download…** no item desde o toque. A barra fica indeterminada
enquanto o tamanho não é conhecido e passa a exibir o percentual quando
mensurável. Cada arquivo mostra seu próprio progresso e resultado. Em caso de
erro, a ação pode ser usada novamente. No Android, a conclusão indica que o
arquivo foi salvo. Na web, indica que o navegador recebeu o download.

No Android e na web, as filas de Arquivos e Transferir enviam até dois arquivos por vez, com o progresso separado por arquivo. Uma vaga fica disponível assim que o envio correspondente termina.


## Arquivos no dispositivo

No Android, abra **Este celular** em **Início → Armazenamento** ou em
**Arquivos**. Escolha uma pasta no seletor do Android. O Cais mostra as
subpastas quando você as abre e pede nova autorização se perder acesso.

No Windows, **Este computador** lista as unidades acessíveis à conta do
Windows, inclusive unidades removíveis. Abra a pasta de destino no servidor
antes de entrar no armazenamento local. Marque os arquivos locais e toque em
**Enviar**. Os arquivos seguem pela fila de dois envios que já existe em
**Arquivos**. A listagem local fica no dispositivo.

Em **Arquivos**, na prévia ou em **Recebidos**, **Baixar** pede a pasta
(Android) ou o arquivo de destino (Windows) antes de solicitar os bytes. No
Android e Windows, **Baixar selecionados** em **Arquivos** pede uma pasta
para a seleção e grava até dois arquivos por vez. Em **Transferir**, os
recebidos disponíveis são agrupados pelo dia local em que ficaram prontos.
**Baixar todos** pede uma pasta para aquele dia. Cada arquivo mantém seu
progresso e o lote mostra quantos foram gravados. Cancelar para a fila
e preserva os arquivos concluídos. Use a nova tentativa para os pendentes.
Se já existir um arquivo com o mesmo nome, escolha outra pasta ao tentar de
novo. O indicador usa o tamanho da resposta ou
o tamanho conhecido do arquivo e mostra bytes quando o total está ausente.
No Android, a etapa **Salvando** acompanha a cópia na pasta autorizada.
**Compartilhar** mantém sua ação própria.

### Build local do instalador Windows

Em Windows x64 com Rust MSVC, Node 24, Microsoft C++ Build Tools e WebView2,
rode `npm --prefix app ci` e `npm --prefix app run build:windows`. O NSIS
grava o executável em `app/src-tauri/target/release/bundle/nsis/`.
O instalador é por usuário. A janela embarca a interface Expo e conecta à API
Cais pelo endereço informado no login. Use HTTPS para servidores remotos.
O servidor deve incluir o suporte à origem da janela Tauri desta versão.
Se o WebView2 pedir acesso ao servidor na rede local, confirme no próprio
diálogo para conectar.
