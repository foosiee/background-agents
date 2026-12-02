#!/usr/bin/env bash
# Builds the base Phase that every Beams sandbox starts from.
#
#   packages/beams-infra/build-base-phase.sh <phase-name> [--region <region>]
#
# Needs a `tsh login` to a Beams cluster (or TSH_FLAGS, such as
# "-i /opt/machine-id/identity --proxy=example.teleport.sh:443"), python3 and
# tar. It creates the Phase, uploads the sandbox runtime and the frozen tool
# lock from this checkout into the build beam, runs install.sh there, and takes
# a final snapshot. Set BEAMS_BASE_PHASE to the name it prints.
set -Eeuo pipefail

usage() {
  echo "usage: $0 <phase-name> [--region <region>]" >&2
  exit 2
}

[[ $# -ge 1 ]] || usage
phase="$1"
shift
region=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --region) region="${2:?}"; shift 2 ;;
    --region=*) region="${1#*=}"; shift ;;
    *) usage ;;
  esac
done

root="$(cd "$(dirname "$0")/../.." && pwd)"
read -r -a tsh_flags <<<"${TSH_FLAGS:-}"
# The ${a[@]+…} form expands an empty array under `set -u` on bash 3.2 (macOS) too.
tsh_cmd() { tsh ${tsh_flags[@]+"${tsh_flags[@]}"} "$@"; }
log() { printf 'build-base-phase: %s\n' "$*" >&2; }
# tsh joins the words after `--` for the remote shell, so a script is quoted once.
sq() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }
in_beam() { tsh_cmd beams exec "$beam" -- sh -lc "$(sq "$1")"; }

toolchain_env="$(python3 - "$root/packages/sandbox-images/toolchain.json" <<'PY'
import json, shlex, sys
toolchain = json.load(open(sys.argv[1]))
node = toolchain["node"]["24"]
values = {
    "NODE_VERSION": node["version"],
    "NODE_SHA256": node["sha256"],
    "UV_VERSION": toolchain["uv"]["version"],
    "UV_SHA256": toolchain["uv"]["sha256"],
    "PYTHON_VERSION": toolchain["python"],
    "TTYD_VERSION": toolchain["ttyd"]["version"],
    "TTYD_SHA256": toolchain["ttyd"]["sha256"],
    "CODE_SERVER_VERSION": toolchain["codeServer"]["version"],
    "CODE_SERVER_SHA256": toolchain["codeServer"]["sha256"],
}
print(" ".join(f"{key}={shlex.quote(value)}" for key, value in values.items()))
PY
)"

add_args=(phase add "$phase" --no-console --format=json)
[[ -n "$region" ]] && add_args+=("--region=$region")
log "creating Phase $phase"
added="$(tsh_cmd "${add_args[@]}")"
beam="$(python3 -c '
import json, sys
def find(value):
    if isinstance(value, dict):
        for key in ("build_beam", "buildBeam", "beam"):
            found = value.get(key)
            if isinstance(found, str) and found:
                return found
            if isinstance(found, dict):
                return found.get("uuid") or found.get("id") or ""
        for key in ("status", "spec"):
            nested = find(value.get(key))
            if nested:
                return nested
    return ""
print(find(json.loads(sys.stdin.read())))
' <<<"$added")"
if [[ -z "$beam" ]]; then
  log "tsh phase add reported no build beam: $added"
  exit 1
fi
log "build beam $beam"

# An abandoned build leaves the Phase `failed`, still counting against the
# cluster's 100-Phase limit, so it is removed too; Teleport refuses with
# "active operation" until the build beam is gone.
abandon() {
  log "build failed; abandoning the build beam and removing Phase $phase"
  in_beam beam-abandon >/dev/null 2>&1 || true
  local attempt
  for attempt in 1 2 3 4 5; do
    tsh_cmd phase rm "$phase" >/dev/null 2>&1 && return 0
    sleep $((attempt * 3))
  done
  log "could not remove Phase $phase; remove it with: tsh phase rm $phase"
}
trap abandon ERR

# `tsh phase add` can return before the build beam accepts SSH.
for attempt in $(seq 1 24); do
  in_beam true >/dev/null 2>&1 && break
  if ((attempt == 24)); then
    log "build beam $beam never accepted SSH"
    false
  fi
  sleep 5
done

log "uploading the runtime sources"
# COPYFILE_DISABLE and --no-xattrs keep macOS tar from adding headers GNU tar warns about.
COPYFILE_DISABLE=1 tar --no-xattrs -C "$root" -czf - \
  --exclude='__pycache__' --exclude='.venv' --exclude='tests' --exclude='.pytest_cache' \
  packages/sandbox-runtime packages/sandbox-images/locks/tools packages/beams-infra |
  in_beam 'rm -rf "$HOME/.openinspect/src" && mkdir -p "$HOME/.openinspect/src" && tar --warning=no-unknown-keyword -xzf - -C "$HOME/.openinspect/src"'

log "installing (a few minutes)"
in_beam "OI_SRC=\"\$HOME/.openinspect/src\" $toolchain_env bash \"\$HOME/.openinspect/src/packages/beams-infra/install.sh\""
in_beam 'rm -rf "$HOME/.openinspect/src" "$HOME/.npm"'

log "taking the final snapshot"
trap - ERR
# A final snapshot ends the build: tsh prints the snapshot and the beam shuts
# down under the exec, which then exits non-zero. It counts if a digest printed.
snapshot="$(in_beam 'tsh phase snapshot --format=json --final' || true)"
digest="$(grep -oE 'sha256:[0-9a-f]{6,64}' <<<"$snapshot" | head -n 1 || true)"
if [[ -z "$digest" ]]; then
  log "the snapshot reported no digest: $snapshot"
  exit 1
fi
log "snapshot $digest"
echo "BEAMS_BASE_PHASE=$phase"
