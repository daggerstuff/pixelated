#!/usr/bin/env bash

set -uo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT_DIR" || exit 1

OXLINT="./node_modules/.bin/oxlint"
CONFIG="./.oxlintrc.json"

if ! file_list_raw="$("$OXLINT" -c "$CONFIG" --debug=files .)"; then
  echo "Error: oxlint failed while enumerating lint targets." >&2
  exit 1
fi

file_list="$(printf '%s\n' "$file_list_raw" | sed '/^[[:space:]]*$/d')"

if [ -z "$file_list" ]; then
  echo "Error: no lint targets found (oxlint enumerated zero files)." >&2
  exit 1
fi

# tsgolint headless hangs on the full aggregate file set. Lint in bounded
# batches so every batch gets its own type-aware runner and the process never
# crosses the aggregate limit.
if ! printf '%s\n' "$file_list" | xargs -d '\n' -n 200 "$OXLINT" -c "$CONFIG"; then
  echo "Error: oxlint reported failures." >&2
  exit 1
fi
