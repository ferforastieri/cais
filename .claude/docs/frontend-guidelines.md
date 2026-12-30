# Diretrizes de frontend

Este documento é normativo para `app/`. A identidade vem de uma tela de arquivos
densa: árvore de pastas e navegação, ações por item e modal central de mídia.
Densidade de ferramenta de trabalho, não de landing page.

## Stack

- **Expo SDK 58** com **Expo Router** e **React Native Web**: o mesmo código
  gera web (PWA), Android e iOS.
- React 19 e TypeScript strict; sem `any` sem justificativa.
- Estilos com `StyleSheet` de React Native e tokens semânticos em
  `app/src/theme.ts` (claro/escuro via `ThemeProvider`). Sem Tailwind/Vite.
- Ícones com `@expo/vector-icons` (Ionicons, pacote atualizado); sem SVG inline no web.
- `expo/fetch` para HTTP.
- `expo-file-system`, `expo-document-picker`, `expo-image-picker`,
  `expo-image`, `expo-video`, `expo-audio`, `expo-sharing`, `expo-clipboard`,
  `expo-secure-store`, `expo-notifications`, `expo-background-task` e
  `expo-task-manager`.
- Módulo local `app/modules/cais-transfer` (Kotlin) para envio em
  `ForegroundService` no Android.
- Playwright para o smoke e2e do build web (`scripts/e2e.mjs`).

## Identidade e layout

- **Responsivo por largura:** a partir de ~1000 px a navegação principal
  (**Início**, **Arquivos**, **Transferir**) fica integrada ao header, com a
  marca (que também volta ao início) e o usuário atual; **Perfil** fica no
  avatar com iniciais no topo. No desktop o header é compacto (64 px de altura,
  card de navegação com 36 px e abas de 32 px, marca e avatar reduzidos) e
  mantém a busca no topo; no celular a lupa do topo também continua disponível.
  A barra lateral esquerda mostra a
  árvore de pastas e arquivos em **Arquivos** e em **Transferir**, mas não em
  **Início**, sem campo de filtro. Abaixo disso usa as mesmas 3 abas
  inferiores (**Início**, **Arquivos**, **Transferir**), sem a antiga aba
  **Mais**, e o mesmo avatar no topo.
- **Biblioteca única de controles:** input, senha, busca, botão, ícone, select
  e date picker vivem em `components/ui.tsx` e usam exatamente a altura e o
  raio do card de navegação do desktop (`control` em `theme.ts`: 36 px de
  altura e raio 18), inclusive as variantes compactas, no desktop e no celular.
  Ícones de 36 px, listas de opção e itens de menu também seguem a mesma
  medida. Telas não recriam inputs ou botões crus.
- As telas não repetem título nem subtítulo no conteúdo: a navegação principal
  já indica a seção. Os controles de cada tela ficam em barras compactas no
  topo do conteúdo. Todas usam a mesma margem de conteúdo (16 px nas laterais
  e no topo; no desktop, a mesma margem externa de 26 px do shell, inclusive
  em **Início**, sem bloco centralizado de largura máxima), e ícones ficam
  soltos, sem fundo quadrado decorativo.
- **Início (home):** tela separada da aba **Arquivos**, com dois cards
  independentes: **Favoritos** e **Armazenamento**, nos títulos e no mesmo
  estilo alinhados no topo; no desktop ficam lado a lado com a mesma altura e
  margem lateral das demais telas (26 px), e no celular ficam empilhados. A
  Início não tem **Lixeira**, não repete **Envio em andamento** nem a mini aba
  **Arquivos**, e o endpoint `/api/recent` e a lista de recentes continuam
  removidos. **Favoritos** lista os arquivos e pastas marcados no menu de
  contexto de **Arquivos** (**Favoritar** / **Remover dos favoritos**), salvos
  localmente neste aparelho (`cais.favorites.v1`): abrir uma pasta leva para
  **Arquivos** naquela pasta, abrir um arquivo mostra a prévia, e a estrela
  remove o item; sem favoritos mostra o estado vazio com **Abrir Arquivos**.
  **Armazenamento** lista cada raiz permitida com uso do disco (percentual
  usado, livre e total) fornecido por `GET /api/storage` (sessão autenticada,
  sem caminho absoluto); clicar numa raiz abre **Arquivos** nela, e o card tem
  **Atualizar** e estados de carregando, vazio e erro com **Tentar novamente**.
  A lupa no topo abre um campo inline animado para a esquerda já em foco ao
  lado do ícone, sem modal e sem trocar a tela ou a aba ativa, mantendo a logo
  visível no celular e o bloco do usuário no desktop, com os resultados em um
  painel flutuante colado abaixo do campo de busca (com a mesma largura do
  campo no desktop); abrir um resultado leva para **Arquivos**.
- **Navegador de Arquivos:** não tem busca local; usa a lupa do topo (campo
  inline com painel flutuante de resultados) e não tem filtros por tipo nem
  campo **Filtrar arquivos** na barra lateral ou em **Meus arquivos**. O botão
  **Novo** unifica pasta, texto, foto, vídeo e arquivos.
  Um clique no desktop (e um toque no celular) abre a pasta ou a prévia do
  arquivo, sem duplo clique. O menu de contexto de botão direito ou toque longo
  abre ancorado no ponto do clique/toque, usa a altura real medida e é limitado
  para caber dentro da tela com margem segura.
  Ordenação, direção e modo de visualização (lista/grade) ficam salvos
  localmente e se mantêm ao navegar, trocar de aba e reabrir o app. A listagem
  usa páginas de 100 itens do servidor, com
  ordenação feita no backend e **Carregar mais** pelo cursor, também disparado
  ao chegar perto do fim. No celular, o seletor de pasta, **Novo**,
  **Selecionar**, lixeira, o botão único que alterna lista/grade e o botão
  **Ordenar** (modal com Nome, Modificado, Tamanho e direção) cabem numa única
  linha sem rolagem lateral nem corte. A **Lixeira** fica dentro de Arquivos,
  aberta pelo botão de lixeira da barra de ferramentas, com retorno para a
  lista; a tela tem linhas simples com um único botão **Restaurar** por linha
  (política `refuse`, sem Select de conflito por item) e **Esvaziar tudo** com
  confirmação. No celular, o seletor de pasta **Meus arquivos** mostra a árvore
  de raízes e pastas com altura útil, sem painel vazio. **Mover para…** abre um
  navegador de pastas (sem campo de destino), e **Copiar/Colar** funciona pelo
  menu, botão no desktop e atalhos `Ctrl/Cmd+C`/`Ctrl/Cmd+V`, inclusive com
  vários itens no clipe interno. **Favoritar** e **Remover dos favoritos** ficam
  no mesmo menu de contexto e alimentam o card **Favoritos** da Início.
  Extrair ZIP fica no menu de arquivos `.zip`.
- **Seleção múltipla em Arquivos:** o botão **Selecionar** na barra (e a ação
  **Selecionar** no menu de contexto) entra num modo com caixas de seleção
  arredondadas no padrão do projeto (22 px, raio 6, a mesma do login) na lista e
  na grade, **Selecionar todos** na própria barra de seleção ao lado do
  contador (sempre visível, sem sumir ao rolar), **Cancelar seleção** e uma
  barra compacta de ações em lote: **Favoritar**/**Remover dos favoritos**,
  **Mover selecionados** (navegador de pastas e política de conflito),
  **Copiar selecionados** e **Apagar selecionados** (confirmação e lixeira).
  No desktop, **Selecionar todos** mostra o checkbox e o rótulo visível
  `Selecionar todos`; no celular, mostra só o checkbox (36 px de altura, mesma
  medida dos outros controles), com rótulo acessível `Selecionar todos (N)` e
  estado marcado, sem texto visível. Tocar/clicar num item alterna a seleção sem
  abrir a prévia; falhas parciais são informadas e mantêm os itens falhos
  selecionados. `Esc` sai da seleção ou do menu e `Delete` apaga a seleção
  ativa.
- **Prévia e miniaturas:** imagem, vídeo e demais arquivos abrem no modal
  central com **Baixar** e **Compartilhar** separados, ao lado do **Fechar**,
  no cabeçalho; não há rodapé repetindo esses botões (o rodapé só aparece para
  decidir sobre alterações não salvas). **Baixar** salva no destino público do
  aparelho (Downloads/Cais no Android, download do
  navegador no web) e **Compartilhar** abre a folha/Web Share API com o próprio
  fluxo de erro, permissão e cancelamento; o cache sozinho não conta como
  arquivo salvo. No iOS, a prévia oferece **Compartilhar**. Listas e grades usam miniaturas WebP sem perda servidas por
  `/api/roots/{root}/thumbnail` para imagens e ícones por tipo para o resto; a
  prévia e o download continuam servindo os bytes originais sem compressão.
- **Transferir** tem apenas duas partes: **Envio em andamento** e
  **Histórico**. O nome e a edição do aparelho ficam somente em **Perfil**;
  Transferir não mostra **Este aparelho** nem o lápis. No desktop, a tela
  mostra a mesma barra lateral de arquivos, com arquivos arrastáveis para a
  transferência. O envio fica no cartão **Envio em andamento** (conta de
  destino, progresso, lista de arquivos e **Novo envio**). O cartão
  **Histórico** une os envios recentes, o histórico do servidor e os
  **Recebidos** numa lista única, sem seções separadas, com **Baixar** e
  **Compartilhar** separados (e **Abrir** no app nativo) nos recebidos e
  **Tentar** nos envios que falharam. A sincronização de recebidos busca só
  metadados e nunca baixa bytes em lote; o arquivo só é baixado ao tocar em
  **Baixar**, **Abrir** ou **Compartilhar**. As ações ficam numa linha própria
  com quebra e sem margem fixa, para nomes longos e larguras estreitas não
  sobreporem nem cortarem controles. Erros de sincronização, atualização do
  histórico, envios falhos e transferências expiradas aparecem visíveis no
  próprio cartão. No desktop as duas partes ficam lado a lado, sem divisória e
  o cartão **Histórico** usa linhas, ícones e espaçamentos um pouco mais
  compactos; no celular ficam empilhadas com o tamanho atual. O destino é
  escolhido por conta num select padronizado (incluindo a própria conta), sem
  exigir administrador; todos os aparelhos ativos da conta destinatária,
  inclusive os que entrarem depois, recebem o arquivo até cancelar ou expirar.
- **Aparência:** o tema é sempre claro, sem botão de paleta no header, sem
  modal de tema e sem animação de luz. Em **Perfil → Aparência** fica **Imagem
  de fundo**: escolha uma imagem local do aparelho com prévia ou volte ao padrão
  Nuvem; a preferência fica salva localmente neste aparelho (data URL
  compactada até 1600 px no navegador; arquivo em `Paths.document/wallpaper` no
  app) e vale para o login e para as telas, com fallback para o padrão se a
  imagem falhar. A barra inferior do celular não tem divisória superior, usa
  espaçamento compacto e tem 3 abas (**Início**, **Arquivos**, **Transferir**);
  **Perfil** fica no avatar com as iniciais da pessoa no topo (desktop e
  celular), no lugar do antigo botão de sair.
  O conteúdo e os modais usam `KeyboardAvoidingView` para o teclado não cobrir
  os campos. Em todas as abas móveis, a distância do conteúdo ao topo é igual à
  distância ao footer e o conteúdo rolável fica clipado com cantos arredondados
  também durante o scroll. No Android, o botão físico de voltar fecha primeiro
  a busca do topo, sai da Lixeira, sobe um nível em pastas e volta para
  **Início** nas demais abas; só sai do app em **Início** sem nada aberto.
  Não use `flex: 1` em filhos de colunas com altura automática no mobile
  (ex.: os cards de Início e `userTop` em Usuários): no Yoga/Android a altura
  colapsa e o conteúdo some; aplique `flex: 1` só nas variantes desktop quando
  o contêiner vira linha.
- **Perfil** concentra a conta, o nome do aparelho editável, **Aparência**
  (imagem de fundo) e, para o administrador, **Usuários** (criar, excluir,
  alterar senha), **Pastas permitidas** (sem opção de somente leitura),
  **Atualizações** (apenas a versão atual) e **Cloudflare Access → Token de
  serviço** (só configurar, testar ou remover no app nativo, sem explicações;
  no navegador a seção não aparece). No desktop e no celular, os cards de
  **Perfil** e de **Cloudflare Access** seguem o mesmo alinhamento compacto:
  informação e status à esquerda (no Perfil, avatar, nome, papel e
  **Aparelho · nome**; no Cloudflare, título e status) e ações apenas com
  ícones alinhados à direita na mesma linha do cabeçalho, com rótulos
  acessíveis (no Perfil, **Renomear** e **Sair**; no Cloudflare, **Testar**,
  **Trocar/Configurar token** e **Remover**). No celular o avatar fica menor e
  o nome do aparelho trunca em uma linha, sem botões rotulados abaixo do
  conteúdo. O card de **Notificações** saiu do
  Perfil: no app nativo, enquanto o aparelho não tiver notificação ativa, um
  modal não dispensável pede a ativação com a ação **Ativar notificações** (e
  abre as configurações do sistema quando a permissão foi negada de vez). O
  botão **Sair** fica junto ao card de perfil; a seção **Este aparelho** saiu
  do Perfil. Contas novas são comuns e um mesmo usuário pode ficar ativo em
  vários aparelhos ao mesmo tempo. Sem parágrafos explicativos nem cartão de
  apresentação no fim da tela.
- **Ícone Android:** o foreground adaptativo usa o emblema de ondas ocupando
  cerca de 50% da largura do canvas de 108 dp, centralizado, para não encostar
  na máscara circular; os ícones legados e o `icon.png` seguem o mesmo recuo.
- Identidade **Nuvem**: logo de ondas brancas (`app/assets/splash-logo.png`);
  ícones e `favicon.svg` em azul `#1668c9`; fundo fotográfico local leve
  (`app/assets/nuvem.jpg`, 720×429, cerca de 70 KB) no login e atrás do shell,
  com scrim escuro para manter o contraste. Os painéis são claros,
  translúcidos e flutuantes, com cantos amplos (`radii.lg = 24` e controles com
  raio 18 e 36 px de altura, como o card de navegação), acento azul original
  (`#1668c9`) e fonte **Sora**. O splash usa
  `#eef4fb`; o app tem apenas o tema claro (`AppColors` em `lightColors`), sem
  paleta escura nem troca automática pelo sistema. Só a navegação e o texto
  sobre a foto usam branco.
- Densidade alta é bem-vinda; os controles padronizados têm 36 px de altura
  (a mesma medida do card de navegação do desktop) e alvos menores ganham
  `hitSlop` quando necessário.
- Use bordas e contraste para separar. O painel translúcido da identidade Nuvem
  é permitido; evite sombra decorativa, gradiente pesado e blur caro.
- A hierarquia vem de tamanho, peso e cor, não de caixas dentro de caixas.
- Nada de emoji como ícone de interface.
- Não use “arraste para mover” como instrução universal: o menu do arquivo tem
  **Mover para…** (navegador de pastas), **Copiar** e **Colar** em todas as
  plataformas; **Extrair ZIP** aparece para arquivos `.zip`.

## Cores e tipografia

- Cores de estado têm significado fixo: erro, aviso, sucesso e seleção não
  mudam de papel entre telas.
- Contraste mínimo AA (4.5:1 para texto normal, 3:1 para texto grande e
  componentes).
- Não use cor como único sinal; acompanhe com texto, ícone ou forma.
- Nomes de arquivo, tamanhos, hashes e conteúdo de código usam fonte
  monoespaçada.

## Acessibilidade

- Todo controle é alcançável por teclado no web e tem foco visível.
- Diálogos fecham com Escape e têm título claro; botões só de ícone têm
  `accessibilityLabel`.
- Selects, abas e menus expõem rótulos claros e estado selecionado.
- Imagens informativas têm descrição; decorativas ficam sem ruído.
- Formulários têm rótulo, erro junto do campo e mensagem clara em português.
- Respeite `prefers-reduced-motion`.
- Teste em 360 px, 768 px e 1440 px; no web use setas/Enter/F2/Delete na lista
  de arquivos e `Ctrl/Cmd+K` no editor para a busca interna do arquivo.

## Estado e dados

- Componentes não acessam filesystem do servidor nem SQLite; tudo passa pela
  API com token Bearer (`app/src/api.ts`).
- Separe estado do servidor, de formulário e de interface.
- Requisições têm loading, erro e vazio desenhados, não só o caminho feliz.
- No aparelho o token fica no SecureStore; no web fica no `localStorage` do
  próprio Cais, protegido pela CSP `script-src 'self'`. Não use HTML cru com
  dado do servidor.
- Uploads de arquivos usam `UploadSource` (Blob em blocos de 4 MiB): no web
  `File.slice`, no aparelho `FileHandle.readBytes`.
- Transferências entre contas usam o outbox persistido (`modules/cais-transfer`
  no Android; fallback JS em outras plataformas) e o relay do servidor, com
  cache de recebidos e fila separados por servidor e conta para não vazar entre
  sessões trocadas. No
  navegador o `File`/`Blob` fica em memória enquanto a página está aberta e os
  blocos sobem pelo mesmo contrato `Upload-Offset`, com progresso, cancelamento
  e retentativa; recarregar a página exige escolher o arquivo de novo.

## Formulários e ações destrutivas

- Ação destrutiva explica o efeito, pede confirmação e informa se vai para a
  lixeira.
- Botão de envio fica desabilitado durante a requisição e não duplica submissão.
- Erro de validação aparece no campo e não apaga o que o usuário digitou.
- Textos de interface em português do Brasil, claros e sem jargão desnecessário.

## PWA e mobile

- O build web é `expo export --platform web`; `scripts/patch-web-html.mjs`
  adiciona manifest/meta e `scripts/build-sw.mjs` gera o service worker.
- O shell funciona offline apenas para estado seguro; operação de arquivo exige
  servidor. O service worker não guarda `/api/`, `/health`, `/version` nem
  `sw.js`, e só precacheia caminhos conhecidos do build. Uma versão nova do
  worker entra sozinha (`skipWaiting` + reload único no `controllerchange`),
  sem botão nem aviso de recarregar. O app não mostra convite de instalação do
  PWA; `PwaStatus` fica só com o aviso de servidor fora do ar.
- Todo aviso transitório — ações, erros, atualização automática do servidor e
  andamento/erro da atualização Android — usa o mesmo toast global `Toast`: a
  pill pequena de 1–2 linhas, sem faixa, sobreposta no rodapé (nunca um aviso
  em fluxo que empurra a tela para baixo). No Android, o app baixa o
  `cais-android.apk` mais novo da release no GitHub, pede a permissão de
  instalar apps desconhecidos e abre o instalador do sistema.
- **Vídeo no web:** com o service worker controlando a página e o servidor na
  mesma origem, o player pede `/__cais_video/<id>`; o worker consulta a aba por
  `MessageChannel` para receber o caminho e o header `Authorization` do preview
  aberto, repassa o header `Range` e transmite a resposta do servidor. O token
  nunca entra na URL, no cache nem no storage do worker, e ao fechar o preview a
  aba manda `STOP_VIDEO` para abortar as respostas ativas. O worker aplica
  contrapressão ao stream para o servidor parar quando o player para de ler.
- Sem service worker (HTTP legado, worker bloqueado ou servidor em outra
  origem), o web baixa o vídeo autenticado como blob até 64 MiB e oferece
  **Baixar**; acima disso mostra aviso antes de iniciar o download.
- **Vídeo no app:** `expo-video` com `contentType: 'progressive'` e header
  `Authorization`; no Android, buffer mínimo de 0,75 s para iniciar, alvo de
  15 s à frente e teto de 32 MiB. Playback usa `Range` do servidor e não baixa o
  arquivo inteiro antes do primeiro quadro.
- Falha do player, falha do servidor ou demora acima de 15 s para o primeiro
  quadro mostram mensagem em português e o botão **Tentar novamente**, que
  recria o player e o pedido de vídeo.
- O app Expo consome a mesma API com token de aparelho; não duplica regra de
  negócio de arquivos.
- **Sem compressão de arquivos:** upload, transferência entre contas,
  download e prévia preservam os bytes originais; a câmera usa a qualidade
  máxima e o servidor não aplica compressão HTTP em `/raw` (Range e
  `Content-Length` continuam idênticos). Miniaturas são só para listas e
  grades, sem perda, e nunca substituem o original na prévia.
- **Paginação e memória:** listagens usam cursor no backend e
  páginas pequenas; o app não busca a árvore inteira para a home, não faz
  polling de listagem em segundo plano e limita o cache de miniaturas e de
  snapshots no servidor.
- Arquivos específicos de plataforma (`.web.ts`, `.native.ts`, `EmbedFrame`)
  ficam restritos ao necessário (download, mídia PDF, leitura de upload).

## Revisão de interface

Antes de pedir revisão, confira:

- [ ] 360 px, 768 px e 1440 px sem overflow horizontal.
- [ ] Teclado percorre a tela e o foco é visível no web.
- [ ] Contraste AA nos textos e estados.
- [ ] Loading, erro e vazio existem.
- [ ] Textos em português e sem promessa não implementada.
- [ ] Nenhum kit de UI pesado entrou sem decisão.
