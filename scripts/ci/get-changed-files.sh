#!/usr/bin/env bash
# scripts/ci/get-changed-files.sh
#
# Collect changed files from a GitHub Actions event into a file.
#
# Base resolution:
#   1. PR_BASE_SHA (explicit override) or the pull_request payload's
#      `pull_request.base.sha` for pull_request/pull_request_target events.
#      If no payload is available locally, fall back to the merge base of
#      `origin/$GITHUB_BASE_REF` and HEAD.
#   2. The push payload's `before` for push events (unless it is the all-zero
#      sentinel used for branch creation).
#   3. The first parent of GITHUB_SHA (`<sha>^1`) as a fallback for
#      workflow_dispatch, new-branch pushes, or other events.
#
# A merge commit is diffed against its first parent, never `git show <merge>`
# (whose combined diff is empty). Missing base/head objects are fetched; if
# either cannot be resolved the script exits nonzero rather than emitting an
# empty list. A legitimately empty diff (base tree == head tree) exits 0 with
# an empty output file.
#
# Usage: get-changed-files.sh [output-path]
#   output-path   File to write changed file list (default: /tmp/changed_files.txt)
#
# Exit codes:
#   0 — files collected successfully (possibly zero files for a true no-op diff)
#   1 — failed to determine the base/head or to compute the diff
#
# Required env:
#   none; GITHUB_SHA defaults to HEAD when run locally
# Optional env:
#   GITHUB_SHA, GITHUB_EVENT_NAME, GITHUB_EVENT_PATH, GITHUB_BASE_REF,
#   PR_BASE_SHA

set -euo pipefail

OUTPUT_PATH="${1:-/tmp/changed_files.txt}"
: "${OUTPUT_PATH:?missing output path}"

log() {
  printf '%s\n' "$*" >&2
}

ensure_object_exists() {
  local sha="$1"
  if [ -z "$sha" ]; then
    return 1
  fi
  if git cat-file -e "${sha}^{commit}" 2>/dev/null; then
    return 0
  fi
  log "Warning: Commit $sha is not present locally. Attempting to fetch..."
  if git fetch --no-tags origin "$sha" >/dev/null 2>&1; then
    if git cat-file -e "${sha}^{commit}" 2>/dev/null; then
      return 0
    fi
  fi
  log "Warning: Failed to fetch commit $sha."
  return 1
}

# Print a string value from a JSON event payload.
# Exit 0 with the value, 1 when the key is missing/null/empty, 2 when the
# payload cannot be read or parsed (or no JSON parser is available).
json_get() {
  local file="$1"
  local key_path="$2"
  if [ ! -f "$file" ]; then
    return 2
  fi
  local rc=0
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$file" "$key_path" <<'PY' || rc=$?
import json
import sys

path = sys.argv[1]
keys = sys.argv[2].split(".")
try:
    with open(path, encoding="utf-8") as fh:
        data = json.load(fh)
except Exception:
    sys.exit(2)
current = data
for key in keys:
    if not isinstance(current, dict) or key not in current:
        sys.exit(1)
    current = current[key]
if current is None or current == "":
    sys.exit(1)
print(current)
PY
    return "$rc"
  fi
  if command -v node >/dev/null 2>&1; then
    node -e '
      const fs = require("node:fs");
      const [file, keyPath] = process.argv.slice(1);
      let data;
      try {
        data = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch {
        process.exit(2);
      }
      let current = data;
      for (const key of keyPath.split(".")) {
        if (!current || typeof current !== "object" || !(key in current)) {
          process.exit(1);
        }
        current = current[key];
      }
      if (current === null || current === undefined || current === "") {
        process.exit(1);
      }
      process.stdout.write(String(current));
    ' "$file" "$key_path" || rc=$?
    return "$rc"
  fi
  log "Error: neither python3 nor node is available to parse the GitHub event payload."
  return 2
}

event_field() {
  local file="$1"
  local key_path="$2"
  local value=""
  local rc=0
  value="$(json_get "$file" "$key_path")" || rc=$?
  if [ "$rc" -eq 0 ]; then
    printf '%s\n' "$value"
    return 0
  fi
  if [ "$rc" -eq 2 ]; then
    log "Error: failed to read or parse GitHub event payload at $file."
    exit 1
  fi
  return 1
}

HEAD_SHA="${GITHUB_SHA:-HEAD}"
if ! ensure_object_exists "$HEAD_SHA"; then
  echo "Error: head commit $HEAD_SHA is not available locally and could not be fetched." >&2
  exit 1
fi

EVENT_NAME="${GITHUB_EVENT_NAME:-}"
EVENT_PATH="${GITHUB_EVENT_PATH:-}"
BASE_SHA=""

if [ -n "${PR_BASE_SHA:-}" ]; then
  BASE_SHA="$PR_BASE_SHA"
elif [ "$EVENT_NAME" = "pull_request" ] || [ "$EVENT_NAME" = "pull_request_target" ]; then
  if [ -n "$EVENT_PATH" ] && [ -f "$EVENT_PATH" ]; then
    BASE_SHA="$(event_field "$EVENT_PATH" "pull_request.base.sha" || true)"
  fi
  if [ -z "$BASE_SHA" ] && [ -n "${GITHUB_BASE_REF:-}" ]; then
    BASE_REF="origin/${GITHUB_BASE_REF}"
    if ! git rev-parse --verify "${BASE_REF}^{commit}" >/dev/null 2>&1; then
      log "Warning: Base ref $BASE_REF is not present locally. Attempting to fetch..."
      git fetch --no-tags origin "$GITHUB_BASE_REF" >/dev/null 2>&1 || true
    fi
    if git rev-parse --verify "${BASE_REF}^{commit}" >/dev/null 2>&1; then
      BASE_SHA="$(git merge-base "$BASE_REF" "$HEAD_SHA" 2>/dev/null || true)"
    fi
  fi
  if [ -z "$BASE_SHA" ]; then
    echo "Error: pull_request event has no pull_request.base.sha and GITHUB_BASE_REF did not resolve to a merge base (PR_BASE_SHA is unset); cannot determine the diff base." >&2
    exit 1
  fi
elif [ "$EVENT_NAME" = "push" ]; then
  if [ -n "$EVENT_PATH" ] && [ -f "$EVENT_PATH" ]; then
    BASE_SHA="$(event_field "$EVENT_PATH" "before" || true)"
  fi
  if [ -n "$BASE_SHA" ] && [[ "$BASE_SHA" =~ ^0+$ ]]; then
    BASE_SHA=""
  fi
fi

if [ -n "$BASE_SHA" ]; then
  if ! ensure_object_exists "$BASE_SHA"; then
    echo "Error: base commit $BASE_SHA is not available locally and could not be fetched." >&2
    exit 1
  fi
  DIFF_BASE="$BASE_SHA"
  DIFF_DESCRIPTION="event base $DIFF_BASE"
else
  if ! DIFF_BASE="$(git rev-parse --verify "${HEAD_SHA}^1" 2>/dev/null)"; then
    echo "Error: cannot determine a diff base: no base SHA from the event and $HEAD_SHA has no first parent." >&2
    exit 1
  fi
  DIFF_DESCRIPTION="first parent $DIFF_BASE of $HEAD_SHA"
fi

TMP_OUTPUT="$(mktemp "${TMPDIR:-/tmp}/changed-files.XXXXXX")"
cleanup() {
  rm -f "$TMP_OUTPUT"
}
trap cleanup EXIT

if ! git diff --name-only "$DIFF_BASE" "$HEAD_SHA" > "$TMP_OUTPUT"; then
  echo "Error: git diff failed for $DIFF_BASE..$HEAD_SHA." >&2
  exit 1
fi

mkdir -p "$(dirname "$OUTPUT_PATH")"
mv "$TMP_OUTPUT" "$OUTPUT_PATH"
trap - EXIT

if [ -s "$OUTPUT_PATH" ]; then
  echo "Collected $(wc -l < "$OUTPUT_PATH" | tr -d ' ') changed file(s) into $OUTPUT_PATH ($DIFF_DESCRIPTION)."
else
  echo "No files changed between $DIFF_DESCRIPTION and $HEAD_SHA."
fi
