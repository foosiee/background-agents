#!/usr/bin/env bash
# Started by the control plane with `tsh beams exec <beam> -- sh -lc <this>`.
#
# Session mode (no arguments): stdin carries exactly two lines, written by
# renderBeamsLauncherInput (control-plane src/sandbox/providers/beams-provider.ts):
#   OPENINSPECT_BOOTSTRAP_URL=https://…/sessions/<id>/sandbox-bootstrap
#   OPENINSPECT_BOOTSTRAP_TOKEN=<single-use token>
# start-runtime.sh redeems them for the session environment.
#
# Image-build mode (--image-build): stdin carries the build environment itself
# as JSON, {"sandboxId": …, "env": {…}}, written by BeamsImageBuildAdapter
# (control-plane src/image-builds/beams-adapter.ts).
#
# Either way the launcher keeps what it read in the run directory, which is
# outside /home and so never part of a Phase snapshot, and starts
# start-runtime.sh as a beamctl service, so the runtime keeps going after the
# exec (and tsh) disconnect. It returns as soon as the service is started.
set -Eeuo pipefail

OI_HOME="$HOME/.openinspect"
OI_RUN_DIR="/tmp/openinspect-$(id -u)"
OI_BOOTSTRAP_FILE="$OI_RUN_DIR/bootstrap"
OI_SESSION_ENV_FILE="$OI_RUN_DIR/session.json"
OI_PYTHON="$OI_HOME/python/bin/python"
OI_EXEC_RUNTIME="$OI_HOME/beams/exec-runtime.py"
OI_SERVICE=openinspect-runtime
OI_BACKSTOP_SERVICE=openinspect-backstop

log() { printf 'openinspect-launcher: %s\n' "$*" >&2; }

mode=session
case "${1:-}" in
  "") ;;
  --image-build) mode=image-build ;;
  *)
    log "unknown argument: $1"
    exit 2
    ;;
esac

prepare_run_dir() {
  umask 077
  install -d -m 0700 "$OI_RUN_DIR"
  if [[ ! -O "$OI_RUN_DIR" ]]; then
    log "$OI_RUN_DIR belongs to another user"
    exit 1
  fi
  rm -f "$OI_BOOTSTRAP_FILE" "$OI_SESSION_ENV_FILE"
}

read_bootstrap() {
  local url="" token="" line
  while IFS= read -r line || [[ -n "$line" ]]; do
    case "$line" in
      OPENINSPECT_BOOTSTRAP_URL=*) url="${line#*=}" ;;
      OPENINSPECT_BOOTSTRAP_TOKEN=*) token="${line#*=}" ;;
    esac
  done
  if [[ -z "$url" || -z "$token" ]]; then
    log "stdin did not carry a bootstrap URL and token"
    exit 2
  fi
  prepare_run_dir
  printf 'OPENINSPECT_BOOTSTRAP_URL=%s\nOPENINSPECT_BOOTSTRAP_TOKEN=%s\n' "$url" "$token" >"$OI_BOOTSTRAP_FILE"
}

read_build_environment() {
  local staged
  prepare_run_dir
  staged="$(mktemp "$OI_RUN_DIR/.session.XXXXXX")"
  cat >"$staged"
  if ! "$OI_PYTHON" "$OI_EXEC_RUNTIME" --check "$staged"; then
    rm -f "$staged"
    log "stdin did not carry a build environment"
    exit 2
  fi
  mv -f "$staged" "$OI_SESSION_ENV_FILE"
}

if [[ "$mode" == image-build ]]; then
  read_build_environment
else
  read_bootstrap
fi

# A relaunch in the same beam replaces what an earlier one started.
beamctl stop --prune "$OI_BACKSTOP_SERVICE" >/dev/null 2>&1 || true
beamctl stop --prune "$OI_SERVICE" >/dev/null 2>&1 || true
beamctl start --name "$OI_SERVICE" -- sh -lc "exec \"$OI_HOME/beams/start-runtime.sh\"" >/dev/null
log "runtime service started ($mode)"
