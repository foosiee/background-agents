#!/usr/bin/env bash
# Run by the control plane in an image build's beam once the build has
# reported success (BEAMS_FINALIZE_IMAGE_PATH in control-plane
# src/sandbox/providers/beams-provider.ts).
#
# Stops the build runtime, clears what the run left in /home, and takes the
# Phase's final snapshot, which ends the build and shuts the beam down. Only
# tsh's JSON goes to stdout: the control plane reads the digest from it.
set -Eeuo pipefail

OI_HOME="$HOME/.openinspect"
OI_RUN_DIR="/tmp/openinspect-$(id -u)"

log() { printf 'openinspect-finalize: %s\n' "$*" >&2; }

beamctl stop --prune openinspect-backstop >/dev/null 2>&1 || true
beamctl stop --prune openinspect-runtime >/dev/null 2>&1 || true

# The build environment (clone token, callback token, scope secrets) is in the
# run directory, outside /home already; it goes anyway. In /home, the run's
# state, logs and boot marker would only mislead the sessions started from it.
rm -rf "$OI_RUN_DIR" "$OI_HOME/state" "$OI_HOME/boot-complete" "$OI_HOME"/supervisor.log*
sync
log "taking the final snapshot"

# --force leaves out what the boot made outside /home (the /workspace link,
# the credential shim); every session's boot makes them again.
exec tsh phase snapshot --format=json --final --force
