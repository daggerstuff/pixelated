# Clinical validity scorer job

`run-scorer.mjs` claims a queued `clinical_validity_runs` row, builds each
workspace session transcript from persisted `training_session_messages`
(trainee turns only, practice-or-synthetic sessions), runs the stdlib scorer
(`python3 -m training.clinical_validity_scorer --detail` with cwd `ai/`), and
persists `clinical_validity_run_items` plus the run aggregate.

## Enqueue

`POST /api/dashboard/clinical-validity/runs` accepts the request only when the
web process runs with `CLINICAL_VALIDITY_RUNNER=local`; otherwise it returns
`503 CLINICAL_VALIDITY_RUNNER_NOT_CONFIGURED`. A second request while a run is
queued or running returns `409 CLINICAL_VALIDITY_RUN_ACTIVE`. Successful
enqueue returns `202` and writes a `CLINICAL_VALIDITY_RUN_REQUESTED` audit row
with allowlisted metadata (`runId`, `scope`).

`GET /api/dashboard/clinical-validity` returns `{latestRun, runs}` for the
caller's workspace (or `{latestRun: null, runs: []}`) and `503` with
`Retry-After` when the database is unavailable.

## Run

```bash
DB_NAME="<disposable-db>"
env DATABASE_URL="" DB_HOST=/var/run/postgresql DB_PORT=5432 \
  DB_NAME="$DB_NAME" DB_USER=vivi DB_PASSWORD="" DB_SSL_MODE=disable \
  CLINICAL_VALIDITY_PYTHON=python3 CLINICAL_VALIDITY_AI_DIR="$PWD/ai" \
  node scripts/clinical-validity/run-scorer.mjs
```

Options: `--run-id <uuid>` claims one specific queued run. Without it, the
oldest queued run is claimed (`FOR UPDATE SKIP LOCKED`). The job prints one
JSON summary line to stdout. Missing Python exits 2 with
`CLINICAL_VALIDITY_PYTHON_MISSING`; missing DB env exits 2 with
`CLINICAL_VALIDITY_DB_NOT_CONFIGURED`; a missing scorer module exits 2 with
`CLINICAL_VALIDITY_SCORER_MISSING`. Missing config errors print
`{"code":"<STABLE_CODE>","missing":[...]}` on stderr.

## Verify

```bash
psql -h /var/run/postgresql -p 5432 -U vivi -d "$DB_NAME" -c \
  "SELECT id,status,session_count,scored_count,failed_count,aggregate FROM clinical_validity_runs ORDER BY created_at DESC LIMIT 1;"
psql -h /var/run/postgresql -p 5432 -U vivi -d "$DB_NAME" -c \
  "SELECT run_id,session_id,transcript_sha256,validity_score,classification,status,error_code FROM clinical_validity_run_items ORDER BY created_at DESC LIMIT 5;"
```

Per-session scorer failures are recorded on the item (`status = 'failed'`,
`error_code`, no fabricated score) without aborting the run. If every
transcript fails, the run is marked `failed` with
`CLINICAL_VALIDITY_SCORER_FAILED`. No pass rates are synthesized.

Negative check:

```bash
CLINICAL_VALIDITY_PYTHON=/nonexistent/python3 \
  node scripts/clinical-validity/run-scorer.mjs
# exit 2, stderr: {"code":"CLINICAL_VALIDITY_PYTHON_MISSING","missing":["CLINICAL_VALIDITY_PYTHON"]}
```

Tests:

```bash
NODE_ENV=test pnpm vitest run -c config/vitest.config.ts --coverage.enabled=false \
  apps/web/src/lib/services/clinical-validity \
  apps/web/src/pages/api/dashboard \
  apps/web/src/pages/api/dashboard/clinical-validity
```

Set `MIGRATION_036_SQL_TEST=1` and `CLINICAL_VALIDITY_SQL_TEST=1` with a
migrated disposable `DB_NAME` to run the live migration and scorer job tests.
