# Release assinada

Este documento descreve o pipeline da issue #16 e a publicação automática. O CI
constrói o artefato, o job de assinatura roda no environment `release` e o job
`publish` publica a release sem draft. A cada push em `main`, o pipeline faz
bump da versão patch, cria a tag anotada e publica uma release nova. A chave
privada nunca fica no repositório: ela é um secret do environment e só chega
aos assinadores Node, nunca ao binário do artefato.

## Fluxo

1. Um push em `main` (ou `workflow_dispatch` em `main`) dispara o workflow.
2. `bump` calcula a próxima versão patch, atualiza todos os manifestos com
   `scripts/bump-version.mjs`, commita `chore(release): v<versão>` em `main`
   quando necessário, cria e empurra a tag anotada `v<versão>` e dispara o
   mesmo workflow apontando para essa tag.
3. Na execução da tag, `gate` roda verify + e2e; `prepare` valida a tag e
   constrói a web; `build` compila x86_64 e aarch64; `mobile` gera o APK
   Android localmente com `expo prebuild` + Gradle (`:app:assembleRelease`,
   `arm64-v8a`) e publica o artefato `cais-android-apk`; `package` monta o
   artefato **sem assinatura**.
4. `sign` usa o environment `release` (que aceita tags `v*`) e o secret para
   assinar o artefato e publica `cais-release-signed`.
5. `publish` revalida tudo, publica a release já assinada com `--latest` —
   sem draft e sem passo manual — e anexa `cais-android.apk` gerado pelo job
   `mobile`.

O job `package` depende do `gate`; os jobs `build` rodam em paralelo com o
gate, mas só o `package` publica o artefato. O build web vem de `npm --prefix
app ci` + `npm run build` (Expo export para `app/dist`) e é embutido pelo
`rust-embed`.

## Environment e secret

O environment `release` guarda o secret e deve aceitar deployment de tags
`v*` (é o ref usado pela execução da tag); se ele tiver required reviewer, a
assinatura aguarda essa aprovação antes de o job `publish` publicar a release:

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

## Sem dry-run

Não há mais dry-run separado: `workflow_dispatch` em `main` executa o mesmo
fluxo e publica uma nova release patch. Para validar o pipeline sem publicar,
use um fork ou um run de pull request do CI.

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
plano; sem `--dry-run`, cria a tag anotada e publica o release com confirmação.
Os dois scripts são fallback e ferramenta de verificação; o fluxo principal é o
pipeline automático.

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

1. Faça push em `main`; o workflow calcula a próxima versão patch, commita o
   bump se preciso, cria a tag e dispara a execução da tag, que constrói,
   assina e publica a release.
2. Se o environment `release` tiver required reviewer, aprove o deployment; o
   job `publish` publica a release logo após a assinatura.
3. Confira a release publicada e os assets.

A versão é calculada automaticamente: a próxima patch da maior versão entre a
tag mais recente e o `package.json`. O commit de bump usa
`chore(release): vX.Y.Z` e não dispara outro ciclo. O `workflow_dispatch` em
`main` também gera uma nova release patch; um `workflow_dispatch` apontando
para uma tag `v*` executa apenas o pipeline daquela tag. Também é possível
empurrar uma tag anotada `v*` manualmente.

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
- O APK Android é gerado localmente no runner da pipeline (`android.yml` e job
  `mobile` do `release.yml`), sem EAS nem `EXPO_TOKEN`, e usa a keystore de
  debug padrão do template Expo (a mesma dos builds locais), adequada para
  sideload e atualização pelo próprio app; não serve para a Play Store. O push
  de recebimento depende de credenciais FCM/APNs configuradas no projeto Expo.
- `cargo audit` manual ainda acusa 2 advisories de dependências; fora do gate.

## Windows x64

O workflow Windows gera um instalador NSIS por usuário como artefato
`cais-windows-x64` no PR. A release reutiliza o mesmo workflow no commit da tag.
O job protegido `sign` assina `update-windows-x64.json` com a chave Ed25519 do
Cais. O manifesto vincula a versão, a plataforma, a arquitetura, a URL oficial,
o tamanho e o SHA-256 do instalador. O job `publish` revalida a assinatura e o
arquivo antes de anexar `cais-windows-x64-setup.exe`, o manifesto e a assinatura
à release estável. A assinatura Ed25519 usada pelo Cais é independente do
Authenticode. O Windows pode mostrar um aviso do SmartScreen.

Na primeira instalação, baixe o instalador x64 da página oficial de releases
e abra-o manualmente. No Cais instalado, abrir ou voltar à janela inicia a
consulta quando devido. A janela de seis horas vale durante a execução do app.
Ao reabrir o processo, o Cais consulta a release e verifica o instalador em
cache antes de considerar um novo download. A transferência em segundo plano
usa um arquivo temporário e publica no cache somente após verificar todos os
bytes. A ação **Abrir instalador** aparece quando as transferências terminam.
O NSIS permite avançar ou cancelar e mantém o diretório de dados do WebView2
e a identificação do aplicativo ao atualizar sobre a instalação atual.
