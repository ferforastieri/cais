# Release assinada

Este documento descreve o pipeline da issue #16. Ele publica binários e
manifestos que o `cais update` da #10 consome. A release **nunca** é publicada
automaticamente como final: o workflow cria um draft e uma pessoa decide.

## Gatilhos

- **Tag `v*`:** `release.yml` roda o gate e cria um release draft com os
  binários, manifestos, assinaturas, checksums e SBOM.
- **`workflow_dispatch`:** aceita `ref` (commit, branch ou tag), `release_tag`
  (vazio usa `v<versão do package.json>`) e `dry_run` (padrão `true`). Com
  `dry_run=true`, gera e assina os artefatos no run, sem criar release nem tag.
- O workflow **não cria tag**. `gh release create --verify-tag` falha se a tag
  não existir.

A tag precisa ser `v<versão>` e a versão precisa bater com `package.json` e com
o workspace Cargo. O updater compara semver; uma tag fora do padrão é recusada
no primeiro passo.

## Gate

O job `gate` reusa `.github/workflows/ci.yml` (`workflow_call`), então o release
só avança depois de `npm run verify` e do Playwright e2e da #15. O job `e2e`
do CI continua sendo o mesmo dos pushes.

## O que o pipeline gera

| Artefato | Conteúdo |
| --- | --- |
| `cais-x86_64-unknown-linux-musl` | binário estático musl x86_64 |
| `cais-aarch64-unknown-linux-musl` | binário estático musl aarch64 |
| `update-x86_64.json` | manifesto assinado com sha256, tamanho e URL do asset |
| `update-aarch64.json` | idem para a outra arquitetura |
| `cais-<target>.sig` | assinatura Ed25519 destacada do binário (hex) |
| `SHA256SUMS` | hashes dos binários, manifestos e `.sig` |
| `sbom.cdx.json` | SBOM CycloneDX 1.5 de crates e pacotes npm |
| `RELEASE.md` | notas do draft e instrução de update |

Os builds usam `cross` em imagens musl, com o `web/dist` construído uma vez no
job `prepare` e baixado pelos dois alvos. O binário x86_64 também é usado para
rodar `cais update sign` e `cais update verify` no próprio runner.

## Chave e assinatura

O secret `CAIS_UPDATE_SIGNING_KEY` contém a chave privada Ed25519 em base64
(seed cru de 32 bytes). O workflow:

1. decodifica para `$RUNNER_TEMP/update.key` com `0600` e confere 32 bytes;
2. gera o manifesto com assinatura vazia;
3. roda `cais update sign --manifest ... --key-file ... --out ...`;
4. roda `cais update verify --manifest ...` e confere a chave pública embutida
   (`cb43...f399`);
5. assina o binário com `scripts/sign-release-binary.mjs` e confere a mesma
   chave pública;
6. apaga a chave com o runner.

A chave privada nunca aparece em log, artefato, manifesto ou resposta. O
backup continua fora do repositório, com `0600`, como em
[`update.md`](update.md).

## Dry-run

```bash
gh workflow run release.yml \
  -f ref=main \
  -f release_tag= \
  -f dry_run=true
```

O run mostra os artefatos `cais-release` e `binary-*`. Nenhuma tag e nenhum
release são criados. Para validar o draft em um commit já tagueado:

```bash
gh workflow run release.yml -f ref=v0.1.1 -f dry_run=false
```

O job `draft` exige que a tag exista e que não haja release com o mesmo nome.
Ele cria `--draft`; publicar é uma ação manual e precisa de aprovação.

## Validação de um artefato baixado

```bash
sha256sum -c SHA256SUMS
cais update verify --manifest update-x86_64.json
cais update verify --manifest update-aarch64.json
```

O `cais update --check` usa o manifesto da arquitetura do binário em execução.
O texto do binário `.sig` é uma assinatura Ed25519 do arquivo inteiro; o updater
oficial valida o payload do manifesto e o SHA-256, não o `.sig` destacado.

## Publicação

1. Rode o dry-run ou o draft e confira os dois manifestos, hashes e tamanhos.
2. Crie a tag `v<versão>` no commit revisado.
3. Deixe o workflow criar o draft.
4. Revise o draft. Só então alguém publica a release.
5. Depois de publicada, `update-<arch>.json` fica em
   `/releases/latest/download/` e o updater passa a vê-la.

Não publique release, não crie tag e não mova a tag de lugar sem aprovação. Não
apague uma release publicada para “corrigir” um manifesto: publique uma versão
maior.

## Limitações

- O SBOM é uma lista de componentes, não um scanner de vulnerabilidades.
- O pipeline não testa a atualização em um CT real; isso continua sendo um
  teste manual com uma release draft publicada ou um manifesto local.
- O APK Android tem workflow próprio e não é anexado a esta release.
- O gate depende do CI/e2e passar no commit da tag; uma tag em commit vermelho
  não gera draft.
