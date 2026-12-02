#!/usr/bin/env bash
# The openinspect-runtime beamctl service, started by launcher.sh.
#
# Redeems the bootstrap token for the session environment (an image build's
# launcher has already written it), links the paths the runtime expects
# outside /home, arms the lifetime backstop and execs the sandbox runtime.
# A beam cannot remove itself, so every failure here ends the service: the
# runtime never connects, the control plane's connect watchdog marks the
# sandbox failed, and the provider removes the beam.
set -Eeuo pipefail

OI_HOME="$HOME/.openinspect"
# Outside /home, so no Phase snapshot ever keeps what the session sent.
OI_RUN_DIR="/tmp/openinspect-$(id -u)"
OI_BOOTSTRAP_FILE="$OI_RUN_DIR/bootstrap"
OI_SESSION_ENV_FILE="$OI_RUN_DIR/session.json"
OI_PYTHON="$OI_HOME/python/bin/python"
OI_EXEC_RUNTIME="$OI_HOME/beams/exec-runtime.py"
OI_SERVICE=openinspect-runtime
OI_BACKSTOP_SERVICE=openinspect-backstop
OI_WORKSPACE=/workspace
# The checkout lives in /home, where an image build's snapshot keeps it.
OI_HOME_WORKSPACE="$HOME/workspace"
# The runtime's git credential shim runs this Python (sandbox_runtime/repository_sync.py).
OI_SYSTEM_PYTHON_DIR=/opt/openinspect
OI_CREDENTIAL_SHIM=/usr/local/bin/oi-git-credentials
OI_GH_WRAPPER=/usr/local/bin/gh
# Matches SANDBOX_BOOTSTRAP_TOKEN_TTL_MS (control-plane src/sandbox/bootstrap.ts).
OI_BOOTSTRAP_WAIT_SECONDS=900
OI_BOOTSTRAP_RETRY_SECONDS=5
OI_BOOTSTRAP_REQUEST_TIMEOUT_SECONDS=30
OI_LIFETIME_GRACE_SECONDS=900

log() { printf 'openinspect-runtime: %s\n' "$*" >&2; }

read_value() {
  local file="$1" key="$2" line
  while IFS= read -r line; do
    if [[ "$line" == "$key="* ]]; then
      printf '%s' "${line#*=}"
      return 0
    fi
  done <"$file"
  return 1
}

is_refusal_status() {
  case "$1" in
    401 | 403 | 404 | 410) return 0 ;;
    *) return 1 ;;
  esac
}

redeem_bootstrap() {
  local url token headers body status deadline
  url="$(read_value "$OI_BOOTSTRAP_FILE" OPENINSPECT_BOOTSTRAP_URL)" || { log "no bootstrap URL"; exit 1; }
  token="$(read_value "$OI_BOOTSTRAP_FILE" OPENINSPECT_BOOTSTRAP_TOKEN)" || { log "no bootstrap token"; exit 1; }
  umask 077
  # A header file keeps the token out of the process list.
  headers="$(mktemp "$OI_RUN_DIR/.headers.XXXXXX")"
  body="$(mktemp "$OI_RUN_DIR/.session.XXXXXX")"
  printf 'Authorization: Bearer %s\n' "$token" >"$headers"
  deadline=$((SECONDS + OI_BOOTSTRAP_WAIT_SECONDS))
  while :; do
    status="$(curl --silent --show-error --output "$body" --write-out '%{http_code}' \
      --max-time "$OI_BOOTSTRAP_REQUEST_TIMEOUT_SECONDS" --request POST \
      --header "@$headers" "$url" || true)"
    if [[ "$status" == 200 ]]; then
      break
    fi
    if is_refusal_status "$status" || ((SECONDS >= deadline)); then
      rm -f "$headers" "$body" "$OI_BOOTSTRAP_FILE"
      log "bootstrap failed (last HTTP ${status:-none})"
      exit 1
    fi
    log "bootstrap attempt failed (HTTP ${status:-none}); retrying"
    sleep "$OI_BOOTSTRAP_RETRY_SECONDS"
  done
  rm -f "$headers" "$OI_BOOTSTRAP_FILE"
  if ! "$OI_PYTHON" "$OI_EXEC_RUNTIME" --check "$body"; then
    rm -f "$body"
    log "bootstrap response is not a session environment"
    exit 1
  fi
  mv -f "$body" "$OI_SESSION_ENV_FILE"
  log "session environment received"
}

as_root() {
  if [[ "$(id -u)" == 0 ]]; then
    "$@"
  else
    sudo -n "$@"
  fi
}

needs_root() {
  log "cannot $1: the beam user needs passwordless sudo"
  exit 1
}

# Points a path outside /home at its home in /home. An empty directory in
# the way is replaced; anything else in the way is left alone and reported.
link_path() {
  local path="$1" target="$2"
  if [[ -L "$path" && "$(readlink "$path")" == "$target" ]]; then
    return 0
  fi
  if [[ -d "$path" && ! -L "$path" ]]; then
    as_root rmdir "$path" 2>/dev/null || {
      log "$path is a directory with files in it; not replacing it"
      return 1
    }
  fi
  as_root install -d -m 0755 "$(dirname "$path")" || needs_root "create $(dirname "$path")"
  as_root ln -sfn "$target" "$path" || needs_root "link $path"
}

# A file the runtime writes itself, outside /home: made the beam user's so
# the runtime can (re)write it without root.
hand_over_file() {
  local path="$1"
  if [[ -O "$path" ]]; then
    return 0
  fi
  as_root install -m 0755 -o "$(id -un)" -g "$(id -gn)" /dev/null "$path" ||
    needs_root "create $path"
}

# A Phase keeps /home only, so every path the runtime expects elsewhere is
# made again on each boot, as a link into /home or a file the runtime owns.
prepare_system_paths() {
  install -d -m 0755 "$OI_HOME_WORKSPACE"
  link_path "$OI_WORKSPACE" "$OI_HOME_WORKSPACE" || exit 1
  link_path "$OI_SYSTEM_PYTHON_DIR/python" "$OI_HOME/python" ||
    log "the git credential shim may not find Python"
  hand_over_file "$OI_CREDENTIAL_SHIM"
  if [[ -x /usr/bin/gh ]]; then
    hand_over_file "$OI_GH_WRAPPER"
  fi
}

arm_lifetime_backstop() {
  local lifetime
  lifetime="$("$OI_PYTHON" "$OI_EXEC_RUNTIME" --lifetime-seconds "$OI_SESSION_ENV_FILE")"
  beamctl stop --prune "$OI_BACKSTOP_SERVICE" >/dev/null 2>&1 || true
  beamctl start --name "$OI_BACKSTOP_SERVICE" -- \
    sh -c "sleep $((lifetime + OI_LIFETIME_GRACE_SECONDS)); beamctl stop $OI_SERVICE" >/dev/null
  log "lifetime backstop armed at $((lifetime + OI_LIFETIME_GRACE_SECONDS))s"
}

install -d -m 0700 "$OI_RUN_DIR"
if [[ ! -f "$OI_SESSION_ENV_FILE" ]]; then
  redeem_bootstrap
fi
prepare_system_paths
arm_lifetime_backstop
log "starting the runtime"
exec "$OI_PYTHON" "$OI_EXEC_RUNTIME" --run "$OI_SESSION_ENV_FILE"
