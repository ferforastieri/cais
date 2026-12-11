# Release assinada

Este documento descreve o pipeline da issue #16. Ele publica binários e
manifestos que o `cais update` da #10 consome. A release **nunca** é publicada
automaticamente como final: o workflow cria um draft e uma pessoa decide.

## Gatilhos

- **Tag `v*`:** `release.yml` roda o gate e cria um release draft com os
  binários, manifestos, assinaturas, checksums e SBOM.
- **`workflow_dispatch`:** só em `main`, sem inputs e sempre dry-run. Gera os
  artefatos assinados com uma chave Ed25519 **efêmera**, sem ler a chave de
  produção e sem criar tag ou release.
- O workflow **não cria tag**. `gh release create --verify-tag` falha se a tag
  não existir.
- No push de tag, o `prepare` compara `git rev-parse TAG^{commit}` com `HEAD` e
  recusa se a tag não apontar para o commit construído.

A tag precisa ser `v<versão>` e a versão precisa bater com `package.json` e com
o workspace Cargo. O updater compara semver; uma tag fora do padrão é recusada
no primeiro passo.

## Gate

O job `gate` reusa `.github/workflows/ci.yml` (`workflow_call`), então o release
só avança depois de `npm run verify` e do Playwright e2e da #15. Os jobs de
assinatura (`sign-test`/`sign`) e o `draft` declaram `needs` do gate; uma falha
de verify/e2e impede assinatura e publicação. O job `e2e` do CI continua sendo
o mesmo dos pushes.

## O que o pipeline gera

| Artefato | Conteúdo |
| --- | --- |
| `cais-x86_64-unknown-linux-musl` | binário estático musl x86_64 |
| `cais-aarch64-unknown-linux-musl` | binário estático musl aarch64 |
| `update-x86_64.json` | manifesto assinado com sha256, tamanho e URL do asset |
| `update-aarch64.json` | idem para a outra arquitetura |
| `cais-<target>.sig` | assinatura Ed25519 destacada do binário (hex) |
| `install.sh` | instalador systemd do próprio commit, testado no runner |
| `SHA256SUMS` | hashes dos binários, manifestos, `.sig`, `install.sh`, scripts de verificação, SBOM, notas e proveniência |
| `SHA256SUMS.sig` | assinatura Ed25519 do próprio `SHA256SUMS` |
| `verify-detached-signature.mjs` | verificador da assinatura destacada, incluído no artefato |
| `verify-provenance.mjs` | verificador da proveniência e dos hashes, incluído no artefato |
| `provenance.intoto.json` | declaração in-toto/SLSA assinada com hashes dos binários e do instalador |
| `sbom.cdx.json` | SBOM CycloneDX 1.5 de crates e pacotes npm |
| `RELEASE.md` | notas geradas dos commits e issues/PRs fechados desde a tag anterior |

Os builds usam `cross` em imagens musl, com o `web/dist` construído uma vez no
job `prepare` e baixado pelos dois alvos. O binário x86_64 também é usado para
rodar `cais update sign` e `cais update verify` no próprio runner.

## Chave e assinatura

O secret `CAIS_UPDATE_SIGNING_KEY` contém a chave privada Ed25519 em base64
(seed cru de 32 bytes). Ele fica no environment `release`, não no nível do
repositório. O job `sign` de produção usa esse environment e a action composta
`.github/actions/sign-release`:

1. decodifica para `$RUNNER_TEMP/update.key` com `0600` e confere 32 bytes;
2. gera o manifesto com assinatura vazia;
3. roda `cais update sign --manifest ... --key-file ... --out ...`;
4. roda `cais update verify --manifest ...` e confere a chave pública embutida
   (`cb43...f399`);
5. assina o binário com `scripts/sign-release-binary.mjs` e confere a mesma
   chave pública;
6. apaga a chave com o runner em um passo `always()`.

O dry-run usa uma chave efêmera gerada no runner e verifica o manifesto com
`scripts/verify-update-manifest.mjs`; a chave de produção não é lida. O checkout
usa `persist-credentials: false` e as actions do release estão fixadas por SHA.

O mesmo job copia `install.sh` para o artefato, confere sintaxe e roda o
instalador em um container Debian descartável contra o binário x86_64 do
próprio artefato (`--no-start`), executando `/usr/local/bin/cais --version` no
fim. Também gera `provenance.intoto.json`, uma declaração in-toto/SLSA assinada
com a mesma chave Ed25519, com os hashes dos binários e do instalador. Os
verificadores `verify-detached-signature.mjs` e `verify-provenance.mjs` são
copiados para o artefato e entram no `SHA256SUMS`. O GitHub não oferece
attestation para repositório privado de usuário; a proveniência assinada cobre
esse caso e é verificada no próprio job.

A chave privada nunca aparece em log, artefato, manifesto ou resposta. O
backup continua fora do repositório, com `0600`, como em
[`update.md`](update.md).

## Dry-run

```bash
gh workflow run release.yml
```

O run mostra os artefatos `cais-release` e `binary-*`, assinados com a chave de
teste. Nenhuma tag e nenhum release são criados. Não existe dispatch que crie
draft ou use a chave de produção.

O job `draft` só existe no push de tag, roda depois de `gate + prepare + sign`,
revalida `sha256sum -c SHA256SUMS` e `cais update verify` nos dois manifestos e
cria `--draft --verify-tag`. Publicar é uma ação manual e precisa de aprovação.

## Validação de um artefato baixado

Baixe todos os assets com `gh release download <tag> --pattern "*"` e rode os
comandos na pasta deles. `verify-detached-signature.mjs` e
`verify-provenance.mjs` vão no release e entram no `SHA256SUMS`.

```bash
node verify-detached-signature.mjs \
  --file SHA256SUMS --signature SHA256SUMS.sig \
  --public-key cb43b58a76766f1701f5b2de131f0f9a11f0bc4fd112df33ea15423aa409f399
sha256sum -c SHA256SUMS
cais update verify --manifest update-x86_64.json
cais update verify --manifest update-aarch64.json
node verify-provenance.mjs \
  --statement provenance.intoto.json --base-dir .
```

`SHA256SUMS` não é assinado pelo manifesto; por isso ele tem a própria
assinatura `SHA256SUMS.sig` com a mesma chave. Ainda assim, a prova principal
continua sendo `cais update verify` sobre o manifesto. O `cais update --check`
usa o manifesto da arquitetura do binário em execução.
O texto do binário `.sig` é uma assinatura Ed25519 do arquivo inteiro; o updater
oficial valida o payload do manifesto e o SHA-256, não o `.sig` destacado. O
`provenance.intoto.json` é uma camada de supply chain separada da assinatura do
manifesto; o updater não o consulta em runtime.

## Publicação

1. Rode o dry-run e confira os artefatos.
2. Crie a tag `v<versão>` no commit revisado. A tag precisa apontar para esse
   commit; o `prepare` recusa outra coisa.
3. Deixe o workflow criar o draft e revalidar hashes/assinaturas.
4. Revise o draft. Só então alguém publica a release.
5. Depois de publicada, `update-<arch>.json` fica em
   `/releases/latest/download/` e o updater passa a vê-la.

Não publique release, não crie tag e não mova a tag de lugar sem aprovação. Não
apague uma release publicada para “corrigir” um manifesto: publique uma versão
maior.

## Limitações

- O SBOM é uma lista de componentes, não um scanner de vulnerabilidades.
- O instalador é testado em container Debian com `--no-start`; não é um teste
  de systemd real no host de destino.
- A proveniência assinada não é um atestado do GitHub; ela depende da chave
  Ed25519 e não é verificada pelo updater em runtime.
- O GitHub recusa `actions/attest-build-provenance` em repositório privado de
  usuário; por isso o pipeline usa a declaração assinada própria.
- O pipeline não testa a atualização em um CT real; isso continua sendo um
  teste manual com uma release draft publicada ou um manifesto local.
- O APK Android tem workflow próprio e não é anexado a esta release.
- O gate depende do CI/e2e passar no commit da tag; uma tag em commit vermelho
  não gera draft.
- O environment `release` guarda o secret e só aceita deployment de tag `v*`;
  branch comum não consegue usar a chave. O plano do GitHub deste repositório
  recusou a regra de **required reviewers**. Se o plano permitir, configure
  revisores no environment antes da primeira tag de produção. Sem isso, a
  proteção é a permissão de criar tag/release no repositório.
