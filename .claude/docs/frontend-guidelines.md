# Diretrizes de frontend

Este documento é normativo para `web/`. A identidade vem de uma tela de arquivos densa, com árvore de pastas à esquerda fundida à barra verde, ações no botão direito e modal central de mídia: densidade de ferramenta de trabalho, não de landing page.

## Stack

- React 19 com componentes de função.
- TypeScript strict; sem `any` sem justificativa.
- Vite para desenvolvimento e build.
- Tailwind para estilo; tokens no `@theme` de `src/index.css`.
- Vitest e Testing Library para comportamento.
- Nenhum kit de UI pesado. Componentes locais, pequenos e acessíveis.

## Identidade e layout

- **Dois painéis** são a base: origem e destino, lado a lado no desktop; na tela de arquivos atual, a árvore fica à esquerda e fundida à barra de navegação verde.
- O favicon (`/favicon.svg`) é o logo em todos os lugares possíveis da interface, do acesso ao agente.
- O tema escuro usa os mesmos tokens semânticos do claro; nenhum componente deve fixar cor clara fora da paleta.
- Em telas estreitas, os painéis empilham ou alternam com navegação clara; nunca esprema duas colunas ilegíveis.
- Densidade alta é bem-vinda: linhas compactas, tipografia legível, espaço previsível.
- Use bordas e contraste para separar; evite sombra decorativa, gradiente e efeito de vidro.
- A hierarquia vem de tamanho, peso e cor, não de caixas dentro de caixas.
- Ícones são SVG desenhados no projeto, com `aria-hidden` quando decorativos.
- Nada de emoji como ícone de interface.

## Cores e tipografia

- Cores de estado têm significado fixo: erro, aviso, sucesso e seleção não mudam de papel entre telas.
- Contraste mínimo AA (4.5:1 para texto normal, 3:1 para texto grande e componentes).
- Não use cor como único sinal; acompanhe com texto, ícone ou forma.
- Corpo de texto com no mínimo 16 px; linhas entre 60 e 75 caracteres no conteúdo longo.
- Números de arquivo, tamanho e data usam fonte monoespaçada com algarismos tabulares quando disponível.

## Acessibilidade

- Todo controle é alcançável por teclado e tem foco visível.
- Ordem de tabulação segue a ordem visual.
- Diálogo prende o foco, devolve ao botão que abriu e fecha com Escape.
- Menu móvel expõe `aria-expanded`, `aria-controls` e rótulo claro.
- Imagens informativas têm `alt`; decorativas têm `alt=""`.
- Formulário tem label associado, erro junto do campo e resumo quando necessário.
- Respeite `prefers-reduced-motion`.
- Alvos de toque com pelo menos 44x44 px no mobile.
- Teste em 360 px de largura, teclado e zoom 200%.

## Estado e dados

- Componentes não acessam filesystem nem SQLite. Tudo passa pela API.
- Separe estado do servidor, estado de formulário e estado de interface.
- Não crie store global antes de existir necessidade real; comece por estado local e contexto pequeno.
- Requisição tem loading, erro e vazio desenhados, não só o caminho feliz.
- Nunca guarde token sensível em `localStorage` se cookie `HttpOnly` resolver.
- Não confie em dado do servidor para montar HTML; renderize como texto.

## Formulários e ações destrutivas

- Ação destrutiva explica o efeito, pede confirmação e informa se vai para a lixeira.
- Botão de envio fica desabilitado durante a requisição e não duplica submissão.
- Erro de validação aparece no campo e não apaga o que o usuário digitou.
- Textos de interface em português do Brasil, claros e sem jargão desnecessário.

## Testes

- Teste comportamento observável, não detalhe de implementação.
- Use `getByRole`, `getByLabelText` e texto visível antes de seletor CSS.
- Cubra: renderização principal, erro, vazio e interação crítica da tela.
- Não use snapshot amplo para substituir asserção.
- Teste que depende de tempo ou animação deve controlar o relógio.

## Performance

- Bundle inicial abaixo de 250 kB gzip, salvo justificativa no PR.
- Não importe biblioteca inteira para usar uma função.
- Imagem e fonte são servidas localmente; nada de CDN externo obrigatório.
- Lista grande usa virtualização quando passar de algumas centenas de linhas.
- Evite renderizar o conteúdo inteiro de um diretório se só uma página está visível.
- Texto acima de 2.000 linhas ou 256 KiB abre em leitura simples por janelas de 200 linhas; o editor não monta um textarea com o arquivo inteiro nesse caso. A lista de linhas do editor também renderiza só a faixa visível, com o destaque calculado sobre o texto e recortado por linha.

## PWA e mobile

- PWA vem antes do app Android.
- O shell funciona offline apenas para estado seguro; operação de arquivo exige servidor.
- Service worker não guarda resposta autenticada em cache compartilhado.
- App Android usa Tauri v2 e consome a mesma API; não duplica regra de negócio.

## Revisão de interface

Antes de pedir revisão, confira:

- [ ] 360 px, 768 px e 1440 px sem overflow horizontal.
- [ ] Teclado percorre a tela e o foco é visível.
- [ ] Contraste AA nos textos e estados.
- [ ] Loading, erro e vazio existem.
- [ ] Textos em português e sem promessa não implementada.
- [ ] Nenhum componente de UI pesado entrou sem decisão.
