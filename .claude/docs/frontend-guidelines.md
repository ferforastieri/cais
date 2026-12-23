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
  (**Arquivos**, **Transferir**, **Perfil**) fica integrada ao header, com a
  marca e o usuário atual; a barra lateral esquerda mostra a árvore de pastas e
  arquivos em **Arquivos** e **Transferir**. Abaixo disso usa abas inferiores
  (**Arquivos**, **Transferir**, **Perfil**), sem a antiga aba **Mais**.
- **Biblioteca única de controles:** input, senha, busca, botão, ícone, select
  e date picker vivem em `components/ui.tsx` e usam a mesma altura (44 px) e
  raio (`control` em `theme.ts`). Telas não recriam inputs ou botões crus.
- As telas não repetem título nem subtítulo no conteúdo: a navegação principal
  já indica a seção. Os controles de cada tela ficam em barras compactas no
  topo do conteúdo. Todas usam a mesma margem de conteúdo (16 px nas laterais
  e no topo), e ícones ficam soltos, sem fundo quadrado decorativo.
- **Arquivos** concentra a busca no próprio navegador (campo no topo), sem
  tela separada nem filtros por tipo; o botão **Novo** unifica pasta, texto,
  foto, vídeo e arquivos. A **Lixeira** fica dentro de Arquivos, aberta pelo
  botão **Lixeira** da barra de ferramentas, com retorno para a lista.
- **Transferir** mostra o nome deste aparelho editável no topo da tela (o
  lápis abre o modal) e, no desktop, a mesma barra lateral de
  arquivos, com arquivos arrastáveis para a transferência. O envio e
  **Recebidos** ficam lado a lado no desktop sem divisória e empilhados no
  celular. O destino é escolhido por aparelho num select padronizado; um mesmo
  usuário pode ter vários aparelhos ativos.
- **Perfil** concentra a conta, o nome do aparelho, tema, notificações, sair e,
  para o administrador, **Usuários** (criar, excluir, alterar senha), **Pastas
  permitidas** e **Atualizações**. Contas novas são comuns e um mesmo usuário
  pode ficar ativo em vários aparelhos ao mesmo tempo.
- O logo é autoral (`app/assets/icon.png` / `favicon.svg`); o splash e o tema
  usam o azul-marinho `#081221` e a fonte de interface é **Sora**.
- Tema escuro e claro usam os mesmos tokens semânticos (`AppColors`); nenhum
  componente fixa cor fora da paleta.
- Densidade alta é bem-vinda, com alvos de toque de pelo menos 40–44 px.
- Use bordas e contraste para separar; evite sombra decorativa, gradiente e
  efeito de vidro.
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
