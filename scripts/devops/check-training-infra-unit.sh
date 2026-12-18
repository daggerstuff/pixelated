#!/usr/bin/env bash
# check-training-infra-unit.sh — fail when the installed systemd user unit
# drifts from the tracked deploy unit (PIX-5202).
#
# The training-infra MCP was renamed training.mcp -> training.control_plane and
# the installed unit kept pointing at the old module for days: the service kept
# running a stale snapshot and would have crash-looped on restart. This check
# diffs the installed unit against the tracked one and verifies the module and
# env file it references actually exist.
#
# Usage: scripts/devops/check-training-infra-unit.sh
# Exit 0 = installed unit matches the tracked deploy unit. Exit 1 = drift.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TRACKED_UNIT="$REPO_ROOT/ai/training/control_plane/deploy/training-infra-mcp.service"
INSTALLED_UNIT="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/training-infra-mcp.service"
AI_ROOT="$REPO_ROOT/ai"

fail=0

if [[ ! -f "$TRACKED_UNIT" ]]; then
  echo "error: tracked unit not found: $TRACKED_UNIT" >&2
  exit 1
fi

if [[ ! -f "$INSTALLED_UNIT" ]]; then
  echo "error: installed unit missing: $INSTALLED_UNIT" >&2
  echo "       install it with: cp \"$TRACKED_UNIT\" \"$INSTALLED_UNIT\" && systemctl --user daemon-reload" >&2
  exit 1
fi

if ! diff -u "$TRACKED_UNIT" "$INSTALLED_UNIT"; then
  echo >&2
  echo "error: installed unit differs from tracked $TRACKED_UNIT" >&2
  echo "       reinstall: cp \"$TRACKED_UNIT\" \"$INSTALLED_UNIT\" && systemctl --user daemon-reload && systemctl --user restart training-infra-mcp" >&2
  fail=1
fi

# The ExecStart module must exist in the ai submodule, and the env file the
# unit references must exist on disk — both broke silently in the rename.
exec_start="$(grep -E '^ExecStart=' "$INSTALLED_UNIT" | head -1 | cut -d= -f2-)"
module="$(echo "$exec_start" | grep -oE 'training\.[a-z_.]+' | head -1 || true)"
if [[ -n "$module" ]]; then
  module_path="$AI_ROOT/$(echo "$module" | tr '.' '/').py"
  module_init="$AI_ROOT/$(echo "$module" | tr '.' '/')/__main__.py"
  if [[ ! -f "$module_path" && ! -f "$module_init" ]]; then
    echo "error: ExecStart module '$module' not found under $AI_ROOT" >&2
    echo "       the ai submodule may be on the wrong commit or the package was renamed again" >&2
    fail=1
  fi
fi

env_file="$(grep -oE 'TRAINING_MCP_ENV_FILE=[^ ]+' "$INSTALLED_UNIT" | head -1 | cut -d= -f2- || true)"
if [[ -n "$env_file" && ! -f "$env_file" ]]; then
  echo "error: TRAINING_MCP_ENV_FILE '$env_file' does not exist" >&2
  fail=1
fi

if [[ $fail -eq 0 ]]; then
  echo "ok: installed unit matches tracked deploy unit (${INSTALLED_UNIT})"
fi
exit $fail
