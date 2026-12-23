#!/usr/bin/env bash
# Fallback local: baixa o artefato de um run do CI, confere o digest publicado
# pelo GitHub e assina com os mesmos assinadores Node do pipeline.
#
# Uso:
#   scripts/release-sign.sh --run-id 123456 --key /caminho/seguro/chave
#   scripts/release-sign.sh --zip ./cais-release.zip --artifact-sha256 <hex> \
#     --key /caminho/seguro/chave
#
# A chave nunca é passada ao binário do artefato; o pipeline é o fluxo
# principal e este script serve para publicação manual de emergência.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUN_ID=""
ZIP=""
ZIP_SHA=""
KEY=""
OUTPUT=""

die() {
  echo "erro: $*" >&2
  exit 1
}

usage() {
  sed -n '2,11p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --run-id) RUN_ID="${2:-}"; shift 2 ;;
    --zip) ZIP="${2:-}"; shift 2 ;;
    --artifact-sha256) ZIP_SHA="${2:-}"; shift 2 ;;
    --key) KEY="${2:-}"; shift 2 ;;
    --output) OUTPUT="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die "argumento desconhecido: $1" ;;
  esac
done

[[ -n "$KEY" ]] || die "faltou --key"
[[ -f "$KEY" ]] || die "chave não encontrada"
[[ ! -L "$KEY" ]] || die "a chave não pode ser um symlink"
[[ "$(stat -c %a "$KEY")" == "600" || "$(stat -c %a "$KEY")" == "400" ]] || die "a chave precisa ter modo 0600 ou 0400"
[[ "$(stat -c %s "$KEY")" == "32" ]] || die "a chave precisa ter 32 bytes"
command -v node >/dev/null || die "node não encontrado"
command -v unzip >/dev/null || die "unzip não encontrado"

if [[ -n "$RUN_ID" ]]; then
  [[ -z "$ZIP" ]] || die "use --run-id ou --zip, não os dois"
  command -v gh >/dev/null || die "gh não encontrado"
  REPO="$(gh repo view --json nameWithOwner -q .nameWithOwner)"
  [[ "$(gh api "repos/$REPO/actions/runs/$RUN_ID" --jq .conclusion)" == "success" ]] || die "o run $RUN_ID não terminou com sucesso"
  ARTIFACT_JSON="$(gh api "repos/$REPO/actions/runs/$RUN_ID/artifacts?per_page=100")"
  ARTIFACT_ID="$(printf '%s' "$ARTIFACT_JSON" | node -e '
    let data = ""
    process.stdin.on("data", (c) => { data += c })
    process.stdin.on("end", () => {
      const list = JSON.parse(data).artifacts ?? []
      const found = list.filter((a) => a.name === "cais-release")
      if (found.length !== 1) process.exit(2)
      process.stdout.write(String(found[0].id))
    })
  ')" || die "artefato cais-release não encontrado no run $RUN_ID"
  DIGEST="$(printf '%s' "$ARTIFACT_JSON" | node -e '
    let data = ""
    process.stdin.on("data", (c) => { data += c })
    process.stdin.on("end", () => {
      const list = JSON.parse(data).artifacts ?? []
      const found = list.filter((a) => a.name === "cais-release")
      if (found.length !== 1) process.exit(2)
      process.stdout.write(String(found[0].digest ?? ""))
    })
  ')"
  [[ "$DIGEST" == sha256:* ]] || die "o artifact não tem digest sha256"
  ZIP_SHA="${DIGEST#sha256:}"
  TMP="$(mktemp -d)"
  trap 'rm -rf "$TMP"' EXIT
  ZIP="$TMP/cais-release.zip"
  gh api "repos/$REPO/actions/artifacts/$ARTIFACT_ID/zip" > "$ZIP"
  [[ -z "$OUTPUT" ]] && OUTPUT="$HOME/cais-release-signed-$RUN_ID"
else
  [[ -n "$ZIP" && -f "$ZIP" ]] || die "faltou --zip"
  [[ "$ZIP_SHA" =~ ^[0-9a-f]{64}$ ]] || die "com --zip, informe --artifact-sha256 de 64 hex"
  TMP="$(mktemp -d)"
  trap 'rm -rf "$TMP"' EXIT
fi

ACTUAL_SHA="$(sha256sum "$ZIP" | cut -d' ' -f1)"
[[ "$ACTUAL_SHA" == "$ZIP_SHA" ]] || die "digest do artefato não confere (esperado $ZIP_SHA, achei $ACTUAL_SHA)"

SRC="$TMP/src"
WORK="$TMP/work"
mkdir -p "$SRC" "$WORK"
unzip -q "$ZIP" -d "$SRC"
cp -a "$SRC/." "$WORK/"

cd "$ROOT"
BUILD_COMMIT="$(node -p "JSON.parse(require('fs').readFileSync('$WORK/build.json','utf8')).commit")"
[[ "$BUILD_COMMIT" == "$(git rev-parse HEAD)" ]] || die "faça checkout do commit $BUILD_COMMIT antes de assinar"
[[ -z "$(git status --porcelain)" ]] || die "o checkout tem mudanças locais"
git fetch --quiet origin main
git merge-base --is-ancestor "$BUILD_COMMIT" origin/main || die "o commit $BUILD_COMMIT não está em origin/main"
[[ -n "$OUTPUT" ]] || die "faltou --output"
case "$OUTPUT" in
  "$ROOT"/*) die "a saída não pode ficar dentro do repositório" ;;
esac
[[ ! -e "$OUTPUT" || -z "$(ls -A "$OUTPUT" 2>/dev/null)" ]] || die "a saída já existe e não está vazia: $OUTPUT"
case "$KEY" in
  "$WORK"/*|"$OUTPUT"/*) die "a chave não pode ficar dentro do artefato ou da saída" ;;
esac

PUBLIC_KEY="$(sed -n '/UPDATE_PUBLIC_KEY_HEX/,/;/p' api/src/update.rs | grep -oE '[0-9a-f]{64}' | head -n1)"
[[ "${#PUBLIC_KEY}" == "64" ]] || die "chave pública de produção não encontrada"

scripts/sign-release-dist.sh --dist "$WORK" --key "$KEY" --public-key "$PUBLIC_KEY"

mkdir -p "$OUTPUT"
cp -a "$WORK/." "$OUTPUT/"
scripts/verify-release-dist.sh --dist "$OUTPUT" --public-key "$PUBLIC_KEY" >/dev/null

echo "dist assinado no fallback local: $OUTPUT"
