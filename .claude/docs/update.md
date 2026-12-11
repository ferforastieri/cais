# Atualização assinada

Este documento é normativo para o auto-update do `cais`. A issue #10 implementa
o consumo; a #16 publica a release que ele consome.

## Modelo de privilégio

O processo HTTP roda como `cais`, com `ProtectSystem=strict`, e **não** escreve
em `/usr/local/bin`. Quem checa, baixa, valida e troca o binário é o comando
`cais update`, executado como root por `cais-update.service`, disparado pelo
`cais-update.timer`. A interface apenas lê
`/var/lib/cais-update/state.json`.

```text
cais-update.timer (15 min)
        |
        v
cais update (root) -- HTTPS --> update-<arch>.json + binário
        |                         |
        | assinatura Ed25519      | SHA-256
        v                         v
  preserva cais.previous -> rename atômico -> systemctl restart cais
        |
        +-- health ok?  sim -> estado "applied"
        +-- health falhou -> restaura cais.previous -> estado "rolled_back"
```

O diretório `/var/lib/cais-update` é `root:root 0755`, fora do `data_dir` do
serviço. O updater recusa symlink, diretório que não seja do root ou gravável
por grupo/outros. O binário em `/usr/local/bin` e o `.previous` continuam
`root:root 0755`.

## Manifesto

A release publica um manifesto por arquitetura: `update-x86_64.json` e
`update-aarch64.json`. A assinatura cobre somente o objeto `payload`, na serialização JSON compacta e na ordem dos campos abaixo.
O campo `notes_url` sempre existe; use string vazia quando não houver notas.

```json
{
  "payload": {
    "schema": 1,
    "version": "0.2.0",
    "architecture": "x86_64",
    "sha256": "4e2c442fe78be850e24ded6203d22f4a2d6f4881b6d47905c89b1c9d7985bfb9",
    "size": 15354289,
    "url": "https://github.com/ferforastieri/cais/releases/download/v0.2.0/cais-x86_64-unknown-linux-musl",
    "published_at": "2026-12-10T22:00:00Z",
    "notes_url": "https://github.com/ferforastieri/cais/releases/tag/v0.2.0"
  },
  "signature": "<128 dígitos hexadecimais>"
}
```

Regras verificadas antes de qualquer download:

- `schema` precisa ser `1`;
- `version` é semver e precisa ser maior que a versão do binário em execução
  (sem downgrade, mesmo com assinatura válida);
- `architecture` é `std::env::consts::ARCH` (`x86_64` ou `aarch64`);
- `sha256` tem 64 dígitos hexadecimais;
- `size` fica entre 1 byte e 64 MiB;
- `url` usa `https://`; `http://127.0.0.1`, `http://localhost` e
  `http://[::1]` são aceitos apenas para teste;
- `signature` é Ed25519 sobre os bytes canônicos de `payload`, com a chave
  pública embutida no binário (`UPDATE_PUBLIC_KEY_HEX` em `api/src/update.rs`).

O binário baixado é gravado em `/var/lib/cais-update` com modo `0700`
(root-only e executável), tem o
SHA-256 recalculado e é movido por `rename` para o nome final. Antes da troca,
o updater recalcula o hash de novo; o arquivo é aberto com `O_NOFOLLOW`.

## Configuração

```toml
update_enabled = true
# Omitir usa update-<arch>.json conforme o binário (x86_64 ou aarch64).
# update_manifest_url = "https://github.com/ferforastieri/cais/releases/latest/download/update-x86_64.json"
update_check_interval_hours = 0
update_maintenance_window = ""
```

- `update_enabled = false` não consulta nada; a interface mostra “desativada”.
- `update_check_interval_hours` vale de 0 a 720. `0` (padrão) confere a cada
  tick do timer, de 15 minutos, e instala assim que encontra uma versão nova.
  Um valor maior espaça as checagens bem-sucedidas. Falha de checagem ou
  download tenta de novo em 15 minutos.
- `update_maintenance_window` é opcional. Vazio (padrão) aplica assim que
  encontra a versão nova; se preenchido, é `HH:MM-HH:MM` no horário local do
  servidor, atravessa a meia-noite (`23:00-01:00`) e início igual ao fim
  significa o dia todo.
- A URL do manifesto é validada no start; `https` é obrigatório fora de
  loopback. O padrão escolhe `update-<arch>.json` pela arquitetura do binário.
  O ambiente também aceita `CAIS_UPDATE_*`.

Comandos de operação:

```bash
sudo cais update              # checagem agendada; instala assim que houver versão nova
sudo cais update --force      # ignora intervalo e janela, para teste
sudo cais update --check      # só confere o manifesto; não reinicia nem instala
cais update status            # último estado, versões e erro
cais update verify --manifest update-<arch>.json
```

## Chave e assinatura

A chave privada **nunca** entra no repositório, no binário, em log ou na
resposta. Ela fica como secret do environment `release`, em base64, e em um
backup fora do repositório com modo `0600`. A pública fica embutida no binário;
trocar a chave exige publicar um binário novo com a pública nova.

O pipeline assina no job `sign`, que só roda depois da aprovação do environment
e usa scripts Node mínimos; o binário do artefato nunca recebe a chave. O fluxo
completo está em [`release.md`](release.md). Para recriar o secret:

```bash
base64 -w0 /caminho/seguro/cais-update-signing-key.bin \
  | gh secret set CAIS_UPDATE_SIGNING_KEY --env release --repo ferforastieri/cais
```

Fallback local de emergência:

```bash
scripts/release-sign.sh --run-id <run-id> --key /caminho/seguro/cais-update-signing-key
scripts/release-publish.sh --dist ~/cais-release-signed-<run-id> --dry-run
```

Para depurar um manifesto isolado, `cais update sign` lê o manifesto, exige
`signature` vazia, serializa o `payload` na forma canônica e grava a assinatura:

```bash
cais update sign --manifest update-<arch>.json \
  --key-file /caminho/seguro/cais-update-signing-key \
  --out update-<arch>.json
cais update verify --manifest update-<arch>.json
```

A chave pode ser binária de 32 bytes ou texto com 64 dígitos hexadecimais. O
comando `keygen` cria a privada com `0600` e imprime só a pública.

## Troca, health check e rollback

1. O updater tira um snapshot consistente do SQLite com `VACUUM INTO` em
   `/var/lib/cais-update/cais.sqlite3.pre-update`, 0600 mesmo no
   `sudo cais update` manual, confere `PRAGMA integrity_check` e prepara uma
   cópia `0600` root-only em `/var/lib/cais-update`, com `fsync`, antes de
   qualquer parada. No rollback, a cópia só entra no `data_dir` no `rename`
   final, com o serviço parado; se os filesystems forem diferentes, há cópia
   privada e rename. O snapshot é removido depois de uma aplicação ou rollback
   bem-sucedido.
2. O binário atual é copiado para `/usr/local/bin/cais.previous` por um
   temporário no mesmo diretório e `rename`, com `fsync`.
3. O novo é copiado para um temporário `root:root 0755` e trocado por `rename`
   atômico sobre `/usr/local/bin/cais`.
4. O updater roda `systemctl restart cais` e consulta `GET /health` no bind
   configurado por até 60 s; a resposta tem teto de 8 KiB e 1 s por sonda, e a
   versão precisa ser a nova. O download tem prazo total de 10 min e
   temporários antigos são limpos no início; o oneshot do systemd tem 30 min
   para snapshot, troca e rollback.
5. Se o reinício ou o health falhar, o updater para o serviço e confirma que
   ele está inativo. Se o stop falhar, o banco não é tocado. Só então move
   WAL/SHM para o lado, troca o banco pelo temporário por `rename`, reinstala o
   `.previous` pelo mesmo caminho atômico, reinicia e confere o health de novo.
   O estado fica `rolled_back` (binário e banco salvos) ou `rollback_failed`
   (intervenção manual).

O estado fica em `/var/lib/cais-update/state.json`:

| Campo | Uso |
| --- | --- |
| `last_status` | `never`, `up_to_date`, `update_available`, `applied`, `rolled_back`, `rollback_failed`, `sem_release`, `check_failed`, `manifesto_invalido`, `assinatura_invalida`, `arquitetura_invalida`, `hash_invalido`, `download_falhou`, `snapshot_falhou`, `reconciliacao_falhou`, `rollback_falhou`, `espaco_insuficiente`, `aplicacao_falhou`, `sem_permissao`, `sem_systemd`, `diretorio_inseguro`. |
| `last_check_ms`, `last_attempt_ms`, `last_apply_ms` | marcos em milissegundos desde a época. |
| `available_version` | versão vista no manifesto, quando houver. |
| `last_error` | mensagem curta, sem caminho absoluto nem segredo. |

A interface autenticada lê `GET /api/update/status` e mostra uma faixa de falha
quando o último estado é de erro. Ela não tem botão de instalar e não consegue
disparar o updater: isso evita que uma sessão web vire caminho de escrita em
`/usr/local/bin`.

## Testes

`api/src/update.rs` cobre assinatura válida, assinatura errada, manifesto com
campo extra, schema/arquitetura inválidos, hash errado, tamanho errado, download
com hash correto e errado, troca atômica com `.previous`, health falhando com
rollback, rollback sem binário anterior, janela com virada de meia-noite,
intervalo/retry, estado com symlink e sonda de `/health` com teto de 8 KiB.

O `npm run verify` roda esses testes junto com o resto do workspace. Teste de
atualização real em CT precisa de uma release assinada; use o pipeline de
[`release.md`](release.md) para gerar o draft e só publique com aprovação.
