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
4. O botão **Sair** apaga a sessão no servidor, não só o cookie.

Não existe usuário ou senha padrão. Crie o administrador antes de expor a porta
ao proxy ou à rede.

## Raízes e a tela de arquivos

- Uma **raiz** é uma pasta permitida que o Cais expõe no servidor. A tela
  **Configurações → Pastas permitidas** lista, adiciona, remove e alterna somente
  leitura, com caminho absoluto visível apenas para o administrador. O caminho
  aceita qualquer pasta existente, inclusive `/` para ver o servidor inteiro;
  pastas novas entram com leitura, escrita e exclusão liberadas.
- O TOML continua sendo o bootstrap das raízes na primeira subida; depois que
  a tela de ajustes altera a lista, o SQLite passa a ser a fonte da verdade.
- A tela tem a navegação **Meus arquivos** à esquerda, fundida à barra lateral, e
  a lista de arquivos à direita. As raízes entram abertas na árvore, que
  expande pastas e funciona como destino de arrastar.
- Para abrir uma pasta ou arquivo, dê duplo clique na lista no desktop; no mobile um toque abre. O caminho aparece na trilha e volta clicando em **Arquivos**.
- Raízes `read_only` mostram **somente leitura**; use **Permitir escrita** nos
  ajustes para liberar editar, apagar, mover e enviar.
- **Novo** abre as opções de nova pasta, novo texto, enviar foto/vídeo/arquivo e tirar foto ou vídeo; o campo **Buscar arquivos por nome…** fica no topo do navegador.
- O menu de contexto abre com o botão direito, com `Shift+F10`/tecla Menu ou
  por toque longo no mobile: **Visualizar**, **Editar texto**, **Baixar**,
  **Renomear**, **Mover para…**, **Copiar para…** e **Apagar**.
- Arraste uma linha sobre uma pasta da árvore para mover. Conflito de nome pede
  a política de conflito antes de concluir.
- O menu **Comandos** (`Ctrl+K`) traz ações como nova pasta, novo texto, enviar,
  buscar, mover, copiar e abrir lixeira.
- Atalhos da lista: setas e PageUp/PageDown navegam, `Enter` abre, `Espaço`
  visualiza, `F2` renomeia e `Delete` manda para a lixeira.

## Upload e câmera

- **Novo → Enviar foto, vídeo ou arquivo** abre o seletor e aceita vários de uma vez. O envio é
  em blocos de 4 MiB, com retomada por offset.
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
- PDF é renderizado por `pdf.js` empacotado no build, sem iframe na origem do
  app. O arquivo continua sendo servido como download; o visualizador lê os
  bytes autenticados pelo mesmo cookie.
- Texto e Word (.docx) abrem no editor dentro do modal; o Word preserva o texto e salva um DOCX limpo. **Novo texto** cria um arquivo vazio e já abre a edição. Outros tipos abrem pelo visualizador do sistema no aparelho ou por download no navegador.

## Agente e chat

- A tela **Chat** não pede URL, comando nem token. **Instalar e conectar** baixa
  e inicia o harness no servidor, junto do Cais, já com o MCP do Cais integrado
  para todas as pastas permitidas (leitura e escrita). Nada é instalado nas
  pastas abertas.
- Depois de instalado, o app pede o login do provedor de IA (chave de API ou
  OAuth do harness). O login pode ser reaberto pelo ícone de chave no cabeçalho.
- O mesmo fluxo guarda uma sessão por pasta. Se o harness não estiver instalado
  ou rodando, a tela mostra a instalação em vez de fingir conexão.
- Não há telas separadas de **Agente** nem de **MCP**: as três funções ficam em
  **Chat**.

## Busca

- O campo **Buscar arquivos por nome…** fica no topo do navegador de arquivos;
  `Ctrl+K` também foca o campo. Não há tela separada de busca nem filtros por
  tipo.
- O nome aceita `*`, `?` e `[..]`; sem curinga, procura o trecho no nome.
- A busca lê a pasta ativa e subpastas, com debounce, cancelamento no servidor
  e **Carregar mais** pelo cursor.
- Pastas como `.git`, `node_modules`, `target` e `dist` são ignoradas por
  padrão; a lista é configurável.

## Operações e lixeira

- **Nova pasta**, **Novo texto**, **Renomear**, **Copiar**, **Mover** e
  **Apagar** ficam no menu de contexto e pedem a política de conflito quando faz
  sentido.
- **Apagar** sempre move para a lixeira. A lixeira fica fora das raízes, não é
  navegável e guarda o caminho, o autor e a data de expiração.
- **Restaurar** exige política de conflito e recusa raiz somente leitura.
- **Esvaziar lixeira** apaga de verdade. A limpeza agendada remove itens
  vencidos depois de `trash_retention_days` (30 dias por padrão).
- Cópia entre raízes é cópia real; movimento entre raízes copia e manda a
  origem para a lixeira. Mount point no meio do caminho é recusado.

## App universal (Expo) e PWA

- O front é um único app Expo SDK 58 com Expo Router e React Native Web em
  [`../../app/README.md`](../../app/README.md): o mesmo código roda no
  navegador (PWA) e em Android/iOS. O service worker guarda o shell e mostra
  “Servidor fora do ar” quando a API não responde.
- O app faz login com a mesma conta, registra o aparelho com token Bearer e
  lista os outros aparelhos da conta. No navegador ficam disponíveis arquivos,
  busca, lixeira, editor/visualizador, chat/agente com login e MCP automático,
  configurações (com atualizações) e as abas de envio/recebimento; no celular a
  navegação usa abas inferiores e “Mais”.
- A tela **Transferir** mostra no topo **Enviar** e o nome deste aparelho; o
  envio (escolher arquivos, destino, progresso e histórico) fica à esquerda e
  **Recebidos** à direita no desktop, empilhados no celular. Toque no nome do
  aparelho no topo para renomeá-lo; o novo nome vale para esta conta e aparece
  nos envios.
- No celular, compartilhe um arquivo de qualquer app escolhendo **Cais** ou use
  **Escolher arquivos**; escolha o aparelho de destino. No Android, o envio
  continua em segundo plano com notificação de progresso mesmo fechando o app
  ou removendo dos recentes, e retoma do último bloco confirmado se a rede cair.
- No navegador, **Escolher arquivos** pega o arquivo real e envia em blocos de
  4 MiB para o servidor enquanto a página estiver aberta, com progresso,
  cancelamento e **Tentar** de novo em caso de falha; recarregar a página perde
  o arquivo em memória e pede escolhê-lo outra vez. Erros aparecem na própria
  tela, sem depender de caixa de diálogo do navegador.
- O destinatário recebe pelo servidor Cais; com push (FCM/APNs configurados no
  Expo) e permissão de notificações o aviso chega fechado e o download roda em
  segundo plano; sem push, a aba **Recebidos** sincroniza ao abrir e pela tarefa
  periódica a cada 15 minutos.
- **Recebidos** abre (`File.preview`), compartilha ou salva em `Downloads/Cais`
  no Android 10+. Os blobs no servidor expiram em 72 h por padrão e são apagados
  no `ack`.
- O APK é gerado pelo EAS Build (`android.yml` e job `mobile` do `release.yml`)
  e anexado à release do servidor.

## Atualização

- A interface mostra o estado da última checagem em **Configurações → Atualizações**. Ela não
  instala nem reinicia nada.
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

## Chat com harness

- A tela **Chat** instala ou conecta a um `opencode serve` local em
  `127.0.0.1:4096` sem pedir URL nem token, configura o MCP automaticamente e
  pede o login do provedor (chave de API ou OAuth). O Cais não guarda chave de
  modelo no SQLite; a credencial fica no harness.
- Cada pasta tem uma sessão. O histórico fica no SQLite e pode ser apagado no
  botão **Apagar histórico**, que também remove a sessão no harness.
- O seletor **Modelo do agente** lista os modelos de chat disponíveis para os
  provedores conectados e vale como padrão geral para todas as conversas. A
  escolha persiste no Cais (sem guardar chave de modelo) e é aplicada a sessões
  novas e à próxima mensagem das já abertas; **Automático** volta a deixar o
  Cais escolher um modelo disponível.
- No composer, campo de texto, anexo de imagem, seletor de modelo e **Enviar**
  ficam em uma única linha; as prévias das imagens aparecem logo acima quando
  há anexos. **Enter** envia e **Shift+Enter** quebra linha. O botão de imagem
  anexa até 4 imagens (4 MiB cada e 12 MiB no total), mostra a prévia,
  permite remover antes de enviar e encaminha os anexos junto da mensagem; o
  histórico guarda só os metadados (nome, tipo e tamanho), não a imagem.
- A resposta chega por SSE. Ferramentas e pedidos de permissão aparecem como
  cartões; **Aprovar** vale uma vez, **Sempre** abre uma confirmação de escopo
  da sessão e **Editar** acrescenta uma orientação, sem mudar a ação pedida.
- **Parar** cancela o turno local, libera a reserva e pede interrupção ao
  harness.
- O chat **não** herda o escopo de raízes, `read_only`, globs ou lixeira do
  Cais. As ferramentas nativas do harness rodam com o usuário do harness. Para
  trabalho escopado, use o MCP ou configure o harness para chamar o MCP do Cais
  e desligar shell/arquivo nativos. A interface mostra esse aviso.

## MCP

- O app não tem tela de MCP: o token é criado automaticamente ao instalar o
  agente em **Chat** para todas as pastas permitidas (leitura e escrita).
  Clientes externos ainda podem criar tokens por
  `POST /api/mcp/tokens`; o valor aparece uma única vez e fica guardado como
  hash.
- O token tem nome, raízes, operações (`read`/`write`), globs negados, validade,
  limite de bytes e chamadas por minuto.
- Oito ferramentas: `fs_list`, `fs_stat`, `fs_read`, `fs_search`, `fs_write`,
  `fs_mkdir`, `fs_move` e `fs_delete`. `fs_delete` vai para a lixeira.
- `fs_write` exige `if_match` com o hash de uma leitura completa.
- HTTP usa `POST /mcp` com `Authorization: Bearer`; stdio usa `cais mcp` com
  `CAIS_MCP_TOKEN` ou arquivo `0600`.
- Toda chamada fica auditada com token, ferramenta, raiz, caminho relativo,
  resultado e duração. Revogar vale na próxima chamada; no stdio, na próxima
  mensagem.
- Detalhes de escopo, globs e prompt injection em [`ai-layer.md`](ai-layer.md).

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
- O chat externo não é uma sandbox do Cais; trate o host do harness como parte
  da superfície de confiança.
- `fs_write` do MCP não guarda a versão anterior na lixeira; use `if_match` e
  mantenha backup.
- Hardlink com mais de um link é recusado no MCP.
- O SBOM da release é uma lista de componentes, não um scanner de
  vulnerabilidades.
- O rollback do binário não desfaz uma migração de banco incompatível; releases
  precisam de migração aditiva e backup.
- O APK é anexado à release quando o EAS com `EXPO_TOKEN` está disponível; sem
  FCM configurado no projeto Expo, o push imediato fica inativo.
- O modelo de ameaças completo está em [`threat-model.md`](threat-model.md).
