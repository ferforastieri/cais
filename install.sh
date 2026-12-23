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
ENV_FILE="/etc/cais/cais.env"
DATA_DIR="/var/lib/cais"
UNIT_DIR="/etc/systemd/system"
UNIT_FILE="$UNIT_DIR/cais.service"
UPDATE_UNIT_FILE="$UNIT_DIR/cais-update.service"
UPDATE_TIMER_FILE="$UNIT_DIR/cais-update.timer"
DROPIN_DIR="$UNIT_DIR/cais.service.d"
DROPIN_FILE="$DROPIN_DIR/roots.conf"
UPDATE_STATE_DIR="/var/lib/cais-update"
NO_START=0
CONFIG_CREATED=0
MAX_HEALTH_RESPONSE=8192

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
  --bind ENDEREÇO:PORTA  escuta padrão 127.0.0.1:8787; use um IPv4, 0.0.0.0
                         ou [IPv6], atrás de proxy com TLS. Porta 1024-65535.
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
  /var/lib/cais-update/                estado e binário em trânsito (root)
  /etc/systemd/system/cais.service     unit principal
  /etc/systemd/system/cais-update.service
                                       aplica atualização assinada como root
  /etc/systemd/system/cais-update.timer
                                       checagem periódica de atualização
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
bind_host="${BIND%:*}"
bind_port="${BIND##*:}"
if [[ "$bind_host" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]]; then
  IFS=. read -r octet_a octet_b octet_c octet_d <<< "$bind_host"
  for octet in "$octet_a" "$octet_b" "$octet_c" "$octet_d"; do
    (( octet <= 255 )) || die "host inválido em --bind: $bind_host (octeto acima de 255)"
  done
elif [[ "$bind_host" =~ ^\[[0-9a-fA-F:]+\]$ ]]; then
  :
else
  die "host inválido em --bind: use um IPv4, 0.0.0.0 ou [IPv6], não '$bind_host'."
fi
if ! [[ "$bind_port" =~ ^[0-9]+$ ]] || (( bind_port < 1024 || bind_port > 65535 )); then
  die "porta inválida em --bind: use 1024-65535; para 80/443 use um proxy TLS na frente."
fi
[[ "$BIND" != *'"'* && "$BIND" != *$'\n'* ]] || die "bind inválido: $BIND"
[[ "$(id -u)" -eq 0 ]] || die "rode com sudo/root: o instalador cria usuário, diretórios e unit do systemd."

# Um upgrade não pode ter o updater rodando em paralelo com a troca do binário.
if command -v systemctl >/dev/null && [[ -d /run/systemd/system ]]; then
  systemctl stop cais-update.timer cais-update.service >/dev/null 2>&1 || true
fi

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
command -v runuser >/dev/null || die "runuser não encontrado; instale o pacote util-linux"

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
if [[ -L "$DATA_DIR" ]]; then
  die "$DATA_DIR é symlink; remova o link antes de instalar"
fi
install -d -m 0750 -o "$SERVICE_USER" -g "$SERVICE_GROUP" "$DATA_DIR"

# Estado da atualização: root-only, fora do data_dir do serviço. O updater
# recusa o diretório se ele não for do root ou for gravável por grupo/outros.
if [[ -L "$UPDATE_STATE_DIR" ]]; then
  die "$UPDATE_STATE_DIR é symlink; remova o link antes de instalar"
fi
install -d -m 0755 -o root -g root "$UPDATE_STATE_DIR"
chown root:root "$UPDATE_STATE_DIR"
chmod 0755 "$UPDATE_STATE_DIR"

# Mesma regra do purge em api/src/cli.rs: os ancestrais acima do data_dir
# precisam ser do root e não graváveis por grupo/outros. Sticky só aceita uma
# entrada logo abaixo que também seja do root.
ancestor_mode_is_safe() {
  local parent_uid="$1" parent_mode="$2" child_uid="$3" child_is_symlink="$4"
  local sticky other_writable
  if [[ "$parent_uid" == "0" ]] && (( (0$parent_mode & 022) == 0 )); then
    return 0
  fi
  sticky=$(( 0$parent_mode & 01000 ))
  other_writable=$(( 0$parent_mode & 002 ))
  if [[ "$sticky" -ne 0 && "$parent_uid" == "0" && "$other_writable" -ne 0 &&
    "$child_uid" == "0" && "$child_is_symlink" == "0" ]]; then
    return 0
  fi
  return 1
}

data_dir_ancestors_are_safe() {
  local current="$1" parent parent_uid parent_mode child_uid child_is_symlink
  while [[ "$current" != "/" ]]; do
    parent="$(dirname -- "$current")"
    [[ -d "$parent" ]] || return 1
    parent_uid="$(stat -c '%u' "$parent" 2>/dev/null)" || return 1
    parent_mode="$(stat -c '%a' "$parent" 2>/dev/null)" || return 1
    child_uid="$(stat -c '%u' "$current" 2>/dev/null)" || return 1
    child_is_symlink=0
    [[ -L "$current" ]] && child_is_symlink=1
    ancestor_mode_is_safe "$parent_uid" "$parent_mode" "$child_uid" "$child_is_symlink" ||
      return 1
    current="$parent"
  done
  return 0
}

ensure_trash_dir() {
  local trash="$DATA_DIR/trash"
  local temp
  if [[ -L "$trash" ]]; then
    die "$trash é symlink; remova o link antes de instalar"
  fi
  if [[ -e "$trash" && ! -d "$trash" ]]; then
    die "$trash existe e não é diretório"
  fi
  if [[ -d "$trash" ]]; then
    local owner mode
    owner="$(stat -c '%u' "$trash" 2>/dev/null || echo '?')"
    mode="$(stat -c '%a' "$trash" 2>/dev/null || echo '?')"
    if [[ "$owner" != "$(id -u "$SERVICE_USER")" || "$mode" != "700" ]]; then
      log aviso "$trash existente não é $SERVICE_USER:700; ajuste dono/permissão manualmente"
    fi
    return 0
  fi
  # O temporário nasce e pertence ao próprio serviço, que já escreve em
  # $DATA_DIR. O root só faz o rename atômico (mv -T), que troca o symlink em
  # vez de segui-lo; nenhum chown/chmod do root passa pelo caminho.
  temp="$(runuser -u "$SERVICE_USER" -- mktemp -d "$DATA_DIR/.trash.XXXXXX")" ||
    die "não foi possível criar o diretório temporário da lixeira"
  if [[ -e "$trash" || -L "$trash" ]]; then
    rm -rf "$temp"
    die "$trash apareceu durante a instalação; tente de novo"
  fi
  if ! mv -T "$temp" "$trash"; then
    rm -rf "$temp"
    die "não foi possível fixar $trash atomicamente"
  fi
  if [[ -L "$trash" ]]; then
    rm -f -- "$trash"
    die "$trash virou symlink durante a criação; tente de novo"
  fi
  if [[ ! -d "$trash" ]]; then
    rm -f -- "$trash" 2>/dev/null || true
    die "$trash não é um diretório regular depois da criação"
  fi
}

write_marker() {
  local directory="$1"
  local marker_tmp
  if [[ -L "$directory" || ! -d "$directory" ]]; then
    return 1
  fi
  # Cria e escreve como o serviço; o root só faz o rename final. Uma troca
  # do temporário por symlink não faz o root escrever no alvo do link.
  marker_tmp="$(
    runuser -u "$SERVICE_USER" -- sh -c '
      set -eu
      umask 027
      file="$(mktemp "$1/.cais-data.XXXXXX")"
      printf "cais\n" > "$file"
      chmod 0640 "$file"
      printf "%s" "$file"
    ' sh "$directory"
  )" || return 1
  if ! mv -Tf "$marker_tmp" "$directory/.cais-data"; then
    rm -f "$marker_tmp"
    return 1
  fi
  if [[ -L "$directory/.cais-data" || ! -f "$directory/.cais-data" ]]; then
    rm -f -- "$directory/.cais-data" 2>/dev/null || true
    return 1
  fi
  if [[ "$(cat "$directory/.cais-data" 2>/dev/null)" != "cais" ]]; then
    rm -f -- "$directory/.cais-data" 2>/dev/null || true
    return 1
  fi
}

ensure_trash_dir
write_marker "$DATA_DIR" || die "não foi possível criar o marcador .cais-data em $DATA_DIR"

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

# Overrides não secretos de CAIS_* comuns às duas units. Sem este arquivo,
# um drop-in do cais.service não chega ao updater.
if [[ ! -f "$ENV_FILE" ]]; then
  (
    umask 027
    {
      printf '# Variáveis CAIS_* comuns ao serviço e ao updater (sem segredos).\n'
      printf '# Exemplo: CAIS_BIND=127.0.0.1:9000 ou CAIS_UPDATE_ENABLED=false\n'
    } > "$ENV_FILE"
  )
  log ok "arquivo de ambiente criado: $ENV_FILE"
fi
chown root:"$SERVICE_GROUP" "$ENV_FILE"
chmod 0640 "$ENV_FILE"

configured_data_dir="$(awk -F'"' '/^[[:space:]]*data_dir[[:space:]]*=/{print $2; exit}' "$CONFIG_FILE")"
if [[ -n "$configured_data_dir" && "$configured_data_dir" != "$DATA_DIR" ]]; then
  if [[ "$configured_data_dir" == /* && -d "$configured_data_dir" && ! -L "$configured_data_dir" ]]; then
    if ! data_dir_ancestors_are_safe "$configured_data_dir"; then
      log aviso "data_dir do config ($configured_data_dir) tem ancestral gravável por não-root; marcador .cais-data não criado"
    elif write_marker "$configured_data_dir"; then
      log ok "marcador .cais-data atualizado em $configured_data_dir"
    else
      log aviso "não foi possível atualizar o marcador .cais-data em $configured_data_dir"
    fi
  else
    log aviso "data_dir do config ($configured_data_dir) não é diretório absoluto ou não existe; marcador .cais-data não criado"
  fi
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
update_tmp="$(mktemp)"
timer_tmp="$(mktemp)"
trap 'rm -f "$unit_tmp" "$dropin_tmp" "$update_tmp" "$timer_tmp"' EXIT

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
EnvironmentFile=-$ENV_FILE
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

{
  cat <<EOF
[Unit]
Description=Cais - atualização assinada
Documentation=file:$CONFIG_FILE
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
User=root
Group=root
ExecStart=$BIN_PATH update
EnvironmentFile=-$ENV_FILE
Environment=CAIS_CONFIG=$CONFIG_FILE
TimeoutStartSec=1800s
Nice=10
IOSchedulingClass=idle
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
# O updater roda como root e precisa ler o SQLite 0600 e trocar dono no restore.
CapabilityBoundingSet=CAP_CHOWN CAP_DAC_OVERRIDE CAP_DAC_READ_SEARCH CAP_FOWNER
ReadWritePaths=/usr/local/bin $UPDATE_STATE_DIR $DATA_DIR /run
UMask=0077
EOF
} > "$update_tmp"
install -m 0644 -o root -g root "$update_tmp" "$UPDATE_UNIT_FILE"
log ok "unit de atualização instalada: $UPDATE_UNIT_FILE"

{
  cat <<EOF
[Unit]
Description=Cais - checagem periódica de atualização assinada
Documentation=file:$CONFIG_FILE

[Timer]
OnActiveSec=15min
OnUnitActiveSec=15min
RandomizedDelaySec=1min
AccuracySec=1min
Unit=cais-update.service

[Install]
WantedBy=timers.target
EOF
} > "$timer_tmp"
install -m 0644 -o root -g root "$timer_tmp" "$UPDATE_TIMER_FILE"
log ok "timer de atualização instalado: $UPDATE_TIMER_FILE"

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

health_via_tcp() {
  local host="$1" port="$2" response
  exec 3<>"/dev/tcp/$host/$port" || return 1
  printf 'GET /health HTTP/1.1\r\nHost: %s\r\nAccept: application/json\r\nConnection: close\r\n\r\n' "$host" >&3
  # Lê no máximo 8 KiB e 1 s no total, mesmo que o processo na porta não
  # responda ou tente enviar um corpo enorme.
  response="$(timeout 1 head -c $((MAX_HEALTH_RESPONSE + 1)) <&3)" || {
    exec 3<&-
    return 1
  }
  exec 3<&-
  (( ${#response} <= MAX_HEALTH_RESPONSE )) || return 1
  printf '%s' "$response"
}

check_health() {
  local bind host port body expected actual
  bind="$(awk -F'"' '/^[[:space:]]*bind[[:space:]]*=/{print $2; exit}' "$CONFIG_FILE")"
  [[ -n "$bind" ]] || bind="$BIND"
  host="${bind%:*}"
  port="${bind##*:}"
  case "$host" in
    0.0.0.0) host="127.0.0.1" ;;
    "[::]"|"::") host="[::1]" ;;
  esac
  if command -v curl >/dev/null; then
    body="$(curl -fsS --connect-timeout 1 --max-time 1 \
      --max-filesize "$MAX_HEALTH_RESPONSE" \
      "http://$host:$port/health" 2>/dev/null)" || return 1
    (( ${#body} <= MAX_HEALTH_RESPONSE )) || return 1
  else
    body="$(health_via_tcp "$host" "$port" 2>/dev/null)" || return 1
  fi
  [[ "$body" == *'"status":"ok"'* ]] || return 1
  expected="$(runuser -u "$SERVICE_USER" -- "$BIN_PATH" --version 2>/dev/null |
    sed -n 's/.*(\([^)]*\)).*/\1/p')"
  if [[ -n "$expected" ]]; then
    actual="$(printf '%s' "$body" | sed -n 's/.*"commit":"\([^"]*\)".*/\1/p')"
    [[ "$actual" == "$expected" ]] || return 1
  fi
  return 0
}

wait_service() {
  sleep 3
  local active result
  for _ in 1 2 3 4 5; do
    active="$(systemctl show -p ActiveState --value cais 2>/dev/null || true)"
    result="$(systemctl show -p Result --value cais 2>/dev/null || true)"
    if [[ "$active" == "active" && "$result" == "success" ]]; then
      sleep 2
      active="$(systemctl show -p ActiveState --value cais 2>/dev/null || true)"
      result="$(systemctl show -p Result --value cais 2>/dev/null || true)"
      if [[ "$active" == "active" && "$result" == "success" ]]; then
        check_health
        return $?
      fi
    fi
    sleep 2
  done
  return 1
}

fail_service() {
  log falha "o serviço não ficou ativo/estável ou /health não respondeu"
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
  if systemctl enable cais-update.timer >/dev/null; then
    log ok "timer de atualização habilitado"
  else
    log aviso "não foi possível habilitar o timer de atualização"
  fi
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
  if ! wait_service; then
    fail_service
  fi
  log ok "serviço ativo, estável e /health respondeu"
  if systemctl start cais-update.timer >/dev/null; then
    log ok "timer de atualização iniciado depois do health"
  else
    log aviso "não foi possível iniciar o timer de atualização"
  fi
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
  ambiente: $ENV_FILE (CAIS_* comuns às duas units)
  dados:    $DATA_DIR (preservado em upgrades e no uninstall padrão)
  unit:     $UNIT_FILE
  update:   $UPDATE_TIMER_FILE (checagem a cada 15 min, instala assim que houver release nova)
  estado:   $UPDATE_STATE_DIR/state.json
  raízes:   $roots_summary
  rollback: systemctl stop cais && install -m 0755 $BIN_PATH.previous $BIN_PATH && systemctl start cais
  remoção:  cais uninstall          (mostra o plano)
            cais uninstall --yes    (remove serviço e binário, preserva config/dados)
EOF
