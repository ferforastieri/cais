# Camada de IA

Este documento é normativo para o endpoint MCP e para o chat do `cais`. A porta
MCP entrou na issue #12 e o chat com harness externo na #13. São caminhos
diferentes: o MCP passa pelo serviço de arquivos do Cais; o chat fala com um
harness externo, cujas ferramentas nativas não passam por esse serviço.

## Arquitetura

```mermaid
flowchart LR
    C[Chat no navegador] --> A[API cais]
    A -->|HTTP| H[opencode serve]
    M[Cliente MCP] -->|token de escopo| A
    A --> T[Ferramentas: listar, ler, mover, lixeira]
    T --> S[Serviço de arquivos com canonicalização]
    H -.->|MCP opcional, se o operador configurar| A
    H -->|ferramentas nativas fora do escopo do Cais| F[Filesystem do host]
```

Dois caminhos, regras diferentes:

1. **MCP**: clientes externos, incluindo um harness configurado pelo operador,
   chamam ferramentas do Cais com token de escopo. Só esse caminho aplica raiz,
   `read_only`, globs negados e lixeira.
2. **Chat**: o usuário conversa com um harness externo. O Cais entrega a pasta
   da sessão, mas não intercepta as ferramentas nativas do harness. Elas podem
   ler e escrever o filesystem com o usuário de SO do harness.

O chat **não** tem o escopo do Cais por padrão. Para trabalho com arquivos
escopado, o operador deve configurar o harness para usar o endpoint MCP do Cais
e desabilitar shell e ferramentas de arquivo nativas, ou rodar o harness em
container/usuário de SO restrito à pasta. A interface avisa que o chat é externo
enquanto essa configuração não for feita.

## Limites de confiança

- O app **nunca** guarda chave de modelo, endpoint de provedor ou credencial do harness.
- O harness `opencode serve` (linha v2, pacote `@opencode/cli`) é um processo separado. O Cais fala com ele por HTTP com Basic Auth local e não assume que ele esteja disponível.
- Token MCP é do Cais, não do modelo. Ele tem raiz, operações permitidas e validade.
- Conteúdo de arquivo é entrada não confiável. Um README pode conter instrução maliciosa; o agente não obedece a conteúdo, obedece ao usuário e às regras do servidor.
- No MCP, o modelo recebe caminho relativo, nunca absoluto. O chat ainda envia ao harness o diretório absoluto da pasta (`location.directory`); isso é um vazamento de topologia assumido e documentado.

## Ferramentas MCP

| Ferramenta | Operação | Escopo mínimo |
| --- | --- | --- |
| `fs_list` | Lista diretório com cursor. | leitura na raiz |
| `fs_stat` | Metadados de arquivo ou pasta. | leitura na raiz |
| `fs_read` | Lê texto por faixa; binário não despeja conteúdo. | leitura na raiz |
| `fs_search` | Busca por nome ou conteúdo. | leitura na raiz |
| `fs_write` | Grava arquivo existente com `if_match`. | escrita na raiz |
| `fs_mkdir` | Cria pasta sem sobrescrever. | escrita na raiz |
| `fs_move` | Move ou renomeia, recusando conflito por padrão. | escrita nas duas raízes |
| `fs_delete` | Move para a lixeira; nunca apaga direto. | escrita na raiz |

Ferramentas são nomes estáveis e documentadas. Toda chamada retorna resultado
estruturado com erro tipado, nunca stack trace. A resposta é compacta:
`fs_list` e `fs_search` trazem `next_cursor` e `has_more`; `fs_read` traz
`truncated` e `has_more`; arquivo binário volta com metadados e sem conteúdo.
`fs_write` exige o hash `sha256:...` de uma leitura completa no `if_match`.

## Transporte

- **HTTP:** `POST /mcp` com `Authorization: Bearer <token>`. O corpo é JSON-RPC
  2.0, uma mensagem ou um lote; notificações recebem 202. `initialize`, `ping`,
  `tools/list` e `tools/call` são aceitos. `GET /mcp` responde 405; não há SSE
  nesta versão.
- **stdio:** `cais mcp` lê uma mensagem JSON-RPC por linha e responde na mesma
  linha. O token vem de `CAIS_MCP_TOKEN` ou de `--token-file` (0600). É o modo
  para o harness no mesmo host, sem abrir porta de rede.

Exemplo HTTP:

```bash
curl -sS http://127.0.0.1:8787/mcp \
  -H "Authorization: Bearer $CAIS_MCP_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"fs_list","arguments":{"root":"dados","path":""}}}'
```

O resultado vem em `result.structuredContent` e também como texto JSON em
`result.content[0].text`; erro de ferramenta vem com `isError: true`. Token
ausente, revogado ou expirado responde 401. Acima da taxa, a chamada vira erro
`taxa_excedida` e fica auditada.

## Autenticação e autorização

- Token MCP é criado por `POST /api/mcp/tokens` (o app não tem tela de MCP;
  a instalação do agente em **Chat** cria o token automaticamente com todas as
  pastas permitidas e leitura+escrita), exibido uma única vez e guardado como
  SHA-256. O valor em
  claro nunca volta na listagem.
- Token tem nome, raízes, operações (`read`/`write`), globs negados, validade,
  limite de bytes e taxa por minuto.
- Revogação é imediata: o próximo `authenticate` recusa. Token expirado também
  é recusado com o mesmo 401, sem dizer qual dos dois motivos.
- Escopo de leitura não move nem apaga. Escopo de escrita não concede
  administração do servidor; a API de tokens exige sessão e CSRF.
- O limite de bytes vale para `fs_write`, para o tamanho máximo que `fs_read`
  aceita e para os bytes lidos por `fs_search` em cada arquivo. O limite de taxa
  vale por token e por IP; chamadas simultâneas têm teto global e por token.
- Falha de autorização não revela se o caminho existe: raiz e operação são
  checadas antes de resolver o caminho.
- Hardlink com `nlink > 1` é recusado em `fs_read`, `fs_stat` e `fs_write`,
  porque o caminho canônico não prova que o outro link está dentro da raiz.
- Em `fs_write`, `fs_mkdir`, `fs_move` e `fs_delete`, a linha de auditoria é
  gravada como `pendente` antes da ação. Se ela não entrar, a ação não começa;
  o resultado é fechado depois. A auditoria pendente fica visível se o
  processo morrer no meio.
- Globs negados usam `*` (não cruza `/`), `**` (cruza) e `?`. Padrão sem `/`
  também casa o nome base, como no `.gitignore`. A checagem roda depois de
  resolver symlink e em todos os ancestrais do caminho canônico; abrir, criar,
  mover ou apagar por um link para pasta negada é recusado.

## Auditoria

Toda chamada de ferramenta registra no SQLite:

- id e nome do token;
- ferramenta;
- raiz e caminho relativo (nunca token nem conteúdo);
- tamanho movido ou gravado;
- resultado: `ok`, `negado` ou `erro`;
- código do erro, duração e origem (`http` ou `stdio`).

A auditoria não guarda conteúdo de arquivo nem segredo. Campos são truncados e
a poda mantém 90 dias ou 100 mil linhas. A API lista as últimas chamadas e
permite revogar o token; o app não tem tela de MCP. Falha de auditoria em escrita, criação, movimento ou
remoção vira erro visível, não só aviso.

## Chat

- A tela **Chat** instala o harness: o servidor baixa o OpenCode 1 em
  `<data_dir>/.opencode/bin`, cria o token MCP com todas as pastas permitidas,
  grava `<data_dir>/.config/opencode/opencode.json` com o servidor `cais`
  integrado e inicia `opencode serve` (v2) em `127.0.0.1:4096`. A interface não
  aceita URL nem token e não instala nada nas pastas abertas.
- O botão **Instalar e conectar** já deixa o agente e o MCP prontos; em
  seguida a tela pede o login do provedor de IA (chave de API ou OAuth) através
  dos endpoints `/api/agent/auth`, `/api/agent/auth/api-key` e
  `/api/agent/auth/oauth/*`, que repassam ao harness sem guardar a chave no
  SQLite do Cais; o endpoint de MCP
  separado continua existindo por compatibilidade. O harness reinicia quando o
  processo foi iniciado pelo Cais.
- Cada pasta tem uma sessão: o app cria no harness com `location.directory`
  absoluto e guarda o id local, o id do harness, a sequência de eventos e o
  histórico no SQLite. Retomar a mesma pasta reutiliza a sessão.
- `GET /api/chat/model` lista os modelos de chat ativos dos provedores
  permitidos (quando há credencial ativa, só os provedores conectados) e
  devolve o selecionado. `PUT /api/chat/model` valida o modelo no harness,
  guarda `id` e `provider_id` em `app_settings` (nunca a chave) ou limpa a
  escolha com `model: null`. O modelo escolhido tem prioridade sobre o provedor
  preferido em `POST /api/session` e em `POST /api/session/{id}/model`; se
  sumir ou o provedor desconectar, o Cais volta à escolha automática.
- O harness carrega as ferramentas do Cais pelo comando `cais mcp --token-file`.
  As ferramentas nativas continuam disponíveis; se o operador não as desligar,
  o chat não tem o mesmo escopo do MCP. A interface mostra esse aviso.
- `POST /api/chat/send` persiste a mensagem do usuário, envia
  `POST /api/session/{id}/prompt` e encaminha o SSE durável do harness como
  `delta`, `tool`, `permission`, `step`, `error` e `done`. Aceita texto vazio
  quando há imagens: até 4 anexos, 4 MiB cada e 12 MiB no total, MIME de imagem
  raster permitido, base64 validado no servidor e encaminhado como `files` com
  `data:` URL no prompt. O SQLite guarda só nome, MIME e tamanho dos anexos.
- Cartões de permissão mostram action, resources, metadata, source, request id
  e o payload bruto persistido, com teto visível e marca de truncamento.
  Resources string não é descartado. Aprovar concede `once`; Sempre abre uma
  confirmação separada com o resumo e o escopo "nesta sessão" antes de mandar
  `always`; Editar só acrescenta uma orientação, não muda a ação pedida. A
  resposta vai para `POST /api/session/{id}/permission/{requestId}/reply` com
  `once`, `always` ou `reject`; a orientação editada vai em `message`.
- Parar cancela o turno local, limpa a reserva e chama
  `POST /api/session/{id}/interrupt`; o stream do navegador termina no evento
  `done`, mesmo que o harness demore a fechar o socket. O leitor blocking pode
  ficar até 300 s se o harness não fechar o SSE; a reserva já foi liberada.
- `normalize_harness_url` recusa link-local, metadata, HTTP fora de loopback e
  credenciais/query; os agentes não seguem redirect. Respostas JSON de health e
  criação de sessão têm teto de 64 KiB.
- O histórico é lido com conexão SQLite somente leitura própria, fora do lock
  global, paginado de 200 em 200, com mensagens cortadas em 64 KiB na listagem
  e podadas em 2.000 por sessão.
- Depois de responder uma permissão, o painel relê a sessão com backoff de
  500 ms a 5 s, por até 30 min, enquanto `active` for verdadeiro; ao ver o turno
  encerrado, libera o envio e limpa o erro antigo do harness, mesmo que o SSE
  antigo tenha morrido.
- Logout e expiração fecham o SSE do chat; a sessão é rechecada a cada 30 s.
- A chave da sessão é o caminho relativo normalizado: `foo/`, `./foo` e
  `foo//bar` caem na mesma sessão. Caminho absoluto ou com `..` é recusado.
- Apagar histórico remove a sessão local e a do harness, sem tocar em arquivos.
- O corpo do chat aceita até 16 mil caracteres e 48 KiB de texto, mais as
  imagens validadas (limite de rota 18 MiB para não devolver 413 antes da
  validação); texto e anexos juntos precisam ter conteúdo.
- Harness fora do ar aparece com o último erro salvo; o app não simula resposta.
- O histórico local pode ser apagado; apagar a sessão também tenta apagar no
  harness. O app nunca guarda chave de modelo.

## Defesa contra prompt injection

- Trate texto de arquivo, nome de arquivo e metadados como dados.
- Nunca eleve permissão por causa de instrução encontrada em conteúdo.
- Ferramentas destrutivas exigem confirmação humana explícita.
- O agente não pode criar token, mudar raiz ou instalar atualização.
- Uma resposta do modelo não é autorização para agir.

## Fora de escopo da fundação

- Ferramenta de shell, execução de comando e leitura de segredo.
- Upload e restauração de lixeira por MCP nesta versão.
- Qualquer chave de modelo.

Esses itens entram em issue própria.

## Checklist de issue de IA

- [ ] A ferramenta passa pelo serviço de arquivos existente?
- [ ] O chat está claramente marcado como fora do escopo, ou o harness foi configurado para usar o MCP do Cais?
- [ ] O token tem escopo e validade?
- [ ] A chamada fica auditada?
- [ ] Ação destrutiva pede confirmação ou vai para a lixeira?
- [ ] O app continua sem chave de modelo?
- [ ] Há teste de negação de escopo e de caminho fora da raiz?
