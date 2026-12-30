# docs-registers-reconcile evidence (2026-12-30)

Fresh local validation of the pilot-truth documentation reconciliation on
`feat/pilot-truth` at `cc3a2024c81c98712aea943e07edd917f43caa49`. Nothing was
pushed or deployed; no model calls were made; all data was synthetic.

## Files

- `pinned-commit.txt` — mission pin, proof pins, docs submodule branch/head,
  disposable DB names.
- `reconcile-l05-before-prepare.txt` — L05 truth reconciliation before driving
  the journey: exit 1, FAIL (`passed=29 failed=2`; `cohort.source.non-vacuous`
  and `export.present` failed as expected).
- `reconcile-l05-prepare.txt` — `--prepare` run that drove the W2 journey and
  requested the W3 JSON export: exit 0, PASS (`passed=7 failed=0`).
- `reconcile-l05-clean.txt` — clean rerun: exit 0, PASS (`passed=89 failed=0`),
  including audit/cohort/export reconciliation and the 56-surface sweep
  (`real=15 gated=14 removed=8 honest-empty=19 failed=0`).
- `playwright-e2e.txt` — fresh Playwright journey rerun on this pin: exit 0,
  `3 passed (1.5m)`.
- `rehearsal-sql-validation.txt` — `docs/production-ready/rehearsal.sql`
  validated against a fresh 001–032 DB (applied twice), the minimal 017 coach
  schema, the `COACH_SQL_TEST=1` route SQL test (21/21), and
  `run-coach-restore.sh` (exit 0).
- `docs-submodule.diff` — diff of the docs submodule changes on branch
  `docs/pilot-truth` from `57a1402765eec5d13220ce3dbdb3bd6b1193401e` to
  `0ea538968bdd823bb9109fa338fcc2081b801b82`.
- `gitlink.txt` — parent gitlink diff and submodule status.
- `grep-no-contradictory.txt` — grep output showing STATUS.md only states
  NO-GO for interactive/enrollment/customer launch, SCENARIOS.md records the
  authored synthetic catalog and limited approval status, and L04/L05/G2 stay
  `OPEN` with owner decisions still `OWNER DECISION`/`OPEN`.

## Result

`planning/pilot-readiness-2026-11-04/LAUNCH_DECISIONS.md` rows L04, L05 and G2
plus the verification section record the measured evidence above and keep the
decision **NO-GO. Enrollment and customer launch are not authorized.** No
launch-ready, clinical or efficacy claim is made.
