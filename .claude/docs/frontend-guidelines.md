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
  (**Início**, **Arquivos**, **Transferir**, **Perfil**) fica integrada ao
  header, com a marca (que também volta ao início) e o usuário atual; a barra
  lateral esquerda mostra a árvore de pastas e arquivos em **Arquivos** e em
  **Transferir**, mas não em **Início**. Abaixo disso usa as mesmas abas
  inferiores (**Início**, **Arquivos**, **Transferir**, **Perfil**), sem a
  antiga aba **Mais**.
- **Biblioteca única de controles:** input, senha, busca, botão, ícone, select
  e date picker vivem em `components/ui.tsx` e usam a mesma altura (44 px) e
  raio (`control` em `theme.ts`). Telas não recriam inputs ou botões crus.
- As telas não repetem título nem subtítulo no conteúdo: a navegação principal
  já indica a seção. Os controles de cada tela ficam em barras compactas no
  topo do conteúdo. Todas usam a mesma margem de conteúdo (16 px nas laterais
  e no topo), e ícones ficam soltos, sem fundo quadrado decorativo.
- **Início (home):** tela separada da aba **Arquivos**, com os títulos **Envio
  em andamento** e **Arquivos recentes** no mesmo estilo e alinhados no topo;
  o cartão de envio (destino, progresso, arquivos e **Novo envio**) fica sob o
  próprio título, sem repeti-lo dentro, e a grade de recentes dos arquivos
  modificados mais recentemente nas raízes fica em duas colunas, centralizada
  no desktop e alinhada ao bloco de envio; os cartões de mídia abrem a prévia e
  há atualização manual. **Todos os arquivos** leva ao navegador completo; a
  lupa no topo abre um campo de busca inline já em foco, sem modal e sem trocar
  a aba ativa, e abrir um resultado leva para **Arquivos**.
- **Navegador de Arquivos:** concentra a busca no próprio navegador (campo no
  topo), sem tela separada nem filtros por tipo; o botão **Novo** unifica
  pasta, texto, foto, vídeo e arquivos. No celular, **Novo**, lixeira, o botão
  único que alterna lista/grade e o seletor **Ordenar** (modal com Nome,
  Modificado, Tamanho e direção) cabem numa linha sem rolagem lateral nem
  corte. A **Lixeira** fica dentro de Arquivos, aberta pelo botão de lixeira da
  barra de ferramentas, com retorno para a lista. No celular, o seletor de
  pasta **Meus arquivos** mostra a árvore de raízes e pastas com altura útil,
  sem painel vazio.
- **Prévia:** imagem, vídeo e demais arquivos abrem no modal central com o
  **Baixar** ao lado do **Fechar** no cabeçalho; não há rodapé repetindo esses
  botões (o rodapé só aparece para decidir sobre alterações não salvas).
- **Transferir** tem apenas duas partes: **Envio em andamento** e
  **Histórico**. **Este aparelho** fica com o lápis de alterar dentro do
  cartão de envio (o lápis abre o modal) e, no desktop, a tela mostra a mesma
  barra lateral de arquivos, com arquivos arrastáveis para a transferência. O
  envio fica no cartão **Envio em andamento** (aparelho de destino, progresso,
  lista de arquivos e **Novo envio**). O cartão **Histórico** une os envios
  recentes, o histórico do servidor e os **Recebidos** numa lista única, sem
  seções separadas, com ações de abrir/compartilhar/baixar nos recebidos e
  **Tentar** nos envios que falharam. Erros de sincronização, atualização do
  histórico, envios falhos e transferências expiradas aparecem visíveis no
  próprio cartão. No desktop as duas partes ficam lado a lado, sem divisória;
  no celular ficam empilhadas. O destino é escolhido por aparelho num select
  padronizado; um mesmo usuário pode ter vários aparelhos ativos.
- **Aparência** fica no header, no botão de paleta ao lado esquerdo da lupa
  no topo (desktop e celular), fora do **Perfil**. A janela tem a seção
  **Tema** com uma linha própria (lâmpada, modo atual **Claro**/**Escuro** e
  interruptor), sem card de opções: ao tocar, uma animação de luz de tela
  inteira parte do ponto clicado, apaga a tela, troca o tema e acende de
  volta, sem desenhar várias luzes. Também tem **Imagem de fundo**: escolha
  uma imagem local do aparelho com
  prévia ou volte ao padrão Nuvem; a preferência fica salva localmente neste
  aparelho (data URL compactada até 1600 px no navegador; arquivo em
  `Paths.document/wallpaper` no app) e vale para o login e para as telas, com
  fallback para o padrão se a imagem falhar.
- **Perfil** concentra a conta, o nome do aparelho editável, notificações
  (apenas status e **Ativar notificações**, sem textos informativos), sair e,
  para o administrador, **Usuários** (criar, excluir, alterar senha),
  **Pastas permitidas** e **Atualizações**. Contas novas são comuns e um mesmo
  usuário pode ficar ativo em vários aparelhos ao mesmo tempo. Sem parágrafos
  explicativos nem cartão de apresentação no fim da tela.
- **Ícone Android:** o foreground adaptativo usa o emblema de ondas ocupando
  cerca de 50% da largura do canvas de 108 dp, centralizado, para não encostar
  na máscara circular; os ícones legados e o `icon.png` seguem o mesmo recuo.
- Identidade **Nuvem**: logo de ondas brancas (`app/assets/splash-logo.png`);
  ícones e `favicon.svg` em azul `#1668c9`; fundo fotográfico local leve
  (`app/assets/nuvem.jpg`, 720×429, cerca de 70 KB) no login e atrás do shell,
  com scrim escuro para manter o contraste. Os painéis são claros,
  translúcidos e flutuantes, com cantos amplos (`radii.lg = 24` e controles com
  raio 22), acento azul original (`#1668c9` no claro, `#6bb5ff` no escuro) e
  fonte **Sora**. Splash e tema escuro usam `#081221`.
- Tema escuro e claro usam os mesmos tokens semânticos (`AppColors`); só a
  navegação e o texto sobre a foto usam branco e o azul da marca fixo
  (`#1668c9`).
- Densidade alta é bem-vinda, com alvos de toque de pelo menos 40–44 px.
- Use bordas e contraste para separar. O painel translúcido da identidade Nuvem
  é permitido; evite sombra decorativa, gradiente pesado e blur caro.
- A hierarquia vem de tamanho, peso e cor, não de caixas dentro de caixas.
- Nada de emoji como ícone de interface.
- Não use “arraste para mover” como instrução universal: o menu do arquivo tem
  **Mover para…** e **Copiar para…** em todas as plataformas.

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
- Transferências entre aparelhos usam o outbox persistido (`modules/cais-transfer`
  no Android; fallback JS em outras plataformas) e o relay do servidor. No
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
  `sw.js`, e só precacheia caminhos conhecidos do build.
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
