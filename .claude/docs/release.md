# Release assinada localmente

Este documento descreve o pipeline da issue #16. O CI **constrói** o artefato,
mas não tem a chave privada: a assinatura e a criação da tag/draft acontecem na
máquina de release, com a chave Ed25519 guardada fora do GitHub. A release
**nunca** é publicada automaticamente como final: o script cria um draft e uma
pessoa decide.

## Gatilhos

- **`workflow_dispatch` em `main`:** único gatilho. Roda o gate, compila os
  binários e publica o artefato `cais-release` **sem assinatura**.
- Não há gatilho por tag nem criação automática de tag, draft ou release.
- A tag `v<versão>` é criada por `scripts/release-publish.sh` no commit que foi
  construído e verificado. O script recusa tag existente em outro commit.
- A versão precisa bater com `package.json`, `Cargo.toml` e
  `native/src-tauri/Cargo.toml`; o `prepare` recusa antes do build.

## Gate e build

O job `gate` reusa `.github/workflows/ci.yml` (`workflow_call`), então o build
só avança depois de `npm run verify` e do Playwright e2e. Os jobs `build` e
`package` dependem do gate.

Os builds usam `cross` em imagens musl, com o `web/dist` construído uma vez no
job `prepare` e baixado pelos dois alvos. O job `package` junta os binários,
testa o `install.sh` em um container Debian descartável (`--no-start`), gera
SBOM, notas, manifestos sem assinatura, `build.json`, uma declaração de
proveniência sem assinatura e o `SHA256SUMS` do build.

## O que o CI gera

| Artefato | Conteúdo |
| --- | --- |
| `build.json` | versão, tag pretendida, commit, repositório, workflow e run id |
| `cais-x86_64-unknown-linux-musl` | binário estático musl x86_64 |
| `cais-aarch64-unknown-linux-musl` | binário estático musl aarch64 |
| `update-x86_64.json` | manifesto com sha256, tamanho e URL, `signature` vazia |
| `update-aarch64.json` | idem para a outra arquitetura |
| `install.sh` | instalador systemd do próprio commit, testado no runner |
| `sbom.cdx.json` | SBOM CycloneDX 1.5 de crates e pacotes npm |
| `RELEASE.md` | notas geradas dos commits e issues/PRs fechados desde a tag anterior |
| `provenance.unsigned.json` | declaração in-toto/SLSA do CI, ainda sem assinatura |
| `SHA256SUMS` | hashes de todos os arquivos acima e dos verificadores |
| `verify-detached-signature.mjs` | verificador da assinatura destacada |
| `verify-provenance.mjs` | verificador da proveniência e dos hashes |

O artefato baixado **não serve para instalar**: os manifestos ainda não têm
assinatura e os binários não têm `.sig`.

## Assinatura local

Pré-requisitos na máquina de release:

- checkout do repositório no commit construído, limpo;
- `node`, `git`, `gh` e `sha256sum`;
- chave privada Ed25519 (seed de 32 bytes) fora do repositório, com modo `0600`.

```bash
# baixa o artefato do run do CI para fora do repositório
gh run download <run-id> --repo ferforastieri/cais \
  -n cais-release -D ~/cais-release-<run-id>

# assina e deixa o dist pronto
scripts/release-sign.sh \
  --artifact ~/cais-release-<run-id> \
  --key ~/secrets/cais-update-signing-key.bin
```

O script confere o `SHA256SUMS` do CI e o commit do `build.json`, exige a chave
`0600`, assina os dois binários (`.sig`), os dois manifestos
(`cais update sign`), a proveniência e o `SHA256SUMS` (`SHA256SUMS.sig`). Ele
compara a chave pública com `UPDATE_PUBLIC_KEY_HEX` em `api/src/update.rs`,
roda `cais update verify` nos manifestos e `verify-provenance.mjs` antes de
terminar. A chave não é copiada nem entra no artifact.

## Publicação local

```bash
# valida tudo e mostra o que faria, sem tocar no GitHub
scripts/release-publish.sh --dist ~/cais-release-<run-id> --dry-run

# cria a tag no commit verificado e o release draft
scripts/release-publish.sh --dist ~/cais-release-<run-id>
```

O script revalida checksums, `SHA256SUMS.sig`, manifestos e proveniência, exige
checkout limpo no commit do `build.json`, recusa tag existente em outro commit
e confere que ainda não há release com aquele nome. Ele cria a tag anotada,
faz `git push origin <tag>` e chama `gh release create --draft --verify-tag`.
Publicar o draft é uma ação manual e precisa de aprovação.

Se a criação do draft falhar depois do push da tag, a mensagem diz como remover
a tag. Não apague uma release publicada para “corrigir” um manifesto: publique
uma versão maior.

## Validação de um release baixado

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
usa o manifesto da arquitetura do binário em execução. O texto do `.sig` do
binário é uma assinatura Ed25519 do arquivo inteiro; o updater oficial valida o
payload do manifesto e o SHA-256, não o `.sig` destacado. O
`provenance.intoto.json` é uma camada de supply chain separada da assinatura do
manifesto; o updater não o consulta em runtime.

## Chave e custódia

A chave privada **nunca** entra no repositório, em secret do GitHub, em
artefato, log ou resposta. Guarde um backup fora do repositório com modo
`0600`; a pública fica embutida no binário e trocar a chave exige publicar um
binário novo. O fluxo usa `scripts/sign-provenance.mjs` e
`scripts/sign-release-binary.mjs`, que leem o seed só em memória.

O secret `CAIS_UPDATE_SIGNING_KEY` e o environment `release` não são mais
usados pelo workflow. Remova-os nas configurações do repositório depois de
confirmar que o backup local está bom; assim a chave deixa de existir no
GitHub.

## Limitações

- O SBOM é uma lista de componentes, não um scanner de vulnerabilidades.
- O instalador é testado em container Debian com `--no-start`; não é um teste
  de systemd real no host de destino.
- A proveniência assinada não é um atestado do GitHub; ela depende da chave
  Ed25519 e não é verificada pelo updater em runtime.
- O GitHub recusa `actions/attest-build-provenance` em repositório privado de
  usuário; por isso a proveniência é uma declaração assinada própria.
- O pipeline não testa a atualização em um CT real; isso continua sendo um
  teste manual com uma release draft publicada ou um manifesto local.
- O APK Android tem workflow próprio e não é anexado a esta release.
- O CI não vê a chave e não assina nada; um artefato sem `release-sign.sh` não
  é instalável pelo updater.
