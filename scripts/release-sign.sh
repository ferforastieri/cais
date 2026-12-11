#!/usr/bin/env bash
# Assina um artefato de release gerado pelo workflow `release` (sem assinatura).
#
# Uso:
#   scripts/release-sign.sh --artifact ./cais-release --key /caminho/seguro/chave
#
# O script confere os checksums do CI, assina manifestos, binários, proveniência
# e SHA256SUMS com a chave Ed25519 local, e deixa a pasta pronta para
# scripts/release-publish.sh. A chave não é copiada nem sai do caminho informado.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ARTIFACT=""
KEY=""

usage() {
  sed -n '2,10p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

die() {
  echo "erro: $*" >&2
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --artifact)
      [[ $# -ge 2 ]] || die "--artifact precisa de um diretório"
      ARTIFACT="$2"
      shift 2
      ;;
    --key)
      [[ $# -ge 2 ]] || die "--key precisa de um arquivo"
      KEY="$2"
      shift 2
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

[[ -n "$ARTIFACT" ]] || die "faltou --artifact"
[[ -n "$KEY" ]] || die "faltou --key"
[[ -d "$ARTIFACT" ]] || die "artefato não é um diretório: $ARTIFACT"
[[ -f "$KEY" ]] || die "chave não encontrada: $KEY"
[[ ! -L "$KEY" ]] || die "a chave não pode ser um symlink"

KEY_MODE="$(stat -c %a "$KEY")"
[[ "$KEY_MODE" == "600" || "$KEY_MODE" == "400" ]] || die "a chave precisa ter modo 0600 ou 0400 (achei $KEY_MODE)"
[[ "$(stat -c %s "$KEY")" == "32" ]] || die "a chave precisa ter 32 bytes"

command -v node >/dev/null || die "node não encontrado"
command -v sha256sum >/dev/null || die "sha256sum não encontrado"
command -v git >/dev/null || die "git não encontrado"

DIST="$(cd "$ARTIFACT" && pwd)"
cd "$ROOT"

read_build() {
  node -e '
    const fs = require("fs")
    const build = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
    process.stdout.write(String(build[process.argv[2]] ?? ""))
  ' "$DIST/build.json" "$1"
}

[[ -f "$DIST/build.json" ]] || die "build.json não encontrado no artefato"
[[ ! -e "$DIST/SHA256SUMS.sig" ]] || die "o artefato já tem SHA256SUMS.sig; use o build sem assinatura"
[[ ! -e "$DIST/provenance.intoto.json" ]] || die "o artefato já tem provenance.intoto.json; use o build sem assinatura"

VERSION="$(read_build version)"
TAG="$(read_build tag)"
COMMIT="$(read_build commit)"
REPOSITORY="$(read_build repository)"
WORKFLOW="$(read_build workflow)"
RUN_ID="$(read_build run_id)"

[[ "$TAG" == "v$VERSION" ]] || die "tag $TAG não bate com a versão $VERSION"
[[ "$(node -p "require('./package.json').version")" == "$VERSION" ]] || die "o checkout não está na versão $VERSION"
[[ "$(git rev-parse HEAD)" == "$COMMIT" ]] || die "HEAD não é o commit construído $COMMIT; faça checkout dele antes de assinar"
[[ -z "$(git status --porcelain)" ]] || die "o checkout tem mudanças locais; assine a partir do commit limpo $COMMIT"
CURRENT_REPO="$(gh repo view --json nameWithOwner -q .nameWithOwner 2>/dev/null || true)"
[[ -z "$CURRENT_REPO" || "$CURRENT_REPO" == "$REPOSITORY" ]] || die "o artefato é de $REPOSITORY, mas o checkout aponta para $CURRENT_REPO"

EXPECTED_PUBLIC_KEY="$(sed -n '/UPDATE_PUBLIC_KEY_HEX/,/;/p' api/src/update.rs | grep -oE '[0-9a-f]{64}' | head -n1)"
[[ "${#EXPECTED_PUBLIC_KEY}" == "64" ]] || die "não encontrei a chave pública esperada em api/src/update.rs"

SIGNER="$DIST/cais-x86_64-unknown-linux-musl"
[[ -f "$SIGNER" ]] || die "binário x86_64 não encontrado no artefato"
chmod 0755 "$SIGNER"

echo "==> Conferindo o artefato sem assinatura de $TAG ($COMMIT)"
( cd "$DIST" && sha256sum -c SHA256SUMS >/dev/null )

echo "==> Assinando binários"
for ARCH in x86_64 aarch64; do
  BINARY="$DIST/cais-${ARCH}-unknown-linux-musl"
  [[ -f "$BINARY" ]] || die "binário ausente: $BINARY"
  LOG="$(mktemp)"
  node scripts/sign-release-binary.mjs \
    --key "$KEY" \
    --input "$BINARY" \
    --output "$DIST/cais-${ARCH}-unknown-linux-musl.sig" > "$LOG"
  PUBLIC="$(sed -n 's/^public_key: //p' "$LOG" | tail -n1)"
  rm -f "$LOG"
  [[ "$PUBLIC" == "$EXPECTED_PUBLIC_KEY" ]] || die "a chave não é a chave pública de produção"
done

echo "==> Assinando manifestos"
for ARCH in x86_64 aarch64; do
  MANIFEST="$DIST/update-${ARCH}.json"
  [[ -f "$MANIFEST" ]] || die "manifesto ausente: $MANIFEST"
  TMP="$(mktemp)"
  "$SIGNER" update sign \
    --manifest "$MANIFEST" \
    --key-file "$KEY" \
    --out "$TMP" >/dev/null
  mv "$TMP" "$MANIFEST"
  "$SIGNER" update verify --manifest "$MANIFEST" >/dev/null
done

echo "==> Assinando proveniência"
LOG="$(mktemp)"
node scripts/sign-provenance.mjs \
  --statement "$DIST/provenance.unsigned.json" \
  --key "$KEY" \
  --output "$DIST/provenance.intoto.json" > "$LOG"
PUBLIC="$(sed -n 's/^public_key: //p' "$LOG" | tail -n1)"
rm -f "$LOG"
[[ "$PUBLIC" == "$EXPECTED_PUBLIC_KEY" ]] || die "a chave não é a chave pública de produção"
node scripts/verify-provenance.mjs \
  --statement "$DIST/provenance.intoto.json" \
  --base-dir "$DIST" >/dev/null

echo "==> Refazendo SHA256SUMS e assinando"
rm -f "$DIST/provenance.unsigned.json"
FILES=(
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
)
for FILE in "${FILES[@]}"; do
  [[ -f "$DIST/$FILE" ]] || die "arquivo ausente para o SHA256SUMS: $FILE"
done
( cd "$DIST" && sha256sum "${FILES[@]}" > SHA256SUMS )

node scripts/sign-release-binary.mjs \
  --key "$KEY" \
  --input "$DIST/SHA256SUMS" \
  --output "$DIST/SHA256SUMS.sig" >/dev/null

echo "==> Verificação final"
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

echo
echo "Pronto: artefato assinado em $DIST"
echo "Tag: $TAG  commit: $COMMIT  run: $RUN_ID  workflow: $WORKFLOW"
echo "Próximo passo: scripts/release-publish.sh --dist $DIST --dry-run"
