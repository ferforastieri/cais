#!/usr/bin/env bash
# Assina um dist de release usando somente os assinadores Node revisados.
#
# Uso:
#   scripts/sign-release-dist.sh --dist DIR --key CHAVE --public-key HEX
#
# O binário do artefato é tratado como dado: nunca recebe a chave nem decide o
# que será assinado. O dist precisa ter SHA256SUMS e manifestos sem assinatura.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIST=""
KEY=""
PUBLIC_KEY=""

die() {
  echo "erro: $*" >&2
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dist) DIST="${2:-}"; shift 2 ;;
    --key) KEY="${2:-}"; shift 2 ;;
    --public-key) PUBLIC_KEY="${2:-}"; shift 2 ;;
    -h|--help)
      sed -n '2,8p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) die "argumento desconhecido: $1" ;;
  esac
done

[[ -d "$DIST" ]] || die "dist inválido: $DIST"
[[ -f "$KEY" ]] || die "chave não encontrada: $KEY"
[[ ! -L "$KEY" ]] || die "a chave não pode ser um symlink"
[[ "$(stat -c %a "$KEY")" == "600" || "$(stat -c %a "$KEY")" == "400" ]] || die "a chave precisa ter modo 0600 ou 0400"
[[ "$(stat -c %s "$KEY")" == "32" ]] || die "a chave precisa ter 32 bytes"
[[ "$PUBLIC_KEY" =~ ^[0-9a-f]{64}$ ]] || die "--public-key precisa ter 64 dígitos hexadecimais"

command -v node >/dev/null || die "node não encontrado"
command -v sha256sum >/dev/null || die "sha256sum não encontrado"

DIST="$(cd "$DIST" && pwd)"
cd "$ROOT"

read_build_raw() {
  node -e '
    const fs = require("fs")
    const build = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
    process.stdout.write(String(build[process.argv[2]] ?? ""))
  ' "$DIST/build.json" "$1"
}

case "$KEY" in
  "$DIST"/*) die "a chave não pode estar dentro do dist" ;;
esac
[[ -d "$ROOT/scripts" ]] || die "scripts de assinatura não encontrados"
[[ -f "$ROOT/install.sh" ]] || die "install.sh do checkout não encontrado"

[[ -f "$DIST/build.json" ]] || die "build.json não encontrado"
[[ -f "$DIST/SHA256SUMS" ]] || die "SHA256SUMS não encontrado"
[[ -f "$DIST/provenance.unsigned.json" ]] || die "provenance.unsigned.json não encontrado"
[[ ! -e "$DIST/SHA256SUMS.sig" ]] || die "o dist já está assinado"
[[ ! -e "$DIST/provenance.intoto.json" ]] || die "o dist já tem proveniência assinada"

ALLOWED=(
  build.json
  cais-x86_64-unknown-linux-musl
  cais-aarch64-unknown-linux-musl
  install.sh
  sbom.cdx.json
  RELEASE.md
  provenance.unsigned.json
  update-x86_64.json
  update-aarch64.json
  verify-detached-signature.mjs
  verify-provenance.mjs
  SHA256SUMS
)
while IFS= read -r -d '' ENTRY; do
  NAME="$(basename "$ENTRY")"
  [[ -L "$ENTRY" ]] && die "symlink no dist: $NAME"
  [[ -f "$ENTRY" ]] || die "entrada não regular no dist: $NAME"
  FOUND=0
  for ITEM in "${ALLOWED[@]}"; do
    [[ "$NAME" == "$ITEM" ]] && FOUND=1
  done
  [[ "$FOUND" == "1" ]] || die "arquivo extra no dist: $NAME"
done < <(find "$DIST" -mindepth 1 -maxdepth 1 -print0)

cmp -s "$DIST/install.sh" "$ROOT/install.sh" || die "install.sh do dist difere do checkout"
for FILE in verify-detached-signature.mjs verify-provenance.mjs; do
  cmp -s "$DIST/$FILE" "$ROOT/scripts/$FILE" || die "$FILE do dist difere do checkout"
done

BUILD_COMMIT="$(read_build_raw commit)"
[[ "$BUILD_COMMIT" == "$(git rev-parse HEAD)" ]] || die "build.json é do commit $BUILD_COMMIT, checkout em $(git rev-parse HEAD)"

read_build() {
  read_build_raw "$1"
}
VERSION="$(read_build version)"
TAG="$(read_build tag)"
REPOSITORY="$(read_build repository)"
RUN_ID="$(read_build run_id)"
WORKFLOW="$(read_build workflow)"
[[ "$TAG" == "v$VERSION" ]] || die "tag $TAG não bate com a versão $VERSION"

echo "==> Conferindo manifestos contra os binários"
for ARCH in x86_64 aarch64; do
  MANIFEST="$DIST/update-${ARCH}.json"
  BINARY="$DIST/cais-${ARCH}-unknown-linux-musl"
  [[ -f "$MANIFEST" && -f "$BINARY" ]] || die "manifesto ou binário ausente para $ARCH"
  node -e '
    const fs = require("fs")
    const crypto = require("crypto")
    const [manifestPath, binaryPath, arch, version, tag] = process.argv.slice(1)
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"))
    const payload = manifest.payload ?? {}
    if (manifest.signature !== "") throw new Error("manifesto já tem assinatura")
    if (payload.schema !== 1) throw new Error("schema inválido")
    if (payload.architecture !== arch) throw new Error("arquitetura não bate com o arquivo")
    if (payload.version !== version) throw new Error("versão não bate com build.json")
    const bytes = fs.readFileSync(binaryPath)
    const sha = crypto.createHash("sha256").update(bytes).digest("hex")
    if (payload.sha256 !== sha) throw new Error("sha256 não bate com o binário")
    if (payload.size !== bytes.length) throw new Error("size não bate com o binário")
    if (!String(payload.url).endsWith(`/${tag}/cais-${arch}-unknown-linux-musl`)) {
      throw new Error("url do manifesto não aponta para a tag e o asset")
    }
  ' "$MANIFEST" "$BINARY" "$ARCH" "$VERSION" "$TAG" || die "manifesto de $ARCH não corresponde ao binário"
done

echo "==> Conferindo proveniência contra build.json"
node -e '
  const fs = require("fs")
  const [statementPath, commit, repository, runId, workflow] = process.argv.slice(1)
  const statement = JSON.parse(fs.readFileSync(statementPath, "utf8"))
  if (statement.signature) throw new Error("proveniência já assinada")
  const params = statement.predicate?.buildDefinition?.externalParameters ?? {}
  if (params.commit !== commit) throw new Error("commit da proveniência não bate")
  if (params.repository !== repository) throw new Error("repositório da proveniência não bate")
  if (params.run_id !== runId) throw new Error("run_id da proveniência não bate")
  if (params.workflow?.path !== workflow) throw new Error("workflow da proveniência não bate")
' "$DIST/provenance.unsigned.json" "$(read_build commit)" "$REPOSITORY" "$RUN_ID" "$WORKFLOW" \
  || die "proveniência não corresponde ao build.json"

echo "==> Conferindo o dist sem assinatura de $TAG"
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
  SIGNED_PUBLIC="$(sed -n 's/^public_key: //p' "$LOG" | tail -n1)"
  rm -f "$LOG"
  [[ "$SIGNED_PUBLIC" == "$PUBLIC_KEY" ]] || die "a chave não é a esperada"
  node scripts/verify-detached-signature.mjs \
    --file "$BINARY" \
    --signature "$DIST/cais-${ARCH}-unknown-linux-musl.sig" \
    --public-key "$PUBLIC_KEY" >/dev/null
done

echo "==> Assinando manifestos"
for ARCH in x86_64 aarch64; do
  MANIFEST="$DIST/update-${ARCH}.json"
  [[ -f "$MANIFEST" ]] || die "manifesto ausente: $MANIFEST"
  TMP="$(mktemp)"
  LOG="$(mktemp)"
  node scripts/sign-update-manifest.mjs \
    --manifest "$MANIFEST" --key "$KEY" --output "$TMP" > "$LOG"
  SIGNED_PUBLIC="$(sed -n 's/^public_key: //p' "$LOG" | tail -n1)"
  rm -f "$LOG"
  [[ "$SIGNED_PUBLIC" == "$PUBLIC_KEY" ]] || die "a chave não é a esperada"
  node scripts/verify-update-manifest.mjs --manifest "$TMP" --public-key "$PUBLIC_KEY" >/dev/null
  mv "$TMP" "$MANIFEST"
done

echo "==> Assinando proveniência"
LOG="$(mktemp)"
node scripts/sign-provenance.mjs \
  --statement "$DIST/provenance.unsigned.json" \
  --key "$KEY" \
  --output "$DIST/provenance.intoto.json" > "$LOG"
SIGNED_PUBLIC="$(sed -n 's/^public_key: //p' "$LOG" | tail -n1)"
rm -f "$LOG"
[[ "$SIGNED_PUBLIC" == "$PUBLIC_KEY" ]] || die "a chave não é a esperada"
node scripts/verify-provenance.mjs \
  --statement "$DIST/provenance.intoto.json" \
  --base-dir "$DIST" --public-key "$PUBLIC_KEY" >/dev/null
rm -f "$DIST/provenance.unsigned.json"

echo "==> Refazendo SHA256SUMS e assinando"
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
  [[ -f "$DIST/$FILE" ]] || die "arquivo ausente: $FILE"
done
( cd "$DIST" && sha256sum "${FILES[@]}" > SHA256SUMS )
node scripts/sign-release-binary.mjs \
  --key "$KEY" \
  --input "$DIST/SHA256SUMS" \
  --output "$DIST/SHA256SUMS.sig" >/dev/null

echo "==> Verificação final"
scripts/verify-release-dist.sh --dist "$DIST" --public-key "$PUBLIC_KEY" >/dev/null

echo "dist assinado e verificado: $DIST"
