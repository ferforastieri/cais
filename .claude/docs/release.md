# Release assinada

Este documento descreve o pipeline da issue #16. O CI constrói o artefato, o
job de assinatura roda no environment `release` com aprovação obrigatória e o
draft é criado depois. A chave privada nunca fica no repositório: ela é um
secret do environment e só chega aos assinadores Node, nunca ao binário do
artefato.

## Fluxo

1. Uma tag anotada `v<versão>` em `main` dispara o workflow.
2. `gate` roda verify + e2e; `prepare` e `build` compilam x86_64 e aarch64;
   `package` monta o artefato **sem assinatura**.
3. `sign` para no environment `release` até um revisor aprovar. Só então lê o
   secret, assina o artefato e publica `cais-release-signed`.
4. `draft` revalida tudo e cria o release draft com `--verify-tag`.
5. Publicar o draft é manual e exige aprovação.

`workflow_dispatch` em `main` faz o dry-run: assina com chave efêmera, sem
environment, sem secret de produção, sem tag e sem draft.

A tag precisa ser **anotada**, `v<versão>` e apontar para o commit construído.
O `prepare` recusa tag leve, commit fora de `origin/main` e versão diferente de
`package.json`, `Cargo.toml` e `native/src-tauri/Cargo.toml`.

O job `package` depende do `gate`; os jobs `build` rodam em paralelo com o
gate, mas só o `package` publica o artefato.

## Environment e secret

O environment `release` tem required reviewer e deployment policy só para tags
`v*`. O secret é do environment, não do repositório:

```bash
# na máquina que tem a chave 0600; não cole a chave em chat nem no repo
base64 -w0 /caminho/seguro/cais-update-signing-key.bin \
  | gh secret set CAIS_UPDATE_SIGNING_KEY --env release --repo ferforastieri/cais
```

O job decodifica o base64 para `$RUNNER_TEMP/update.key` com `0600`, confere 32
bytes, assina e apaga a chave em um passo `always()`. O environment exige
aprovação humana antes de expor o secret ao job.

## Assinador mínimo

`scripts/sign-release-dist.sh` assina o dist usando apenas scripts Node
revisados (`sign-release-binary.mjs`, `sign-update-manifest.mjs`,
`sign-provenance.mjs`). O binário do artefato é dado, nunca recebe a chave.

Antes de assinar, o script:

- confere o `SHA256SUMS` do build;
- exige `build.json` do commit do checkout;
- compara `install.sh` e os dois verificadores byte a byte com o checkout;
- recalcula sha256, tamanho, arquitetura, versão e URL dos manifestos contra os
  binários;
- compara commit, repositório, run id e workflow da proveniência com
  `build.json`.

Depois assina binários (`.sig`), manifestos, proveniência e `SHA256SUMS`
(`SHA256SUMS.sig`), refaz o `SHA256SUMS` e roda
`scripts/verify-release-dist.sh` com a chave pública embutida.

## O que o CI gera

O artefato sem assinatura `cais-release` tem:

| Arquivo | Conteúdo |
| --- | --- |
| `build.json` | versão, tag, commit, repositório, workflow, run id |
| `cais-x86_64-unknown-linux-musl` / `aarch64` | binários musl |
| `update-x86_64.json` / `update-aarch64.json` | manifestos com `signature` vazia |
| `install.sh` | instalador do commit, testado em container Debian |
| `sbom.cdx.json` | SBOM CycloneDX 1.5 |
| `RELEASE.md` | notas com commits, issues e PRs desde a tag anterior |
| `provenance.unsigned.json` | declaração in-toto/SLSA sem assinatura |
| `SHA256SUMS` | hashes do build |
| `verify-detached-signature.mjs` / `verify-provenance.mjs` | verificadores |

O artefato assinado `cais-release-signed` troca `provenance.unsigned.json` por
`provenance.intoto.json` e adiciona `.sig` dos binários, `SHA256SUMS.sig` e o
`SHA256SUMS` final. Só ele serve para instalar.

## Dry-run

```bash
gh workflow run release.yml
```

O run não usa o environment nem o secret de produção. Ele gera uma chave
Ed25519 efêmera, assina, verifica e publica os artefatos `cais-release-test` e
`cais-test-public-key` (a pública para conferir o teste). Nenhuma tag ou draft
é criado.

## Fallback local

Se o environment estiver indisponível, `scripts/release-sign.sh` baixa o
artefato de um run, confere o **digest do artifact publicado pelo GitHub**,
assina em uma pasta temporária com os mesmos assinadores Node e grava a saída
fora do repositório:

```bash
scripts/release-sign.sh --run-id <run-id> --key ~/secrets/cais-update-signing-key.bin
```

Também aceita `--zip` com `--artifact-sha256` de uma fonte independente. O
script exige checkout limpo no commit do `build.json`, commit em `origin/main`
e não passa a chave ao binário do artefato.

`scripts/release-publish.sh --dist <dir> --dry-run` revalida o dist e mostra o
plano; sem `--dry-run`, cria a tag anotada e o draft com confirmação. Os dois
scripts são fallback e ferramenta de verificação; o fluxo principal é o
pipeline.

## Validação de um release baixado

Baixe todos os assets com `gh release download <tag> --repo ferforastieri/cais
--pattern "*"` e rode os comandos na pasta deles.

```bash
node verify-detached-signature.mjs \
  --file SHA256SUMS --signature SHA256SUMS.sig \
  --public-key cb43b58a76766f1701f5b2de131f0f9a11f0bc4fd112df33ea15423aa409f399
sha256sum -c SHA256SUMS
chmod +x "cais-$(uname -m)-unknown-linux-musl"
./cais-$(uname -m)-unknown-linux-musl update verify --manifest update-x86_64.json
./cais-$(uname -m)-unknown-linux-musl update verify --manifest update-aarch64.json
node verify-provenance.mjs --statement provenance.intoto.json --base-dir . \
  --public-key cb43b58a76766f1701f5b2de131f0f9a11f0bc4fd112df33ea15423aa409f399
```

`SHA256SUMS.sig` liga o checksum à chave. O `.sig` dos binários é auditoria
extra; o updater valida o manifesto e o SHA-256. A proveniência é uma camada de
supply chain separada e exige a chave explícita.

## Publicação

1. Rode o dry-run e confira o artefato de teste.
2. Crie e empurre a tag anotada no commit revisado (o script de publish faz
   isso, ou use `git tag -a`).
3. Aprove o deployment do environment `release` no GitHub.
4. Confira o draft, os assets e as assinaturas.
5. Só então publique o draft manualmente.

Não crie tag, release ou draft sem aprovação. Se a criação do draft falhar
depois do push, a mensagem do script de fallback diz como remover a tag; não
apague uma release publicada para “corrigir” um manifesto.

## Limitações

- O SBOM é uma lista de componentes, não um scanner de vulnerabilidades.
- O instalador é testado em container Debian com `--no-start`; não é systemd
  real no host de destino.
- A proveniência assinada não é um atestado do GitHub; depende da chave Ed25519
  e não é verificada pelo updater em runtime.
- O GitHub recusa `actions/attest-build-provenance` em repositório privado de
  usuário; o repositório agora é público, mas o formato assinado próprio foi
  mantido para o updater e para o fluxo local.
- O pipeline não testa a atualização em um CT real.
- O APK Android tem workflow próprio e não é anexado a esta release.
- `cargo audit` manual ainda acusa 2 advisories de dependências; fora do gate.
