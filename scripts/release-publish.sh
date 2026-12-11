#!/usr/bin/env bash
# Cria a tag e o release draft a partir de um dist já assinado localmente.
#
# Uso:
#   scripts/release-publish.sh --dist ./cais-release --dry-run
#   scripts/release-publish.sh --dist ./cais-release
#
# O script revalida checksums, assinaturas, manifestos e proveniência antes de
# tocar no GitHub. Sem `--dry-run`, pede confirmação digitando o nome da tag.
# Ele cria apenas um draft; publicar o release é uma ação manual.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIST=""
DRY_RUN=0
ASSUME_YES=0

usage() {
  sed -n '2,10p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

die() {
  echo "erro: $*" >&2
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dist)
      [[ $# -ge 2 ]] || die "--dist precisa de um diretório"
      DIST="$2"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --yes)
      ASSUME_YES=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "argumento desconhecido: $1"
      ;;
  esac
done

[[ -n "$DIST" ]] || die "faltou --dist"
[[ -d "$DIST" ]] || die "dist não é um diretório: $DIST"
command -v node >/dev/null || die "node não encontrado"
command -v sha256sum >/dev/null || die "sha256sum não encontrado"
command -v git >/dev/null || die "git não encontrado"
command -v gh >/dev/null || die "gh não encontrado"

DIST="$(cd "$DIST" && pwd)"
cd "$ROOT"

read_build() {
  node -e '
    const fs = require("fs")
    const build = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
    process.stdout.write(String(build[process.argv[2]] ?? ""))
  ' "$DIST/build.json" "$1"
}

[[ -f "$DIST/build.json" ]] || die "build.json não encontrado no dist"
[[ -f "$DIST/SHA256SUMS" ]] || die "SHA256SUMS não encontrado; rode release-sign.sh antes"
[[ -f "$DIST/SHA256SUMS.sig" ]] || die "SHA256SUMS.sig não encontrado; rode release-sign.sh antes"

VERSION="$(read_build version)"
TAG="$(read_build tag)"
COMMIT="$(read_build commit)"
REPOSITORY="$(read_build repository)"

[[ "$TAG" == "v$VERSION" ]] || die "tag $TAG não bate com a versão $VERSION"
[[ "$(node -p "require('./package.json').version")" == "$VERSION" ]] || die "o checkout não está na versão $VERSION"
[[ "$(git rev-parse HEAD)" == "$COMMIT" ]] || die "HEAD não é o commit construído $COMMIT"
[[ -z "$(git status --porcelain)" ]] || die "o checkout tem mudanças locais; publique a partir do commit limpo $COMMIT"

EXPECTED_PUBLIC_KEY="$(sed -n '/UPDATE_PUBLIC_KEY_HEX/,/;/p' api/src/update.rs | grep -oE '[0-9a-f]{64}' | head -n1)"
[[ "${#EXPECTED_PUBLIC_KEY}" == "64" ]] || die "não encontrei a chave pública esperada em api/src/update.rs"

SIGNER="$DIST/cais-x86_64-unknown-linux-musl"
[[ -f "$SIGNER" ]] || die "binário x86_64 não encontrado no dist"
chmod 0755 "$SIGNER"

echo "==> Revalidando o dist assinado de $TAG ($COMMIT)"
( cd "$DIST" && sha256sum -c SHA256SUMS >/dev/null )
node scripts/verify-detached-signature.mjs \
  --file "$DIST/SHA256SUMS" \
  --signature "$DIST/SHA256SUMS.sig" \
  --public-key "$EXPECTED_PUBLIC_KEY" >/dev/null
for ARCH in x86_64 aarch64; do
  "$SIGNER" update verify --manifest "$DIST/update-${ARCH}.json" >/dev/null
done
node scripts/verify-provenance.mjs \
  --statement "$DIST/provenance.intoto.json" \
  --base-dir "$DIST" >/dev/null

CURRENT_REPO="$(gh repo view --json nameWithOwner -q .nameWithOwner 2>/dev/null || true)"
[[ -z "$CURRENT_REPO" || "$CURRENT_REPO" == "$REPOSITORY" ]] || die "o dist é de $REPOSITORY, mas o gh aponta para $CURRENT_REPO"

if gh release view "$TAG" --repo "$REPOSITORY" >/dev/null 2>&1; then
  die "já existe um release $TAG"
fi

LOCAL_TAG_COMMIT="$(git rev-parse -q --verify "refs/tags/$TAG^{commit}" 2>/dev/null || true)"
[[ -z "$LOCAL_TAG_COMMIT" || "$LOCAL_TAG_COMMIT" == "$COMMIT" ]] || die "a tag local $TAG aponta para outro commit"
REMOTE_TAG="$(git ls-remote --tags origin "refs/tags/$TAG" 2>/dev/null || true)"
[[ -z "$REMOTE_TAG" || "$REMOTE_TAG" == *"$COMMIT"* ]] || die "a tag remota $TAG aponta para outro commit"

echo
echo "Tag:      $TAG"
echo "Commit:   $COMMIT"
echo "Repo:     $REPOSITORY"
echo "Arquivos: $(find "$DIST" -maxdepth 1 -type f | wc -l)"
echo "Release:  draft (não publicado)"

if [[ "$DRY_RUN" == "1" ]]; then
  if [[ -n "$LOCAL_TAG_COMMIT" ]]; then
    echo "dry-run: a tag local já existe e aponta para $COMMIT"
  else
    echo "dry-run: criaria a tag $TAG em $COMMIT"
  fi
  if [[ -n "$REMOTE_TAG" ]]; then
    echo "dry-run: a tag remota já existe"
  else
    echo "dry-run: faria git push origin $TAG"
  fi
  echo "dry-run: criaria o draft com gh release create $TAG $DIST/* --draft --verify-tag"
  exit 0
fi

if [[ "$ASSUME_YES" != "1" ]]; then
  echo
  read -r -p "Digite $TAG para criar a tag e o draft: " ANSWER
  [[ "$ANSWER" == "$TAG" ]] || die "confirmação não confere; nada foi criado"
fi

if [[ -z "$LOCAL_TAG_COMMIT" ]]; then
  git tag -a "$TAG" -m "Cais $TAG" "$COMMIT"
fi
if [[ -z "$REMOTE_TAG" ]]; then
  git push origin "$TAG"
fi

if ! gh release create "$TAG" "$DIST"/* \
  --repo "$REPOSITORY" \
  --draft \
  --verify-tag \
  --title "Cais $TAG" \
  --notes-file "$DIST/RELEASE.md"; then
  echo "erro: a tag $TAG foi enviada, mas o draft não foi criado." >&2
  echo "Confira o estado e, se necessário, remova a tag com: git push origin :refs/tags/$TAG" >&2
  exit 1
fi

gh release view "$TAG" --repo "$REPOSITORY" --json url -q .url
echo "Draft criado. A publicação final continua manual e exige aprovação."
