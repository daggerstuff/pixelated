#!/usr/bin/env bash
# scripts/ci/security-regression-gate.sh
#
# Security regression gate (PIX-4143 / S9).
#
# Fails CI when a previously-remediated vulnerability is REINTRODUCED. This
# complements (does not replace) the vulnerability scanners in security.yml
# (CodeQL, Trivy, Checkov, pnpm audit, pip-audit) — those catch NEW issues;
# this gate catches KNOWN ones coming back.
#
# Current regression checks:
#   1. react-router / react-router-dom in the lockfile (advisory 1124282,
#      removed 2026-07-30 — see PIX-4165).
#   2. Known-vulnerable dependency versions previously remediated via pnpm
#      overrides (see guard_remediated_versions for the advisory list).
#
# NOTE: This lockfile-based check supersedes scripts/ci/check-react-router.mjs
# (PIX-4165) for CI purposes — the gate needs no `pnpm install` (grep on the
# lockfile only), while the .mjs uses `pnpm why`. The .mjs is retained as a
# standalone manual check. Keep the two in sync if the blocklist changes.
#
# Adding a new check:
#   Append a guard function below and call it from main(). Each guard must
#   set RETURN=1 on failure so the gate fails with a clear message.
#
# Exit codes:
#   0 — no regressions detected
#   1 — one or more known-vulnerable patterns reintroduced

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_ROOT"

RETURN=0
LOCKFILE="pnpm-lock.yaml"

# ---------------------------------------------------------------------------
# Guard 0: the lockfile must exist and be readable.
# A missing lockfile used to make the greps find nothing and pass, which is a
# silent hole: the gate cannot verify anything if the file is absent.
# ---------------------------------------------------------------------------
require_lockfile() {
  if [ ! -f "$LOCKFILE" ] || [ ! -r "$LOCKFILE" ]; then
    echo "::error::❌ $LOCKFILE is missing or unreadable at $REPO_ROOT/$LOCKFILE"
    echo "   The security regression gate fails closed without a readable lockfile."
    RETURN=1
    return 1
  fi
  return 0
}

# ---------------------------------------------------------------------------
# Guard 1: react-router / react-router-dom reintroduction
# ---------------------------------------------------------------------------
guard_react_router() {
  echo "::group::react-router reintroduction guard"
  if grep -qE 'react-router(-dom)?@' "$LOCKFILE"; then
    echo "::error::❌ react-router / react-router-dom detected in pnpm-lock.yaml"
    echo "   These packages were removed due to advisory 1124282 (CSRF in RSC mode)."
    echo "   Do not reintroduce them. See PIX-4165."
    RETURN=1
  else
    echo "✅ react-router / react-router-dom not present in the lockfile."
  fi
  echo "::endgroup::"
}

# ---------------------------------------------------------------------------
# Guard 2: known-vulnerable dependency versions
# Each entry was remediated with a pnpm override; matching it in the lockfile
# means a later resolution dropped the override and reintroduced the advisory.
# ---------------------------------------------------------------------------
guard_remediated_versions() {
  echo "::group::remediated dependency version guard"
  local found=0
  local pattern
  local patterns=(
    'shell-quote@1\.9\.0'      # 1241332 critical, fixed in 1.11.0
    'markdown-it@14\.2\.0'     # 1242600 / 1242672 high, fixed in 14.3.3
    'parse5@7\.3\.0'           # 1253787 high, fixed in 8.1.1
    'js-yaml@4\.3\.2'          # 1255210 high, fixed in 4.3.3
    'fast-uri@3\.1\.8'         # 1243098 / 1243104 moderate, fixed in 3.1.9
    'seroval@1\.6\.8'          # 1243609 / 1243611 moderate, fixed in 1.6.11
    'fast-xml-parser@5\.7\.0'  # 1251098 moderate, fixed in 5.12.1
    'semver@6\.3\.1'           # 1253089 moderate, fixed in 6.3.2
    'semver@7\.8\.5'           # 1253088 moderate, fixed in 7.8.6
    'minimatch@9\.0\.9'        # 1244623 / 1251034 moderate, fixed in 11.0.25+
    'minimatch@10\.2\.6'       # 1244623 / 1251034 moderate, fixed in 11.0.25+
  )

  for pattern in "${patterns[@]}"; do
    # Match only a resolved package entry ("  name@version:" or its snapshot
    # "  name@version: {}"), not an override key that names the vulnerable
    # version as its selector ("  name@version: patched").
    if grep -qE "^  ${pattern}:( \{\})?\$" "$LOCKFILE"; then
      echo "::error::❌ known-vulnerable lockfile resolution reintroduced: $pattern"
      found=1
    fi
  done

  if [ "$found" -eq 0 ]; then
    echo "✅ None of the remediated vulnerable versions are present in the lockfile."
  else
    RETURN=1
  fi
  echo "::endgroup::"
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------
if require_lockfile; then
  guard_react_router
  guard_remediated_versions
fi

if [ "$RETURN" -ne 0 ]; then
  echo "::error::Security regression gate FAILED — known-vulnerable patterns were reintroduced."
  exit 1
fi

echo "✅ Security regression gate passed."
