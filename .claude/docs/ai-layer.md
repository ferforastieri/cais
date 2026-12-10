# Camada de IA

Este documento é normativo para o endpoint MCP e para o chat do `cais`. Nenhuma parte desta camada está implementada na fundação; ela entra em issues próprias.

## Arquitetura

```mermaid
flowchart LR
    C[Chat no navegador] --> A[API cais]
    A -->|HTTP| H[opencode serve]
    M[Cliente MCP] -->|token de escopo| A
    A --> T[Ferramentas: listar, ler, mover, lixeira]
    T --> S[Serviço de arquivos com canonicalização]
    H -->|ferramentas| A
```

Duas portas, uma regra:

1. **MCP**: clientes externos chamam ferramentas do Cais com token de escopo.
2. **Chat**: o usuário conversa com um harness externo, que pode chamar as mesmas ferramentas.

As duas passam pelo mesmo serviço de arquivos. Não existe caminho alternativo que ignore autorização, canonicalização ou lixeira.

## Limites de confiança

- O app **nunca** guarda chave de modelo, endpoint de provedor ou credencial do harness.
- O harness `opencode serve` é um processo separado. O Cais fala com ele por HTTP e não assume que ele esteja disponível.
- Token MCP é do Cais, não do modelo. Ele tem raiz, operações permitidas e validade.
- Conteúdo de arquivo é entrada não confiável. Um README pode conter instrução maliciosa; o agente não obedece a conteúdo, obedece ao usuário e às regras do servidor.
- O modelo não recebe caminho absoluto do servidor quando um identificador estável resolve.

## Ferramentas MCP previstas

| Ferramenta | Operação | Escopo mínimo |
| --- | --- | --- |
| `listar` | Lista diretório. | leitura na raiz |
| `ler` | Lê arquivo de texto com limite. | leitura na raiz |
| `buscar` | Busca por nome ou conteúdo. | leitura na raiz |
| `criar_pasta` | Cria diretório. | escrita na raiz |
| `mover` | Move ou renomeia. | escrita na raiz |
| `enviar` | Recebe upload. | escrita na raiz |
| `lixeira` | Move para a lixeira. | escrita na raiz |
| `restaurar` | Restaura da lixeira. | escrita na raiz |

Ferramentas são nomes estáveis e documentadas. Toda chamada retorna resultado estruturado com erro tipado, nunca stack trace.

## Autenticação e autorização

- Token MCP é gerado pelo usuário, exibido uma única vez e guardado como hash.
- Token tem nome, escopo, raiz, validade e último uso.
- Revogação é imediata.
- Escopo de leitura não move nem apaga.
- Escopo de escrita não concede administração do servidor.
- Rate limit por token e por IP.
- Falha de autorização não revela se o caminho existe.

## Auditoria

Toda chamada registra:

- id do token e nome;
- ferramenta;
- raiz e caminho relativo (nunca token nem conteúdo);
- resultado: ok, negado ou erro;
- duração;
- origem (chat ou MCP).

A auditoria não guarda conteúdo de arquivo nem segredo.

## Chat

- O chat é uma interface para o harness, não um cliente de provedor.
- Se o harness estiver fora, a interface mostra erro claro e não simula resposta.
- O histórico do chat é do usuário e pode ser apagado.
- Citação de arquivo mostra caminho relativo e trecho, não URL assinada eterna.
- Ação destrutiva pedida no chat exige confirmação na interface.
- O chat não executa comando de shell.

## Defesa contra prompt injection

- Trate texto de arquivo, nome de arquivo e metadados como dados.
- Nunca eleve permissão por causa de instrução encontrada em conteúdo.
- Ferramentas destrutivas exigem confirmação humana explícita.
- O agente não pode criar token, mudar raiz ou instalar atualização.
- Uma resposta do modelo não é autorização para agir.

## Fora de escopo da fundação

- Endpoint MCP.
- Ferramentas de arquivo.
- Chat.
- Integração com `opencode serve`.
- Qualquer chave de modelo.

Esses itens entram depois que a API de arquivos e a autenticação estiverem estáveis.

## Checklist de issue de IA

- [ ] A ferramenta passa pelo serviço de arquivos existente?
- [ ] O token tem escopo e validade?
- [ ] A chamada fica auditada?
- [ ] Ação destrutiva pede confirmação?
- [ ] O app continua sem chave de modelo?
- [ ] Há teste de negação de escopo e de caminho fora da raiz?
