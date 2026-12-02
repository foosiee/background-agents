#!/usr/bin/env bash
# Installs the sandbox runtime and its toolchain into the beam user's home.
#
# Runs inside a Phase build beam (build-base-phase.sh uploads the sources and
# calls it). Everything lands under ~/.openinspect, because a Phase snapshot
# keeps /home only and refuses changes outside it.
#
# Expects OI_SRC (the uploaded checkout subset) and the pinned versions from
# packages/sandbox-images/toolchain.json: NODE_VERSION, NODE_SHA256,
# UV_VERSION, UV_SHA256, PYTHON_VERSION, TTYD_VERSION, TTYD_SHA256,
# CODE_SERVER_VERSION, CODE_SERVER_SHA256.
set -Eeuo pipefail

: "${OI_SRC:?}" "${NODE_VERSION:?}" "${NODE_SHA256:?}" "${UV_VERSION:?}" "${UV_SHA256:?}" "${PYTHON_VERSION:?}"
: "${TTYD_VERSION:?}" "${TTYD_SHA256:?}" "${CODE_SERVER_VERSION:?}" "${CODE_SERVER_SHA256:?}"

OI_HOME="$HOME/.openinspect"
OI_BIN="$OI_HOME/bin"
OI_NODE="$OI_HOME/node"
OI_PYTHON_VENV="$OI_HOME/python"
OI_TOOLS="$OI_HOME/tools"
OI_BEAMS="$OI_HOME/beams"

log() { printf 'beams-install: %s\n' "$*" >&2; }

download_checked() {
  local url="$1" digest="$2" destination="$3"
  curl --fail --show-error --silent --location --retry 3 --output "$destination" "$url"
  printf '%s  %s\n' "$digest" "$destination" | sha256sum --check --quiet -
}

case "$(uname -m)" in
  x86_64 | amd64) ;;
  *) log "only x86_64 beams are supported (toolchain checksums are x64)"; exit 1 ;;
esac

for tool in curl tar sha256sum git python3; do
  command -v "$tool" >/dev/null || { log "the base image has no $tool"; exit 1; }
done

mkdir -p "$OI_BIN" "$OI_BEAMS" "$OI_HOME/state"
download_dir="$(mktemp -d)"
trap 'rm -rf "$download_dir"' EXIT

log "node $NODE_VERSION"
download_checked "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-x64.tar.xz" \
  "$NODE_SHA256" "$download_dir/node.tar.xz"
rm -rf "$OI_NODE"
mkdir -p "$OI_NODE"
# Beams images have no xz, and installing it would change files outside /home,
# which a Phase snapshot refuses; Python's lzma unpacks the checked archive.
python3 -c 'import lzma, shutil, sys; shutil.copyfileobj(lzma.open(sys.argv[1]), sys.stdout.buffer)' \
  "$download_dir/node.tar.xz" | tar -xf - -C "$OI_NODE" --strip-components=1
for command in node npm npx; do
  ln -sf "$OI_NODE/bin/$command" "$OI_BIN/$command"
done
export PATH="$OI_BIN:$PATH"

log "uv $UV_VERSION"
download_checked "https://github.com/astral-sh/uv/releases/download/$UV_VERSION/uv-x86_64-unknown-linux-gnu.tar.gz" \
  "$UV_SHA256" "$download_dir/uv.tar.gz"
tar -xzf "$download_dir/uv.tar.gz" -C "$download_dir"
install -m 0755 "$download_dir/uv-x86_64-unknown-linux-gnu/uv" "$OI_BIN/uv"

# The web terminal (Settings > Sandbox > Terminal): the runtime serves ttyd
# behind its token-checking proxy on the port the provider publishes.
log "ttyd $TTYD_VERSION"
download_checked "https://github.com/tsl0922/ttyd/releases/download/$TTYD_VERSION/ttyd.x86_64" \
  "$TTYD_SHA256" "$download_dir/ttyd"
install -m 0755 "$download_dir/ttyd" "$OI_BIN/ttyd"

# code-server (Settings > Integrations > code-server): the runtime starts it
# with password auth; the provider reaches it through the published port.
log "code-server $CODE_SERVER_VERSION"
download_checked "https://github.com/coder/code-server/releases/download/v$CODE_SERVER_VERSION/code-server-$CODE_SERVER_VERSION-linux-amd64.tar.gz" \
  "$CODE_SERVER_SHA256" "$download_dir/code-server.tar.gz"
rm -rf "$OI_HOME/code-server"
mkdir -p "$OI_HOME/code-server"
tar -xzf "$download_dir/code-server.tar.gz" -C "$OI_HOME/code-server" --strip-components=1
ln -sf "$OI_HOME/code-server/bin/code-server" "$OI_BIN/code-server"

log "python $PYTHON_VERSION and the sandbox runtime"
export UV_PYTHON_INSTALL_DIR="$OI_HOME/python-dist"
"$OI_BIN/uv" python install "$PYTHON_VERSION"
rm -rf "$OI_PYTHON_VENV"
"$OI_BIN/uv" venv --quiet --python "$PYTHON_VERSION" "$OI_PYTHON_VENV"
runtime_src="$OI_SRC/packages/sandbox-runtime"
"$OI_BIN/uv" export --quiet --project "$runtime_src" --frozen --no-dev --no-emit-project \
  --output-file "$download_dir/runtime-requirements.txt"
"$OI_BIN/uv" pip install --quiet --python "$OI_PYTHON_VENV/bin/python" \
  --requirement "$download_dir/runtime-requirements.txt"
"$OI_BIN/uv" pip install --quiet --python "$OI_PYTHON_VENV/bin/python" --no-deps "$runtime_src"

log "agent tools (OpenCode, Pi, bun, pnpm) from the frozen lock"
rm -rf "$OI_TOOLS"
mkdir -p "$OI_TOOLS"
cp "$OI_SRC/packages/sandbox-images/locks/tools/"package*.json "$OI_TOOLS/"
(
  cd "$OI_TOOLS"
  npm ci --ignore-scripts --no-audit --no-fund --loglevel=error
  # Only the reviewed native installers run, as in sandbox-images/install/tools.sh.
  node node_modules/@opencode/cli/postinstall.mjs
  node node_modules/bun/install.js
  rm -rf node_modules/@opencode/cli-*
)
# Pi (the `pi` harness) is plain JavaScript and needs no installer.
for command in opencode pi bun bunx pnpm; do
  ln -sf "$OI_TOOLS/node_modules/.bin/$command" "$OI_BIN/$command"
done

# Reported as SANDBOX_VERSION by every runtime started from this Phase.
"$OI_PYTHON_VENV/bin/python" -c 'import json, sys; print(json.load(open(sys.argv[1]))["runtimeVersion"])' \
  "$runtime_src/src/sandbox_runtime/runtime_manifest.json" >"$OI_HOME/runtime-version"

log "launcher"
for file in launcher.sh start-runtime.sh exec-runtime.py finalize-image.sh; do
  install -m 0755 "$OI_SRC/packages/beams-infra/$file" "$OI_BEAMS/$file"
done

log "verifying"
"$OI_PYTHON_VENV/bin/python" -c "import sandbox_runtime.entrypoint"
"$OI_BIN/opencode" --version >/dev/null
"$OI_BIN/pi" --version >/dev/null
command -v beamctl >/dev/null || { log "this beam has no beamctl"; exit 1; }
log "done"
