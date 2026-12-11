#!/usr/bin/env bash
# Cria a tag anotada e o release draft a partir de um dist já assinado.
#
# Uso:
#   scripts/release-publish.sh --dist DIR --dry-run
#   scripts/release-publish.sh --dist DIR
#
# A verificação é independente do binário do artefato e usa a chave pública
# embutida no código. Sem `--dry-run`, pede confirmação digitando a tag.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIST=""
DRY_RUN=0
ASSUME_YES=0

die() {
  echo "erro: $*" >&2
  exit 1
}

usage() {
  sed -n '2,9p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dist) DIST="${2:-}"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --yes) ASSUME_YES=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "argumento desconhecido: $1" ;;
  esac
done

[[ -d "$DIST" ]] || die "dist inválido: $DIST"
command -v node >/dev/null || die "node não encontrado"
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
VERSION="$(read_build version)"
TAG="$(read_build tag)"
COMMIT="$(read_build commit)"
REPOSITORY="$(read_build repository)"
[[ "$TAG" == "v$VERSION" ]] || die "tag $TAG não bate com a versão $VERSION"
[[ "$(node -p "require('./package.json').version")" == "$VERSION" ]] || die "o checkout não está na versão $VERSION"
[[ "$(git rev-parse HEAD)" == "$COMMIT" ]] || die "HEAD não é o commit construído $COMMIT"
[[ -z "$(git status --porcelain)" ]] || die "o checkout tem mudanças locais"
git fetch --quiet origin main
git merge-base --is-ancestor "$COMMIT" origin/main || die "o commit $COMMIT não está em origin/main"

EXPECTED_PUBLIC_KEY="$(sed -n '/UPDATE_PUBLIC_KEY_HEX/,/;/p' api/src/update.rs | grep -oE '[0-9a-f]{64}' | head -n1)"
[[ "${#EXPECTED_PUBLIC_KEY}" == "64" ]] || die "chave pública de produção não encontrada"

echo "==> Revalidando o dist assinado de $TAG ($COMMIT)"
scripts/verify-release-dist.sh --dist "$DIST" --public-key "$EXPECTED_PUBLIC_KEY" >/dev/null

CURRENT_REPO="$(gh repo view --json nameWithOwner -q .nameWithOwner 2>/dev/null || true)"
[[ -z "$CURRENT_REPO" || "$CURRENT_REPO" == "$REPOSITORY" ]] || die "o dist é de $REPOSITORY, mas o gh aponta para $CURRENT_REPO"

if gh release view "$TAG" --repo "$REPOSITORY" >/dev/null 2>&1; then
  die "já existe um release $TAG"
fi

LOCAL_TAG_COMMIT="$(git rev-parse -q --verify "refs/tags/$TAG^{commit}" 2>/dev/null || true)"
if [[ -n "$LOCAL_TAG_COMMIT" ]]; then
  [[ "$(git cat-file -t "refs/tags/$TAG")" == "tag" ]] || die "a tag local $TAG não é anotada"
  [[ "$LOCAL_TAG_COMMIT" == "$COMMIT" ]] || die "a tag local $TAG aponta para outro commit"
fi

remote_tag_commit() {
  git ls-remote --tags origin "refs/tags/$TAG" "refs/tags/$TAG^{}" 2>/dev/null \
    | awk -v peeled="refs/tags/$TAG^{}" '$2 == peeled { print $1; found=1 } END { if (!found) exit 1 }'
}
REMOTE_TAG_COMMIT="$(remote_tag_commit || true)"
[[ -z "$REMOTE_TAG_COMMIT" || "$REMOTE_TAG_COMMIT" == "$COMMIT" ]] || die "a tag remota $TAG aponta para outro commit"

ASSETS=(
  build.json
  cais-x86_64-unknown-linux-musl
  cais-aarch64-unknown-linux-musl
  cais-x86_64-unknown-linux-musl.sig
  cais-aarch64-unknown-linux-musl.sig
  update-x86_64.json
  update-aarch64.json
  install.sh
  sbom.cdx.json
  RELEASE.md
  provenance.intoto.json
  verify-detached-signature.mjs
  verify-provenance.mjs
  SHA256SUMS
  SHA256SUMS.sig
)
ASSET_PATHS=()
for ASSET in "${ASSETS[@]}"; do
  [[ -f "$DIST/$ASSET" && ! -L "$DIST/$ASSET" ]] || die "asset ausente ou symlink: $ASSET"
  ASSET_PATHS+=("$DIST/$ASSET")
done

echo
echo "Tag:      $TAG (anotada)"
echo "Commit:   $COMMIT"
echo "Repo:     $REPOSITORY"
echo "Arquivos: ${#ASSET_PATHS[@]}"
echo "Release:  draft (não publicado)"

if [[ "$DRY_RUN" == "1" ]]; then
  if [[ -n "$LOCAL_TAG_COMMIT" ]]; then
    echo "dry-run: a tag local já existe e aponta para $COMMIT"
  else
    echo "dry-run: criaria a tag anotada $TAG em $COMMIT"
  fi
  if [[ -n "$REMOTE_TAG_COMMIT" ]]; then
    echo "dry-run: a tag remota já existe"
  else
    echo "dry-run: faria git push origin $TAG"
  fi
  echo "dry-run: criaria o draft com gh release create $TAG <15 assets> --draft --verify-tag"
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
if [[ -z "$REMOTE_TAG_COMMIT" ]]; then
  git push origin "$TAG"
fi

REMOTE_TAG_COMMIT="$(remote_tag_commit || true)"
[[ "$REMOTE_TAG_COMMIT" == "$COMMIT" ]] || die "depois do push, a tag remota $TAG não aponta para $COMMIT"

if ! gh release create "$TAG" "${ASSET_PATHS[@]}" \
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
