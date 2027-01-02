#!/usr/bin/env bash
# Maps a zap-baseline.py exit code to the DAST CI gate result.
#
# zap-baseline.py exits with:
#   0 = clean
#   2 = WARN-level findings only (accepted by this gate)
#   1 = FAIL-level findings
#   3+ = config or runtime error (for example, an invalid -c config file)
#
# Only 0 and 2 are successful scans. Every other code fails the gate so a
# broken ZAP invocation can never be reported as a passing scan.
set -euo pipefail

if [[ "$#" -ne 1 ]]; then
  echo "Usage: $0 <zap-exit-code>" >&2
  exit 64
fi

code="$1"
case "${code}" in
  0)
    echo "ZAP baseline scan completed with no findings (exit code 0)."
    exit 0
    ;;
  2)
    echo "ZAP baseline scan completed with WARN-level findings only (exit code 2)."
    exit 0
    ;;
  1)
    echo "::error::ZAP found FAIL-level security findings (exit code 1). See the zap/ artifact."
    exit 1
    ;;
  *)
    echo "::error::ZAP baseline scan did not complete cleanly (exit code ${code}). This is a config or runtime error, not a passing scan. See the zap/ artifact and job logs."
    exit 1
    ;;
esac
