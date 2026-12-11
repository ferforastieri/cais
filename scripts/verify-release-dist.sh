#!/usr/bin/env bash
# Verifica um dist assinado sem executar o binário do artefato.
#
# Uso:
#   scripts/verify-release-dist.sh --dist DIR --public-key HEX
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIST=""
PUBLIC_KEY=""

die() {
  echo "erro: $*" >&2
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dist) DIST="${2:-}"; shift 2 ;;
    --public-key) PUBLIC_KEY="${2:-}"; shift 2 ;;
    -h|--help)
      sed -n '2,5p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) die "argumento desconhecido: $1" ;;
  esac
done

[[ -d "$DIST" ]] || die "dist inválido: $DIST"
[[ "$PUBLIC_KEY" =~ ^[0-9a-f]{64}$ ]] || die "--public-key precisa ter 64 dígitos hexadecimais"
DIST="$(cd "$DIST" && pwd)"
cd "$ROOT"

[[ -f "$DIST/SHA256SUMS" ]] || die "SHA256SUMS não encontrado"
[[ -f "$DIST/SHA256SUMS.sig" ]] || die "SHA256SUMS.sig não encontrado"
[[ -f "$DIST/provenance.intoto.json" ]] || die "provenance.intoto.json não encontrado"
[[ -f "$DIST/build.json" ]] || die "build.json não encontrado"

ALLOWED=(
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

echo "==> Verificando assinatura do SHA256SUMS"
node scripts/verify-detached-signature.mjs \
  --file "$DIST/SHA256SUMS" \
  --signature "$DIST/SHA256SUMS.sig" \
  --public-key "$PUBLIC_KEY" >/dev/null

echo "==> Verificando checksums"
( cd "$DIST" && sha256sum -c SHA256SUMS >/dev/null )

echo "==> Conferindo manifestos contra os binários"
for ARCH in x86_64 aarch64; do
  node -e '
    const fs = require("fs")
    const crypto = require("crypto")
    const [manifestPath, binaryPath, arch, version, tag] = process.argv.slice(1)
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"))
    const payload = manifest.payload ?? {}
    if (payload.schema !== 1) throw new Error("schema inválido")
    if (payload.architecture !== arch) throw new Error("arquitetura não bate")
    if (payload.version !== version) throw new Error("versão não bate com build.json")
    const bytes = fs.readFileSync(binaryPath)
    const sha = crypto.createHash("sha256").update(bytes).digest("hex")
    if (payload.sha256 !== sha) throw new Error("sha256 não bate com o binário")
    if (payload.size !== bytes.length) throw new Error("size não bate com o binário")
    if (!String(payload.url).endsWith(`/${tag}/cais-${arch}-unknown-linux-musl`)) {
      throw new Error("url do manifesto não aponta para a tag e o asset")
    }
  ' "$DIST/update-${ARCH}.json" "$DIST/cais-${ARCH}-unknown-linux-musl" "$ARCH" \
    "$(node -p "JSON.parse(require('fs').readFileSync('$DIST/build.json','utf8')).version")" \
    "$(node -p "JSON.parse(require('fs').readFileSync('$DIST/build.json','utf8')).tag")" \
    || die "manifesto de $ARCH não corresponde ao binário"
done

echo "==> Conferindo proveniência contra build.json"
node -e '
  const fs = require("fs")
  const [dist] = process.argv.slice(1)
  const build = JSON.parse(fs.readFileSync(`${dist}/build.json`, "utf8"))
  const statement = JSON.parse(fs.readFileSync(`${dist}/provenance.intoto.json`, "utf8"))
  const params = statement.predicate?.buildDefinition?.externalParameters ?? {}
  if (params.commit !== build.commit) throw new Error("commit da proveniência não bate")
  if (params.repository !== build.repository) throw new Error("repositório da proveniência não bate")
  if (params.run_id !== build.run_id) throw new Error("run_id da proveniência não bate")
  if (params.workflow?.path !== build.workflow) throw new Error("workflow da proveniência não bate")
' "$DIST" || die "proveniência não corresponde ao build.json"

echo "==> Verificando assinaturas dos binários"
for ARCH in x86_64 aarch64; do
  node scripts/verify-detached-signature.mjs \
    --file "$DIST/cais-${ARCH}-unknown-linux-musl" \
    --signature "$DIST/cais-${ARCH}-unknown-linux-musl.sig" \
    --public-key "$PUBLIC_KEY" >/dev/null
done

echo "==> Verificando manifestos"
for ARCH in x86_64 aarch64; do
  node scripts/verify-update-manifest.mjs \
    --manifest "$DIST/update-${ARCH}.json" \
    --public-key "$PUBLIC_KEY" >/dev/null
done

echo "==> Verificando proveniência"
node scripts/verify-provenance.mjs \
  --statement "$DIST/provenance.intoto.json" \
  --base-dir "$DIST" \
  --public-key "$PUBLIC_KEY" >/dev/null

echo "dist verificado: $DIST"
