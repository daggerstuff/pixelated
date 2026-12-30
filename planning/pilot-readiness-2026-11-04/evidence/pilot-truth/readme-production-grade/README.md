# Production-grade docs and README reconciliation evidence

**Recorded:** 2026-12-30 (local `feat/pilot-truth`, nothing pushed or deployed)

**Pinned code commit:** `7b9785c9e5f43c600d8585d2ab954468ae6d753a`
(`docs(pilot-truth): reconcile production-grade README, registers, and docs gitlink`)

**Docs branch commit:** `0b0b10414a67ea15fdaeffb1a1b8bde0d2fbf658`
(`docs(pilot-truth): reconcile scenarios and extend rehearsal schema to 040` on
`docs/pilot-truth`)

**Parent gitlink:** `7b9785c9e` records `docs` at
`0b0b10414a67ea15fdaeffb1a1b8bde0d2fbf658`; both commit ids are recorded here.
The evidence files in this directory are recorded in the commit immediately
following `7b9785c9e` so the code under test stays pinned to `7b9785c9e`.

## What changed

- **Root `README.md`**: replaced the pilot-truth section with the production-grade
  system: migrations `029`–`040` (plus staging `027`/`028`), model-backed client
  replies and rubric helper contracts (`503 LLM_NOT_CONFIGURED`,
  `503 CLIENT_REPLY_UNAVAILABLE` + `Retry-After: 1`, `502 CLIENT_REPLY_INVALID`,
  `502 RUBRIC_INVALID`), generation provenance (`040`), audit/export, rebuilt
  production surfaces, the 66-surface sweep disposition, job scripts
  (`db-backup`, `verify-backup`, `recovery-test`, `run-scorer`), environment
  variable names, the tracked fixture, and the runnable local validation path.
  The local path now applies `docs/production-ready/rehearsal.sql` before
  `scripts/testing/pilot-truth-seed.sql` (the seed populates `coach_assignment`,
  which `db/migrations/026_coach_pilot_schema.sql` creates and `rehearsal.sql`
  mirrors) and grants local `BYPASSRLS` for the backup job's
  `FORCE ROW LEVEL SECURITY` EHR tables. No "extend it locally" caveat remains.
- **`tests/e2e/README.md`**: pilot-truth spec section describes the five
  model-backed journey/reload/retry/503/surface tests, the double pid-file
  control on `18736`/`18737`/`18738`, the tracked seed requirement, token
  indices `0/1/2/5`, and the double env names.
- **`scripts/testing/pilot-truth-seed.sql`**: new tracked seed combining the
  truth-infrastructure and journey-foundation seed data (25 users, 8
  workspaces, 11 sessions, 22 auth accounts, 1,016 audit rows, 1 data export,
  2 coach assignments, 0 journey events). Applied twice to a fresh
  `001`–`040` + `rehearsal.sql` database with exit 0 and identical readback
  (`seed-idempotency.txt`).
- **`planning/pilot-readiness-2026-11-04/LAUNCH_DECISIONS.md`**: L04, L05, and
  G2 forward wording and the production-grade verification subsection updated;
  every remaining owner decision stays `OPEN`/`OWNER DECISION`, the decision
  stays **NO-GO** for enrollment, customer launch, and broader production, and
  earlier evidence history is preserved.
- **`docs/production-ready/` (docs branch `docs/pilot-truth`)**: `STATUS.md`
  already recorded staging's December 29 allowlisted-cohort GO while preserving
  the planning register's NO-GO for enrollment/customer launch/broader
  production, so it needed no edit. `SCENARIOS.md` now describes model-backed
  client replies and the model-backed rubric helper (`buildRubricEvaluation`,
  `validateCitedTurnIds`, `RubricInvalidError`/`502 RUBRIC_INVALID`, provenance
  `040`, no scripted fallback). `rehearsal.sql` extends from 788 to 1,339 lines
  and mirrors migrations `026`–`040`, including staging `027`/`028`,
  `coach_result.feedback`, practice-or-synthetic gating, and guarded idempotent
  blocks `035`–`040` with role grants/revokes.
- **Wording cleanup**: no "scripted client reply" wording remains in
  `README.md`, `tests/e2e/README.md`, or `docs/production-ready/SCENARIOS.md`.

## Local validation path as written (fresh database)

Disposable local Postgres database
`pilot_truth_1798652054_1400726`, migrated through `040` (41 migrations
applied, `pending=0`), then `rehearsal.sql` and `pilot-truth-seed.sql`. Seed
readback: `users=25 workspaces=8 sessions=11 auth_accounts=22 audit_logs=1016
data_exports=1 coach_assignment=2 tables_035_040=5`.

| Step | Exit | Observation | Log |
| --- | --- | --- | --- |
| README schema path (migrate, status, rehearsal, seed) | 0 | 41 migrations applied; `040_training_generation_provenance.sql` applied; seed readback above | `readme-schema-seed.txt` |
| Playwright pilot-truth spec (5 tests) | 0 | `5 passed (1.2m)` against fixture + doubles + Astro on `18735` | `playwright-e2e.txt` |
| Agent-browser evidence driver | 0 | `screenshots=27`, `snapshots=54`, 224 `OK` checks, 140 `OK smoke` checks; provenance aggregate `client_reply:3\|rubric:1`; no `410` or fabricated `200` | `agent-browser.txt`, `agent-browser/` |
| Sweep (`sweep-mock-surfaces.mjs`) | 0 | `real=40 gated=0 removed=10 honest-empty=16 failed=0` (66/66) | `sweep.txt` |
| L05 reconcile before prepare | 1 | expected `passed=31 failed=2`: `cohort.source.non-vacuous` (no W2 journey yet) and `export.present` (no W3 export yet) | `reconcile-before-prepare.txt` |
| L05 reconcile `--prepare` | 0 | `passed=7 failed=0`; model-backed replies and W3 export created | `reconcile-prepare.txt` |
| L05 reconcile clean | 0 | `passed=91 failed=0` | `reconcile-clean.txt` |
| Clinical scorer job example | 0 | `{"status":"idle","runId":null}` (no queued run) | `job-clinical-example.txt` |
| Backup job example | 0 | `{"status":"succeeded","runId":"ca1032e6-e666-4684-8096-d91852f16f85","sizeBytes":308603,"plaintextSizeBytes":308571,...}` | `job-backup-example.txt` |
| Clinical scorer missing config | 2 | `{"code":"CLINICAL_VALIDITY_PYTHON_MISSING",...}` | `job-clinical-missing-python.txt` |
| Backup job missing key | 2 | `{"code":"BACKUP_ENCRYPTION_KEY_MISSING",...}` | `job-backup-missing-key.txt` |

Command lines and exit codes are in `commands.txt` (the temporary backup
encryption key argument is redacted). The README order matters: Playwright and
agent-browser run before the reconciliation `--prepare` step because the
agent-browser surface smoke asserts W2 starts with an empty cohort. An earlier
run that executed `--prepare` first failed at
`smoke analytics W2 cohort sessions: expected [0] actual [2]`; the documented
order passes.

## Rehearsal and coach schema validation

- `rehearsal.sql` applied twice to a fresh `001`–`040` database with exit 0;
  the second pass emitted only `already exists, skipping` notices. Readback:
  `evaluations`, `clinical_validity_runs`, `backup_runs`, `recovery_test_runs`,
  and `training_generation_provenance` present; `audio_recordings` has
  `workspace_id`, `status`, and `sha256`. Log: `rehearsal-idempotency.txt`.
- `COACH_SQL_TEST=1` coach route SQL test ran the 4-column `users`/`sessions`
  harness schema with `017_training_session_messages.sql`,
  `docs/production-ready/rehearsal.sql`, `028_coach_feedback_sentence.sql`, and
  `032_training_message_authors.sql`: **22 passed (22)**, exit 0. Log:
  `coach-sql-test.txt`.
- `bash scripts/testing/run-coach-restore.sh`: exit 0; verified backup/restore,
  traffic-gate refusals, deletion replay, and faculty reassignment. Log:
  `coach-restore.txt`.

## Checks and cleanup

- `pnpm exec markdownlint --config .markdownlint.json README.md
  tests/e2e/README.md` exited 0 (also run by the pre-commit hook on staged
  Markdown). `SCENARIOS.md` keeps the docs file's pre-existing long-line
  (`MD013`) style; the docs branch does not gate on that rule.
- `pnpm lint:no-suppressions` exited 0: scanned 3,233 files, no forbidden
  suppression tokens.
- `git diff --check` clean; `git -C docs status` clean; parent worktree clean
  at `7b9785c9e` before adding this evidence directory.
- Secret scan over this evidence directory found no bearer tokens, JWTs,
  fixture password, or backup key material after redacting the temporary key
  from `commands.txt`. Pre-commit secret scan passed on the staged code commit.
- `rg` confirmed no `scripted client reply`/`scripted reply` wording remains in
  `README.md`, `tests/e2e/README.md`, or `SCENARIOS.md`, and no "extend it
  locally" caveat remains in the README.
- Cleanup: stopped Astro/fixture/doubles (ports `18732`, `18734`–`18738` free;
  unrelated dev server on `5173` untouched), dropped all disposable
  `pilot_truth_*` databases, removed fixture temp directories, and reverted
  the local `BYPASSRLS` grant (`rolbypassrls=false`).

## README accuracy correction (2026-12-30)

Scrutiny round 1 found two false claims in the READMEs above: the message route
was described as one transaction (it uses two transactions with the model call
outside any transaction or row lock), and `rehearsal.sql` was described as
supplying `coach_assignment` (that table is created by
`db/migrations/026_coach_pilot_schema.sql`; `rehearsal.sql` is an idempotent
mirror of migrations 026–040). Both are corrected in pinned commit
`8cb238ace43b3cedd328a4682c333d4f228b22b3`
(`docs(pilot-truth): correct README accuracy claims`), together with the other
cross-check corrections listed in `readme-accuracy-fix.txt`. Markdownlint passed
on `README.md`, `tests/e2e/README.md`, and this file.

## Honesty boundary

Everything above is local to `feat/pilot-truth` with synthetic data. Nothing
was pushed, deployed, or run against remote Neon. L04/L05/G2 and the remaining
owner decisions are still open, and the planning decision remains **NO-GO** for
enrollment, customer launch, and broader production; no launch-ready,
clinical, or efficacy claim is made.
