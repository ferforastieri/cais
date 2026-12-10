#!/usr/bin/env bash
# Instala o Cais em Debian/Ubuntu com systemd, sem rodar como root.
#
# Uso:
#   sudo ./install.sh --binary ./target/release/cais
#   sudo ./install.sh --binary ./cais --root dados:/srv/dados
#   sudo ./install.sh --binary ./cais --root docs:/srv/docs:ro --bind 127.0.0.1:8787
#
# O script é idempotente: não sobrescreve config existente, preserva dados,
# mantém o binário anterior para rollback e só recria a unit principal.

set -euo pipefail

BINARY_SRC=""
BIND="127.0.0.1:8787"
SERVICE_USER="cais"
SERVICE_GROUP="cais"
BIN_PATH="/usr/local/bin/cais"
CONFIG_DIR="/etc/cais"
CONFIG_FILE="/etc/cais/config.toml"
DATA_DIR="/var/lib/cais"
UNIT_DIR="/etc/systemd/system"
UNIT_FILE="$UNIT_DIR/cais.service"
DROPIN_DIR="$UNIT_DIR/cais.service.d"
DROPIN_FILE="$DROPIN_DIR/roots.conf"
NO_START=0
CONFIG_CREATED=0

ROOT_NAMES=()
ROOT_PATHS=()
ROOT_MODES=()

usage() {
  cat <<'EOF'
Instala o Cais em Debian/Ubuntu com systemd.

Uso:
  sudo ./install.sh --binary CAMINHO [opções]

Opções:
  --binary CAMINHO       binário `cais` já compilado (obrigatório se não houver
                         target/release/cais ao lado do script)
  --bind ENDEREÇO:PORTA  escuta padrão 127.0.0.1:8787; use 0.0.0.0:8787 somente
                         atrás de proxy com TLS. Porta 1024-65535.
  --root NOME:CAMINHO[:ro]
                         raiz inicial; pode repetir. Sem --root, usa
                         arquivos:/srv/cais. CAMINHO precisa existir, exceto o
                         padrão, que o instalador cria.
  --no-start             instala e habilita, mas não inicia/reinicia o serviço
  --help                 mostra esta ajuda

O que é criado:
  /usr/local/bin/cais                  binário (guarda .previous para rollback)
  /etc/cais/config.toml                configuração inicial (não sobrescreve)
  /var/lib/cais/                       banco, lixeira e temporários
  /etc/systemd/system/cais.service     unit principal
  /etc/systemd/system/cais.service.d/roots.conf
                                       raízes com escrita liberada

Config e dados nunca são apagados por este script. Para remover o serviço,
use `cais uninstall` (dry-run) e `cais uninstall --yes`.
EOF
}

log() {
  printf '[%s] %s\n' "$1" "$2"
}

die() {
  printf '[falha] %s\n' "$1" >&2
  exit 1
}

require_value() {
  local option="$1"
  local value="${2:-}"
  [[ -n "$value" ]] || die "$option exige um valor"
  printf '%s' "$value"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --binary)
      BINARY_SRC="$(require_value "$1" "${2:-}")"
      shift 2
      ;;
    --bind)
      BIND="$(require_value "$1" "${2:-}")"
      shift 2
      ;;
    --root)
      spec="$(require_value "$1" "${2:-}")"
      shift 2
      name="${spec%%:*}"
      rest="${spec#*:}"
      [[ "$name" != "$spec" && -n "$rest" ]] || die "raiz inválida: $spec (use NOME:CAMINHO[:ro])"
      mode="rw"
      path="$rest"
      if [[ "$rest" == *:ro ]]; then
        mode="ro"
        path="${rest%:ro}"
      fi
      [[ -n "$name" && -n "$path" ]] || die "raiz inválida: $spec"
      [[ "$name" =~ ^[A-Za-z0-9._-]+$ ]] || die "nome de raiz inválido: $name"
      [[ "$path" = /* ]] || die "caminho de raiz precisa ser absoluto: $path"
      [[ "$path" != *'"'* && "$path" != *$'\n'* && "$path" != *'\'* ]] || die "caminho de raiz com caractere não suportado: $path"
      ROOT_NAMES+=("$name")
      ROOT_PATHS+=("$path")
      ROOT_MODES+=("$mode")
      ;;
    --no-start)
      NO_START=1
      shift
      ;;
    --help|-h)
      usage
      exit 0
      ;;
    *)
      die "argumento desconhecido: $1 (use --help)"
      ;;
  esac
done

[[ "$BIND" == *:* ]] || die "bind inválido: use IP:porta, por exemplo 127.0.0.1:8787"
bind_port="${BIND##*:}"
if ! [[ "$bind_port" =~ ^[0-9]+$ ]] || (( bind_port < 1024 || bind_port > 65535 )); then
  die "porta inválida em --bind: use 1024-65535; para 80/443 use um proxy TLS na frente."
fi
[[ "$BIND" != *'"'* && "$BIND" != *$'\n'* ]] || die "bind inválido: $BIND"
[[ "$(id -u)" -eq 0 ]] || die "rode com sudo/root: o instalador cria usuário, diretórios e unit do systemd."

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ -z "$BINARY_SRC" ]]; then
  if [[ -x "$SCRIPT_DIR/target/release/cais" ]]; then
    BINARY_SRC="$SCRIPT_DIR/target/release/cais"
  elif [[ -x "$SCRIPT_DIR/cais" ]]; then
    BINARY_SRC="$SCRIPT_DIR/cais"
  else
    die "binário não encontrado; compile com 'cargo build --release' e passe --binary ./target/release/cais"
  fi
fi
[[ -f "$BINARY_SRC" ]] || die "binário não existe: $BINARY_SRC"
[[ -x "$BINARY_SRC" ]] || die "binário não é executável: $BINARY_SRC"
command -v useradd >/dev/null || die "useradd não encontrado; instale o pacote passwd"
command -v groupadd >/dev/null || die "groupadd não encontrado; instale o pacote passwd"

if [[ ${#ROOT_NAMES[@]} -eq 0 ]]; then
  ROOT_NAMES=("arquivos")
  ROOT_PATHS=("/srv/cais")
  ROOT_MODES=("rw")
fi

log 1/8 "criando usuário e grupo de serviço"
if ! getent group "$SERVICE_GROUP" >/dev/null; then
  groupadd --system "$SERVICE_GROUP"
  log ok "grupo $SERVICE_GROUP criado"
else
  log ok "grupo $SERVICE_GROUP já existe"
fi
if ! getent passwd "$SERVICE_USER" >/dev/null; then
  nologin="/usr/sbin/nologin"
  [[ -x "$nologin" ]] || nologin="/bin/false"
  useradd --system --gid "$SERVICE_GROUP" --home-dir "$DATA_DIR" \
    --no-create-home --shell "$nologin" "$SERVICE_USER"
  log ok "usuário $SERVICE_USER criado"
else
  log ok "usuário $SERVICE_USER já existe"
fi

# A raiz padrão pode ser criada; uma raiz informada pelo operador precisa
# existir (bind mount feito antes).
for index in "${!ROOT_PATHS[@]}"; do
  path="${ROOT_PATHS[$index]}"
  if [[ ! -d "$path" ]]; then
    if [[ "$path" == "/srv/cais" ]]; then
      install -d -m 0750 -o "$SERVICE_USER" -g "$SERVICE_GROUP" "$path"
    else
      die "raiz não existe: $path (monte o bind mount e ajuste o dono/grupo antes)"
    fi
  fi
done

log 2/8 "criando diretórios e protegendo permissões"
install -d -m 0755 -o root -g root /usr/local/bin
install -d -m 0750 -o root -g "$SERVICE_GROUP" "$CONFIG_DIR"
install -d -m 0750 -o "$SERVICE_USER" -g "$SERVICE_GROUP" "$DATA_DIR"
install -d -m 0700 -o "$SERVICE_USER" -g "$SERVICE_GROUP" "$DATA_DIR/trash"
marker_tmp="$DATA_DIR/.cais-data.tmp"
printf 'cais\n' > "$marker_tmp"
chown "$SERVICE_USER:$SERVICE_GROUP" "$marker_tmp"
chmod 0640 "$marker_tmp"
mv -f "$marker_tmp" "$DATA_DIR/.cais-data"

log 3/8 "preservando ou criando configuração"
if [[ -f "$CONFIG_FILE" ]]; then
  chown root:"$SERVICE_GROUP" "$CONFIG_FILE"
  chmod 0640 "$CONFIG_FILE"
  log ok "config preservada: $CONFIG_FILE"
  log aviso "as raízes do config atual não foram alteradas; edite o arquivo e o drop-in para mudar"
else
  umask 077
  {
    printf '# Gerado por install.sh. Edite com cuidado e rode `cais doctor`.\n'
    printf 'bind = "%s"\n' "$BIND"
    printf 'data_dir = "%s"\n' "$DATA_DIR"
    printf 'service_user = "%s"\n' "$SERVICE_USER"
    printf 'cookie_secure = "always"\n'
    printf 'allow_insecure_cookies = false\n'
    printf 'allow_root = false\n'
    printf 'allow_dangerous_roots = false\n'
    printf 'trust_proxy = false\n'
    printf 'log_level = "info"\n'
    printf 'log_format = "text"\n'
    for index in "${!ROOT_NAMES[@]}"; do
      printf '\n[[roots]]\n'
      printf 'name = "%s"\n' "${ROOT_NAMES[$index]}"
      printf 'path = "%s"\n' "${ROOT_PATHS[$index]}"
      if [[ "${ROOT_MODES[$index]}" == "ro" ]]; then
        printf 'read_only = true\n'
      else
        printf 'read_only = false\n'
      fi
    done
  } > "$CONFIG_FILE"
  chown root:"$SERVICE_GROUP" "$CONFIG_FILE"
  chmod 0640 "$CONFIG_FILE"
  CONFIG_CREATED=1
  log ok "config inicial criada: $CONFIG_FILE"
fi

# Raiz rw tem que ser gravável pelo usuário do serviço antes de o serviço
# subir. Não alteramos dono de bind mount do operador; avisamos e seguimos.
# Roda também no upgrade: nesse caso as raízes vêm do config existente.
CHECK_NAMES=("${ROOT_NAMES[@]}")
CHECK_PATHS=("${ROOT_PATHS[@]}")
CHECK_MODES=("${ROOT_MODES[@]}")
if [[ "$CONFIG_CREATED" -eq 0 && -f "$CONFIG_FILE" ]]; then
  CHECK_NAMES=()
  CHECK_PATHS=()
  CHECK_MODES=()
  while IFS=$'\t' read -r mode path name; do
    [[ -n "$path" ]] || continue
    CHECK_MODES+=("$mode")
    CHECK_PATHS+=("$path")
    CHECK_NAMES+=("${name:-raiz}")
  done < <(
    awk '
      function flush() {
        if (in_root && path != "") print mode "\t" path "\t" name
        in_root = 0; name = ""; path = ""; mode = "rw"
      }
      /^[[:space:]]*\[\[roots\]\]/ { flush(); in_root = 1; next }
      /^[[:space:]]*\[/ { flush(); next }
      in_root && /^[[:space:]]*name[[:space:]]*=/ {
        line = $0; sub(/^[^=]*=[[:space:]]*/, "", line); gsub(/^"|"[[:space:]]*$/, "", line); name = line
      }
      in_root && /^[[:space:]]*path[[:space:]]*=/ {
        line = $0; sub(/^[^=]*=[[:space:]]*/, "", line); gsub(/^"|"[[:space:]]*$/, "", line); path = line
      }
      in_root && /^[[:space:]]*read_only[[:space:]]*=[[:space:]]*true/ { mode = "ro" }
      END { flush() }
    ' "$CONFIG_FILE"
  )
  if [[ ${#CHECK_PATHS[@]} -eq 0 ]]; then
    log aviso "não foi possível ler as raízes do config para a checagem de escrita"
  fi
fi

if command -v runuser >/dev/null; then
  for index in "${!CHECK_PATHS[@]}"; do
    if [[ "${CHECK_MODES[$index]}" != "rw" ]]; then
      continue
    fi
    path="${CHECK_PATHS[$index]}"
    if runuser -u "$SERVICE_USER" -- test -w "$path" 2>/dev/null &&
       runuser -u "$SERVICE_USER" -- test -x "$path" 2>/dev/null; then
      log ok "raiz gravável por $SERVICE_USER: $path"
    else
      log aviso "raiz ${CHECK_NAMES[$index]} ($path) não é gravável por $SERVICE_USER; ajuste dono/grupo ou use --no-start e systemctl start depois do chown"
    fi
  done
else
  log aviso "runuser não encontrado; não foi possível conferir escrita nas raízes antes de iniciar"
fi

log 4/8 "instalando binário com rollback"
if [[ -f "$BIN_PATH" ]]; then
  install -m 0755 -o root -g root "$BIN_PATH" "$BIN_PATH.previous"
  log ok "binário anterior guardado em $BIN_PATH.previous"
fi
install -m 0755 -o root -g root "$BINARY_SRC" "$BIN_PATH.new"
mv -f "$BIN_PATH.new" "$BIN_PATH"
log ok "binário instalado: $BIN_PATH"

log 5/8 "escrevendo unit do systemd com hardening e limites"
install -d -m 0755 -o root -g root "$UNIT_DIR"
unit_tmp="$(mktemp)"
dropin_tmp="$(mktemp)"
trap 'rm -f "$unit_tmp" "$dropin_tmp"' EXIT

{
  cat <<EOF
[Unit]
Description=Cais - navegador de arquivos self-hosted
Documentation=file:$CONFIG_FILE
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$SERVICE_USER
Group=$SERVICE_GROUP
ExecStart=$BIN_PATH serve
Environment=CAIS_CONFIG=$CONFIG_FILE
Restart=on-failure
RestartSec=3s
TimeoutStopSec=20s
NoNewPrivileges=true
PrivateTmp=true
PrivateDevices=true
ProtectSystem=strict
ProtectHome=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictSUIDSGID=true
LockPersonality=true
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
CapabilityBoundingSet=
AmbientCapabilities=
UMask=0077
ReadWritePaths=$DATA_DIR
LimitNOFILE=65536
LimitNPROC=4096
LimitCORE=0
TasksMax=512
MemoryMax=1G

[Install]
WantedBy=multi-user.target
EOF
} > "$unit_tmp"

install -m 0644 -o root -g root "$unit_tmp" "$UNIT_FILE"
log ok "unit instalada: $UNIT_FILE"

log 6/8 "declarando raízes com escrita no drop-in"
install -d -m 0755 -o root -g root "$DROPIN_DIR"
if [[ -f "$DROPIN_FILE" ]]; then
  log ok "drop-in preservado: $DROPIN_FILE"
else
  {
    printf '# Raízes com escrita liberada. ProtectSystem=strict bloqueia o resto.\n'
    printf '# Raízes read-only não entram aqui; o bind mount ro=1 e o app cuidam disso.\n'
    printf '[Service]\n'
    for index in "${!ROOT_NAMES[@]}"; do
      if [[ "${ROOT_MODES[$index]}" == "rw" ]]; then
        path="${ROOT_PATHS[$index]}"
        printf 'ReadWritePaths="%s"\n' "${path//%/%%}"
      fi
    done
  } > "$dropin_tmp"
  install -m 0644 -o root -g root "$dropin_tmp" "$DROPIN_FILE"
  log ok "drop-in criado: $DROPIN_FILE"
fi

fail_service() {
  log falha "o serviço não iniciou ou não ficou ativo"
  log aviso "veja o log: journalctl -u cais -n 50 --no-pager"
  if [[ -f "$BIN_PATH.previous" ]]; then
    log aviso "rollback: systemctl stop cais && install -m 0755 $BIN_PATH.previous $BIN_PATH && systemctl start cais"
  fi
  exit 1
}

log 7/8 "recarregando o systemd"
if command -v systemctl >/dev/null && [[ -d /run/systemd/system ]]; then
  systemctl daemon-reload
  systemctl enable cais >/dev/null
  log ok "serviço habilitado"
  if [[ "$NO_START" -eq 1 ]]; then
    log aviso "--no-start: o serviço não foi iniciado nem reiniciado"
  else
    if ! systemctl restart cais; then
      fail_service
    fi
    log ok "serviço reiniciado"
  fi
else
  log aviso "systemd não está rodando; unit criada, mas o serviço não foi habilitado/iniciado"
fi

log 8/8 "conferindo o serviço"
if command -v systemctl >/dev/null && [[ -d /run/systemd/system && "$NO_START" -eq 0 ]]; then
  active=0
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    if systemctl is-active --quiet cais; then
      active=1
      break
    fi
    sleep 1
  done
  if [[ "$active" -ne 1 ]]; then
    fail_service
  fi
  log ok "serviço ativo"
else
  log aviso "verificação de serviço ativo pulada"
fi

roots_summary="${ROOT_NAMES[*]}"
if [[ "$CONFIG_CREATED" -eq 0 ]]; then
  roots_summary="preservadas no config (veja cais status)"
fi

cat <<EOF

Instalação concluída.
  binário:  $BIN_PATH
  config:   $CONFIG_FILE (preservada em upgrades)
  dados:    $DATA_DIR (preservado em upgrades e no uninstall padrão)
  unit:     $UNIT_FILE
  raízes:   $roots_summary
  rollback: systemctl stop cais && install -m 0755 $BIN_PATH.previous $BIN_PATH && systemctl start cais
  remoção:  cais uninstall          (mostra o plano)
            cais uninstall --yes    (remove serviço e binário, preserva config/dados)
EOF
