#!/usr/bin/env bash
# Run Open-Inspect locally against your own Teleport Beams cluster.
# See docs/BEAMS_QUICKSTART.md. Run from the repository root:
#
#   scripts/beams-local.sh init [options]  # write .beams-local/ from your tsh login
#       --cp-port N      control plane port (default 8787)
#       --web-port N     web app port (default 3000)
#       --store-port N   object store port (default 9000)
#       --app-name NAME  Teleport app name for the web app (default openinspect)
#       --phase NAME     base Phase name (default openinspect-base)
#       --force          overwrite an existing .beams-local/ (rotates every secret)
#   scripts/beams-local.sh object-store    # start the local S3 store (Docker)
#   scripts/beams-local.sh phase           # build the base Phase (a few minutes)
#   scripts/beams-local.sh tunnel          # terminal 1: public URL for beams
#   scripts/beams-local.sh control-plane   # terminal 2
#   scripts/beams-local.sh web             # terminal 3
#   scripts/beams-local.sh app-agent       # terminal 4: publish the web app in Teleport
#   scripts/beams-local.sh owner [email]   # after your first sign-in
#   scripts/beams-local.sh models          # enable exactly the models your cluster serves
#   scripts/beams-local.sh status          # what is configured and what is up
#   scripts/beams-local.sh clean           # remove the object store, token and local state
#
# Everything it writes stays in .beams-local/ (gitignored).
set -Eeuo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
STATE="$ROOT/.beams-local"
CP_ENV="$STATE/control-plane.env"
WEB_ENV="$STATE/web.env"
# The object store's container and volume, per app name so two setups can share a Docker host.
store_container() { printf 'beams-local-%s-object-store' "$BEAMS_LOCAL_APP_NAME"; }
store_volume() { printf 'beams-local-%s-object-store-data' "$BEAMS_LOCAL_APP_NAME"; }

log() { printf 'beams-local: %s\n' "$*" >&2; }
die() { log "$*"; exit 1; }
need() { command -v "$1" >/dev/null || die "$1 is not installed: $2"; }
secret() { openssl rand -base64 32 | tr -d '\n'; }
hex() { openssl rand -hex 16; }
load() { [[ -f "$1" ]] || die "run 'scripts/beams-local.sh init' first"; set -a; . "$1"; set +a; }
# Replaces KEY=... in an env file, or appends it.
set_var() {
  local file="$1" key="$2" value="$3"
  if grep -q "^$key=" "$file"; then
    python3 - "$file" "$key" "$value" <<'PY'
import sys
path, key, value = sys.argv[1:]
lines = open(path).read().splitlines()
lines = [f"{key}={value}" if line.startswith(f"{key}=") else line for line in lines]
open(path, "w").write("\n".join(lines) + "\n")
PY
  else
    printf '%s=%s\n' "$key" "$value" >>"$file"
  fi
}

cmd_init() {
  local phase="openinspect-base" cp_port=8787 web_port=3000 store_port=9000 app="openinspect"
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --phase) phase="$2"; shift 2 ;;
      --cp-port) cp_port="$2"; shift 2 ;;
      --web-port) web_port="$2"; shift 2 ;;
      --store-port) store_port="$2"; shift 2 ;;
      --app-name) app="$2"; shift 2 ;;
      --force) FORCE=1; shift ;;
      *) die "unknown option $1" ;;
    esac
  done
  need tsh "install Teleport's tsh 19 or newer"
  need openssl "it generates the local secrets"
  local status proxy user
  status="$(tsh status --format=json 2>/dev/null)" ||
    die "no valid tsh login (it may have expired): tsh login --proxy=<cluster>"
  proxy="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["active"]["profile_url"].split("://")[1].split(":")[0])' <<<"$status")"
  user="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["active"]["username"])' <<<"$status")"
  [[ -f "$CP_ENV" && -z "${FORCE:-}" ]] && die "$CP_ENV exists; pass --force to overwrite it (this rotates every secret)"
  umask 077
  mkdir -p "$STATE/data"
  local web_secret store_password
  web_secret="$(secret)"
  store_password="$(hex)"

  cat >"$CP_ENV" <<EOF
# Control plane for Open-Inspect on Beams, written by scripts/beams-local.sh init.
HOST=127.0.0.1
PORT=$cp_port
DATA_DIR=$STATE/data
MIGRATIONS_DIR=$ROOT/terraform/d1/migrations
DEPLOYMENT_NAME=beams-local
GITHUB_BOT_USERNAME=open-inspect[bot]
TOKEN_ENCRYPTION_KEY=$(secret)
PROVIDER_ACCOUNTS_ENCRYPTION_KEY=$(secret)
REPO_SECRETS_ENCRYPTION_KEY=$(secret)
BROWSER_AUTH_SECRET=$(secret)
SERVICE_AUTH_SECRET_WEB=$web_secret
OBJECT_STORE_BUCKET=media
OBJECT_STORE_REGION=us-east-1
OBJECT_STORE_ENDPOINT=http://127.0.0.1:$store_port
OBJECT_STORE_ALLOW_HTTP=true
OBJECT_STORE_FORCE_PATH_STYLE=true
AWS_ACCESS_KEY_ID=objectstoreadmin
AWS_SECRET_ACCESS_KEY=$store_password
SANDBOX_PROVIDER=beams
BEAMS_BASE_PHASE=$phase
BEAMS_PROXY=$proxy:443
WEB_APP_URL=https://$app.$proxy
TELEPORT_APP_JWKS_URL=https://$proxy/.well-known/jwks.json
TELEPORT_APP_AUDIENCE=http://127.0.0.1:$web_port
WORKER_URL=
# Not read by the control plane: the helper's own settings.
BEAMS_LOCAL_APP_NAME=$app
BEAMS_LOCAL_STORE_PORT=$store_port
BEAMS_LOCAL_WEB_PORT=$web_port
EOF
  cat >"$WEB_ENV" <<EOF
# Web app, written by scripts/beams-local.sh init.
PORT=$web_port
CONTROL_PLANE_URL=http://127.0.0.1:$cp_port
NEXT_PUBLIC_WS_URL=
SERVICE_AUTH_SECRET=$web_secret
TRUST_TELEPORT_APP_ACCESS=true
SANDBOX_PROVIDER=beams
NEXT_PUBLIC_SANDBOX_PROVIDER=beams
EOF
  chmod 600 "$CP_ENV" "$WEB_ENV"
  log "wrote $STATE for $user on $proxy"
  log "control plane :$cp_port, web :$web_port, object store :$store_port"
  log "you will sign in at https://$app.$proxy"
  log "next: scripts/beams-local.sh object-store"
}

cmd_object_store() {
  need docker "the local S3 store runs in Docker"
  docker info >/dev/null 2>&1 || die "Docker is not running (or set DOCKER_CONTEXT)"
  load "$CP_ENV"
  local image
  image="$(sed -n 's/^ *image: \(chrislusf\/seaweedfs:[^ ]*\).*/\1/p' "$ROOT/docker-compose.yml" | head -n 1)"
  [[ -n "$image" ]] || die "could not find the object store image in docker-compose.yml"
  if docker ps -a --format '{{.Names}}' | grep -qx "$(store_container)"; then
    docker start "$(store_container)" >/dev/null
  else
    # The same SeaweedFS server and buckets as docker-compose.yml's object-store.
    docker run -d --name "$(store_container)" -p "127.0.0.1:$BEAMS_LOCAL_STORE_PORT:9000" \
      -v "$(store_volume):/data" -e "AWS_ACCESS_KEY_ID=$AWS_ACCESS_KEY_ID" \
      -e "AWS_SECRET_ACCESS_KEY=$AWS_SECRET_ACCESS_KEY" --entrypoint /bin/sh "$image" -c '
        /entrypoint.sh server -ip=127.0.0.1 -ip.bind=127.0.0.1 -s3.ip.bind=0.0.0.0 \
          -master.peers=none -master.telemetry=false -filer -s3 -s3.port=9000 \
          -s3.port.iceberg=0 -s3.port.lance=0 &
        until curl -sf -o /dev/null http://localhost:9000/healthz; do sleep 1; done
        echo "s3.bucket.create -name media" | weed shell -master=127.0.0.1:9333 >/dev/null
        wait' >/dev/null
  fi
  log "object store on http://127.0.0.1:$BEAMS_LOCAL_STORE_PORT (container $(store_container))"
}

cmd_phase() {
  load "$CP_ENV"
  log "building $BEAMS_BASE_PHASE with your tsh login (a few minutes)"
  "$ROOT/packages/beams-infra/build-base-phase.sh" "$BEAMS_BASE_PHASE"
}

cmd_tunnel() {
  need cloudflared "beams need a public URL for the control plane: brew install cloudflared"
  load "$CP_ENV"
  log "opening a quick tunnel to 127.0.0.1:$PORT; keep this running"
  cloudflared tunnel --no-autoupdate --url "http://127.0.0.1:$PORT" 2>&1 | while IFS= read -r line; do
    printf '%s\n' "$line"
    if [[ "$line" =~ (https://[a-z0-9-]+\.trycloudflare\.com) ]]; then
      local url="${BASH_REMATCH[1]}"
      set_var "$CP_ENV" WORKER_URL "$url"
      set_var "$WEB_ENV" NEXT_PUBLIC_WS_URL "${url/https:/wss:}"
      log "WORKER_URL=$url written; (re)start the control plane and web app"
    fi
  done
}

cmd_control_plane() {
  load "$CP_ENV"
  [[ -n "${WORKER_URL:-}" ]] || die "WORKER_URL is empty: start 'scripts/beams-local.sh tunnel' first"
  if [[ ! -d "$ROOT/node_modules" ]]; then (cd "$ROOT" && npm ci); fi
  (cd "$ROOT" && npm run build -w @open-inspect/shared && npm run build:node -w @open-inspect/control-plane)
  cd "$ROOT/packages/control-plane"
  exec node dist/node/main.js
}

cmd_web() {
  load "$WEB_ENV"
  [[ -n "${NEXT_PUBLIC_WS_URL:-}" ]] || die "NEXT_PUBLIC_WS_URL is empty: start 'scripts/beams-local.sh tunnel' first"
  if [[ ! -d "$ROOT/node_modules" ]]; then (cd "$ROOT" && npm ci); fi
  cd "$ROOT"
  # Localhost only: the web app trusts Teleport's assertion header.
  exec npm run dev -w @open-inspect/web -- --hostname 127.0.0.1
}

cmd_app_agent() {
  need teleport "the app agent publishes the web app in Teleport: install Teleport"
  need tctl "it creates the agent's one-hour join token"
  load "$CP_ENV"
  local app proxy dir
  app="$BEAMS_LOCAL_APP_NAME"
  proxy="${BEAMS_PROXY%:443}"
  dir="$STATE/teleport"
  mkdir -p "$dir/data"
  if [[ ! -s "$dir/token" ]]; then
    tctl tokens add --type=app --ttl=1h --format=json |
      python3 -c 'import json,sys; print(json.load(sys.stdin)["token"])' >"$dir/token"
    chmod 600 "$dir/token"
  fi
  cat >"$dir/teleport.yaml" <<EOF
version: v3
teleport:
  data_dir: $dir/data
  proxy_server: $proxy:443
  join_params:
    method: token
    token_name: $dir/token
  log:
    output: stderr
    severity: INFO
auth_service:
  enabled: false
proxy_service:
  enabled: false
ssh_service:
  enabled: false
debug_service:
  enabled: false
app_service:
  enabled: true
  apps:
    - name: $app
      uri: $TELEPORT_APP_AUDIENCE
EOF
  log "publishing $TELEPORT_APP_AUDIENCE as https://$app.$proxy; keep this running"
  exec teleport start -c "$dir/teleport.yaml"
}

cmd_owner() {
  load "$CP_ENV"
  need sqlite3 "it finds your Open-Inspect user id"
  local email="${1:-}" id
  if [[ -z "$email" ]]; then
    email="$(tsh status --format=json | python3 -c 'import json,sys; print(json.load(sys.stdin)["active"]["username"])')"
  fi
  id="$(sqlite3 "$DATA_DIR/global.db" "SELECT id FROM users WHERE lower(email) = lower('${email//\'/}') LIMIT 1;")"
  [[ -n "$id" ]] || die "no Open-Inspect user for $email yet: sign in through Teleport first"
  cd "$ROOT"
  node scripts/bootstrap-workspace-owner.ts --sqlite "$DATA_DIR/global.db" --user "$id" --execute
  log "$email is the workspace Owner"
}

cmd_models() {
  load "$CP_ENV"
  need sqlite3 "it writes the enabled models"
  [[ -f "$DATA_DIR/global.db" ]] || die "start the control plane once first"
  local models
  # The cluster's LLM apps list the models Teleport's proxy serves; Open-Inspect
  # names them provider/model. Bedrock alias entries ("anthropic.claude-...") are skipped.
  models="$(tsh apps ls --format=json | python3 -c '
import json, re, sys
catalog = open(sys.argv[1]).read()
ids = []
for app in json.load(sys.stdin):
    labels = app["metadata"].get("labels") or {}
    if labels.get("teleport.internal/beams/app-type") != "llm":
        continue
    inference = app["spec"].get("inference") or {}
    provider = {"anthropic": "anthropic", "openai": "openai"}.get(inference.get("format"))
    for model in inference.get("models") or []:
        name = model.get("name", "")
        model_id = f"{provider}/{name}"
        if provider and "." not in name.split("-")[0] and f"\"{model_id}\"" in catalog and model_id not in ids:
            ids.append(model_id)
print(json.dumps(ids))
' "$ROOT/packages/shared/src/models.ts")"
  [[ "$models" != "[]" ]] || die "the cluster serves no model Open-Inspect knows"
  sqlite3 "$DATA_DIR/global.db" "INSERT INTO model_preferences (id, enabled_models, updated_at, revision)
    VALUES ('global', '$models', $(date +%s)000, 1)
    ON CONFLICT(id) DO UPDATE SET enabled_models = excluded.enabled_models,
      updated_at = excluded.updated_at, revision = model_preferences.revision + 1;"
  log "enabled: $models"
}

# "up" when the URL answers with an HTTP status below 500, else "down".
probe() {
  local code
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "$1" || true)"
  if [[ "$code" =~ ^[1-4][0-9][0-9]$ ]]; then echo up; else echo down; fi
}

cmd_status() {
  load "$CP_ENV"
  local proxy="${BEAMS_PROXY%:443}"
  printf 'cluster        %s\n' "$proxy"
  printf 'sign in at     https://%s.%s\n' "$BEAMS_LOCAL_APP_NAME" "$proxy"
  printf 'base Phase     %s\n' "$BEAMS_BASE_PHASE"
  printf 'tunnel         %s\n' "${WORKER_URL:-not started}"
  printf 'control plane  %s\n' "$(probe "http://127.0.0.1:$PORT/healthz")"
  printf 'web app        %s\n' "$(probe "http://127.0.0.1:$BEAMS_LOCAL_WEB_PORT/")"
  printf 'object store   %s\n' "$(probe "http://127.0.0.1:$BEAMS_LOCAL_STORE_PORT/healthz")"
}

cmd_clean() {
  load "$CP_ENV"
  log "archive your sessions in the web app first: stopping the control plane leaves their beams running"
  if [[ -s "$STATE/teleport/token" ]]; then
    tctl tokens rm "$(cat "$STATE/teleport/token")" >/dev/null 2>&1 || true
  fi
  if command -v docker >/dev/null && docker info >/dev/null 2>&1; then
    docker rm -f "$(store_container)" >/dev/null 2>&1 || true
    docker volume rm "$(store_volume)" >/dev/null 2>&1 || true
  fi
  local phase="$BEAMS_BASE_PHASE"
  rm -rf "$STATE"
  log "removed the object store, the app token and .beams-local/"
  log "to delete the base Phase too: tsh phase rm $phase"
}

usage() { awk 'NR > 1 && /^#/ { sub(/^# ?/, ""); print; next } NR > 1 { exit }' "$0"; }

command="${1:-}"
[[ $# -gt 0 ]] && shift
case "$command" in
  init) cmd_init "$@" ;;
  object-store) cmd_object_store ;;
  phase) cmd_phase ;;
  tunnel) cmd_tunnel ;;
  control-plane) cmd_control_plane ;;
  web) cmd_web ;;
  app-agent) cmd_app_agent ;;
  owner) cmd_owner "$@" ;;
  models) cmd_models ;;
  status) cmd_status ;;
  clean) cmd_clean ;;
  *) usage; [[ -z "$command" ]] || exit 2 ;;
esac
