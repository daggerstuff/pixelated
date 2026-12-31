# Fix README registers and coach env documentation evidence

**Recorded:** 2026-12-30 (local `feat/pilot-truth`, nothing pushed or deployed)

**Pinned parent commit:** `8fab459102b5ac80e07bbf276316edc0d619623c`
(`docs(pilot-truth): pin validation commit, document coach env vars, bump docs`)

**Docs branch commit:** `997d9b7753170fc8940dae32b830f92f04bc635a`
(`docs(pilot-truth): note model double port 18736 for coach browser rehearsal`
on `docs/pilot-truth`)

**Validation tip and follow-up fix commits (observed in git log):**

- `95d6f34760d520abefabb8714c5045de7aef8127` — round-1 user-testing validation
  tip (`test(bias-detection): add tracked bias service validation double`)
- `3e57befffec733bd7b1952be2c512673c3bc3bb8` — `fix(backup): repair
  recovery-test database split`
- `dcd7d50fb797569c86c60dcb6b020541c5045195` — `fix(coach): make browser
  rehearsal script self-contained`
- `5b0152ee5800b2077941e0ca204cccc227527383` — `fix(db): map 3D000 to
  database-unavailable and repair cohort live mock`
- Later docs-only commits do not change runtime behavior.

## What changed

- **`planning/pilot-readiness-2026-11-04/LAUNCH_DECISIONS.md`**: the top
  reconciliation note, the G2 row, and the production-grade verification
  section now name the round-1 validation tip `95d6f3476` and the three
  production-grade fix commits that follow it (`3e57befff`, `dcd7d50fb`,
  `5b0152ee5`), and state that later docs-only commits do not change runtime
  behavior. The register decision remains **NO-GO**; owner decisions stay
  `OPEN`/`OWNER DECISION`.
- **`README.md`**: the environment variable table now lists
  `COACH_UPSTREAM_URL`, `COACH_RESTORE_MODE`, `COACH_RESTORE_MANIFEST`,
  `COACH_REPLAY_RECEIPT`, and `COACH_REPLAY_RECEIPT_SHA256`; a new
  "Coach panel, upstream, and restore variables" table documents each variable
  with its default and semantics derived from
  `apps/web/src/pages/api/training/sessions/[sessionId]/coach.ts`:
  - `COACH_UPSTREAM_URL` defaults to `http://127.0.0.1:18732/coach` in
    development and to `404` outside development; a configured value must be
    an `https:` origin with no credentials/query/fragment and a `/` path (the
    route calls `{origin}/coach`); the Cloudflare deploy workflow sets
    `https://coach-pilot.pixelatedempathy.com` while the authorization window
    is open.
  - `COACH_RESTORE_MODE` is disabled when unset; any defined value other than
    `required` returns `404`; `required` verifies the manifest, receipt, and
    receipt digest before session authentication and requires
    `current_database()` to match the receipt's `coach_browser_<digits>`
    database name.
  - `COACH_RESTORE_MANIFEST` is the manifest text (`coach-restore-v3` on line
    1, 10-digit Unix expiry on line 7 within 1..900 seconds, SHA-256 bound
    into the receipt).
  - `COACH_REPLAY_RECEIPT` is the newline-terminated `coach-replay-v1` receipt
    (database name, release digest, manifest SHA-256, `replayed`); the restore
    script does not emit this route receipt.
  - `COACH_REPLAY_RECEIPT_SHA256` is the separately supplied SHA-256 hex
    digest of the receipt.
- **`docs` submodule (`docs/production-ready/RUNBOOK.md`)**: the coach browser
  rehearsal prerequisite now says ports `18732`, `18734`, `18735`, and `18736`
  must be free, with the tracked model double falling back to the first free
  port in `18740-18799` when `18736` is busy (exit 1 when none is free),
  matching `scripts/testing/run-coach-browser.sh`. The parent gitlink is
  bumped from `0b0b10414a67ea15fdaeffb1a1b8bde0d2fbf658` to
  `997d9b7753170fc8940dae32b830f92f04bc635a`.

## Verification

Raw command output is in `verification.txt`.

| Check | Exit | Observation |
| --- | --- | --- |
| `pnpm exec markdownlint --config .markdownlint.json README.md tests/e2e/README.md planning/pilot-readiness-2026-11-04/evidence/pilot-truth/readme-production-grade/README.md planning/pilot-readiness-2026-11-04/evidence/pilot-truth/fix-readme-registers-commit-env/README.md` | 0 | no markdownlint findings |
| `pnpm exec markdownlint --config .markdownlint.json planning/pilot-readiness-2026-11-04/LAUNCH_DECISIONS.md` | 0 | no markdownlint findings |
| `pnpm lint:no-suppressions` | 0 | scanned 3246 files, no forbidden suppression tokens |
| secret scan regex over `README.md`, `LAUNCH_DECISIONS.md`, `docs/production-ready/RUNBOOK.md`, and this evidence directory | 1 (grep: no matches) | no bearer tokens, JWTs, or credential assignments |
| `git diff --check` before the pinned commit | 0 | no whitespace errors |
| `git -C docs status --short --branch` | 0 | clean at `997d9b7753170fc8940dae32b830f92f04bc635a` on `docs/pilot-truth` |

## Honesty boundary

Everything above is local to `feat/pilot-truth` with synthetic content only.
Nothing was pushed, deployed, or run against remote Neon. The planning
register remains **NO-GO** for enrollment, customer launch, and broader
production; no launch-ready, clinical, or efficacy claim is made.
