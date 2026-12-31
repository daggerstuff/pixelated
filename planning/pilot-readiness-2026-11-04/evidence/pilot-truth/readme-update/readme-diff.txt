diff --git a/README.md b/README.md
index aa2edbbf2..8c0d05e94 100644
--- a/README.md
+++ b/README.md
@@ -198,6 +198,183 @@ pnpm submodules:sync                      # Re-sync after pull
 
 ---
 
+## Pilot-truth: trainee journey and truth surfaces
+
+The `feat/pilot-truth` branch adds a local, Postgres-backed pilot build
+(migrations `027`–`032`). All content is synthetic-only: no PHI, no clinical or
+efficacy claims, and no model or external network calls in the journey path.
+
+### Trainee journey
+
+- **Roles:** `trainee` and `faculty` join the role vocabulary; legacy
+  `therapist` keeps trainee-journey access, and `admin` passes faculty review
+  through the wildcard permission. Capability helpers live in
+  `apps/web/src/lib/auth/training-roles.ts`.
+- **Catalog and sessions:** `/training` lists the three approved synthetic
+  scenarios (`synthetic-meeting-discomfort`, `synthetic-missed-goal`,
+  `synthetic-asking-help`) from `apps/web/src/data/scenarios/catalog.v2.json`,
+  shows session history, and creates sessions at `/training/sessions/new` via
+  `POST /api/training/sessions`. The loader fails closed on malformed or
+  unapproved artifacts.
+- **Session page:** `/training/session/[sessionId]` renders persisted trainee and
+  client messages. `POST /api/training/sessions/[sessionId]/messages` writes the
+  trainee message and a deterministic scripted client reply in one transaction
+  and preserves the 8 s deadline/`503` behavior.
+- **Feedback:** `GET/POST /api/training/sessions/[sessionId]/feedback` produces
+  deterministic rubric scores citing persisted trainee turn IDs, stores one row
+  per transcript revision, and returns `409 coaching-transcript-one-sided` for a
+  one-sided transcript.
+- **Retry:** `POST /api/training/sessions/[sessionId]/retry` creates a linked
+  attempt (same root, trainee, workspace, scenario, and opening; capped at 5);
+  `GET /api/training/sessions/[sessionId]/attempts` lists the chain.
+- **Faculty review:** `/training/faculty-review` and
+  `/api/training/faculty/sessions*` let `faculty`/`admin` list workspace
+  sessions, read transcripts, and store cited faculty feedback.
+- **Events and cohort measures:** journey mutations write
+  `training_journey_events` in the same transaction; `/api/training/cohort-metrics`
+  and the `training_cohort_session_facts` / `training_cohort_daily` views expose
+  persisted counts without transcript text or PII.
+- **Coach panel:** `_LocalCoachPanel` stays behind the canary and
+  assigned-coach gate (`COACH_CANARY`, `COACH_RELEASE`, `COACH_LOCAL_KEY`).
+
+### Audit subsystem
+
+- Migration `027` adds `audit_logs.workspace_id` and `severity`. Astro-route
+  audit writes go through the allowlist redaction module
+  (`apps/web/src/lib/audit/redaction.ts`) and the Postgres writer
+  (`apps/web/src/lib/audit/postgres.ts`); `audit_logs.changes` never carries
+  emails, tokens, cookies, transcript text, or client profiles.
+- `GET /api/audit/metrics` (admin-only, workspace-scoped UTC buckets with
+  `Cache-Control: no-store`) and `GET /api/audit/logs` (paginated and filterable)
+  serve real rows; `/admin/audit-logs` renders them.
+
+### Patient-rights export
+
+- Migration `028` creates `data_exports`; the Postgres-only
+  `patientExportService` generates bounded JSON or sectioned CSV exports with a
+  24 h expiry and a SHA-256-hashed one-time download token.
+- Routes: `POST /api/patient-rights/request-export`,
+  `GET /api/patient-rights/list-exports`, `get-export-status`, `download-export`
+  (rejects `?token=`, accepts optional `X-Export-Token`), and `cancel-export`.
+  Downloads carry `Cache-Control: private, no-store`.
+- `/admin/patient-rights` reads real export and audit rows and shows an honest
+  unavailable state for deletion requests.
+
+### Dashboard and mock-surface sweep
+
+- `GET /api/dashboard` and `/dashboard` require a session and render real
+  workspace-scoped counts or honest empty states.
+- Every surface in `apps/web/src/lib/audit/mock-surface-inventory.json` (56
+  surfaces) has one disposition: `real` (Postgres-backed), `gated` (`410` with a
+  stable code and no bypass), `removed` (`404`), `honest-empty` (explicit empty
+  or unavailable state), or demo-only `label` (`simulated: true`). No surface
+  returns `200` with fabricated data. The inventory registry test and
+  `scripts/testing/sweep-mock-surfaces.mjs` enforce this.
+
+### Local validation path
+
+Validation runs on a disposable local Postgres database, the HTTPS identity
+fixture, and Astro dev inside the `18700`–`18799` port range. Never point
+validation at remote Neon and never commit `.env` files, tokens, cookies, or
+credentials.
+
+```bash
+# 1. Disposable Postgres database (local cluster on /var/run/postgresql:5432)
+DB="pilot_truth_$(date +%s)_$$"
+sudo -n -u postgres createdb -h /var/run/postgresql -p 5432 -O "$USER" -- "$DB"
+# If the role does not exist yet (migration 021 requires it), create it once:
+sudo -n -u postgres psql -h /var/run/postgresql -p 5432 -d postgres \
+  -c "CREATE ROLE pixelated_ehr_app NOLOGIN"
+export DATABASE_URL='' DB_HOST=/var/run/postgresql DB_PORT=5432 DB_NAME="$DB" \
+  DB_USER="$USER" DB_PASSWORD='' NODE_ENV=development
+pnpm db:migrate    # applies migrations 001-032; each new migration ships a .rollback.sql
+pnpm db:status
+
+# 2. Local HTTPS identity fixture (127.0.0.1:18734) + coach stub (127.0.0.1:18732)
+FIXDIR=/tmp/pilot-truth-fixture
+mkdir -p "$FIXDIR"
+openssl req -x509 -newkey rsa:2048 -nodes -days 1 \
+  -subj '/CN=localhost' -addext 'subjectAltName=IP:127.0.0.1' \
+  -keyout "$FIXDIR/key" -out "$FIXDIR/cert"
+node scripts/testing/coach-browser-fixture.cjs "$FIXDIR" &
+# Writes "$FIXDIR/tokens" and "$FIXDIR/bearer" with mode 0600; never print or commit them.
+
+# 3. Astro dev server for validation (127.0.0.1:18735)
+env DATABASE_URL='' \
+  DB_HOST=/var/run/postgresql DB_PORT=5432 DB_NAME="$DB" DB_USER="$USER" DB_PASSWORD='' DB_SSL_MODE=disable \
+  REDIS_URL=redis://127.0.0.1:6379/15 \
+  AUTH0_DOMAIN=127.0.0.1:18734 AUTH0_AUDIENCE=coach-rehearsal \
+  AUTH0_CLIENT_ID="<dummy-client-id>" AUTH0_CLIENT_SECRET="<dummy-client-secret>" \
+  AUTH0_MANAGEMENT_CLIENT_ID="<dummy-management-client-id>" \
+  AUTH0_MANAGEMENT_CLIENT_SECRET="<dummy-management-client-secret>" \
+  NODE_EXTRA_CA_CERTS="$FIXDIR/cert" E2E_TEST_AUTH=0 \
+  COACH_CANARY=1 COACH_RELEASE="<64-hex>" COACH_LOCAL_KEY="$(cat "$FIXDIR/bearer")" \
+  node node_modules/astro/bin/astro.mjs dev --host 127.0.0.1 --port 18735
+```
+
+Cold Astro listen takes 18–35 s and first route compile 3–14 s. `REDIS_URL` is
+required for browser sign-in (CSRF state; DB 15 isolates validation keys).
+Dummy `AUTH0_*` values are required even against the local fixture.
+`COACH_RELEASE` must be 64 hex characters and `COACH_LOCAL_KEY` at least 32
+characters for the coach panel gate. The tracked fixture stub mints `trainee`,
+`faculty`, and `unrelated` identities with 600 s tokens; validation runs that
+exercise `trainee`/`faculty`/`admin` role mapping, `/login` password sign-in, or
+`FIXTURE_TTL_SECONDS` extend it locally and never commit tokens.
+
+### Environment variables (names only)
+
+| Area                | Variables                                                                                                                                                                          |
+| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
+| Database            | `DATABASE_URL`, `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`, `DB_SSL_MODE`                                                                                           |
+| Identity / auth     | `AUTH0_DOMAIN`, `AUTH0_AUDIENCE`, `AUTH0_CLIENT_ID`, `AUTH0_CLIENT_SECRET`, `AUTH0_MANAGEMENT_CLIENT_ID`, `AUTH0_MANAGEMENT_CLIENT_SECRET`, `NODE_EXTRA_CA_CERTS`, `E2E_TEST_AUTH` |
+| Runtime / cache     | `NODE_ENV`, `REDIS_URL`                                                                                                                                                            |
+| Coach panel         | `COACH_CANARY`, `COACH_RELEASE`, `COACH_LOCAL_KEY`                                                                                                                                 |
+| Validation / E2E    | `BASE_URL`, `DISABLE_PLAYWRIGHT_WEBSERVER`, `PILOT_TRUTH_FIXTURE_DIR`, `PILOT_TRUTH_TRAINEE_TOKEN`, `PILOT_TRUTH_FACULTY_TOKEN`, `PILOT_TRUTH_TRAINEE_EMAIL`, `PILOT_TRUTH_TRAINEE_PASSWORD`, `PILOT_TRUTH_PGHOST`, `PILOT_TRUTH_PGPORT`, `PILOT_TRUTH_PGUSER`, `FIXTURE_TTL_SECONDS`, `GITHUB_EVENT_NAME`, `GITHUB_BASE_REF`, `EVIDENCE_IP_PREFIX` |
+
+### Test and validation commands
+
+```bash
+# Focused vitest (stop Astro dev first; the middleware timing test flakes under load)
+NODE_ENV=test pnpm vitest run -c config/vitest.config.ts --coverage.enabled=false --reporter=dot --maxWorkers=2 \
+  apps/web/src/pages/api/training apps/web/src/pages/api/audit apps/web/src/pages/api/patient-rights \
+  apps/web/src/pages/api/dashboard apps/web/src/lib/auth apps/web/src/lib/audit apps/web/src/lib/training \
+  apps/web/src/lib/services/patient-rights apps/web/src/lib/services/training apps/web/src/pages/training \
+  apps/web/src/components/training apps/web/src/components/audit apps/web/src/components/security \
+  apps/web/src/pages/admin/__tests__ apps/web/src/pages/dashboard apps/web/src/components/layout
+
+# Changed-file lint + suppression scan (diff against origin/staging)
+GITHUB_EVENT_NAME=pull_request GITHUB_BASE_REF=staging pnpm lint:ci && pnpm lint:no-suppressions
+
+# Type-aware oxlint on changed files (replaces tsc/astro check, which are banned)
+GITHUB_EVENT_NAME=pull_request GITHUB_BASE_REF=staging pnpm lint:ci:type-aware
+
+# Playwright trainee journey spec against the running stack (pass an explicit spec path)
+DISABLE_PLAYWRIGHT_WEBSERVER=1 BASE_URL=http://127.0.0.1:18735 DB_NAME="$DB" \
+  PILOT_TRUTH_FIXTURE_DIR="$FIXDIR" ./node_modules/.bin/playwright test \
+  --config=config/playwright.config.ts --project=chromium tests/e2e/pilot-truth/journey.spec.ts
+
+# Agent-browser evidence capture (screenshots, snapshots, console/network logs, psql readback)
+EVIDENCE_IP_PREFIX=198.18.44 BASE_URL=http://127.0.0.1:18735 DB_NAME="$DB" \
+  PILOT_TRUTH_FIXTURE_DIR="$FIXDIR" \
+  bash planning/pilot-readiness-2026-11-04/evidence/pilot-truth/run-agent-browser-evidence.sh
+
+# L05 truth reconciliation (audit buckets, cohort counts, export metadata, 56-surface sweep)
+# Add --prepare once on a fresh seeded DB to drive the journey and request an export first.
+node scripts/testing/reconcile-l05-truth.mjs --base-url http://127.0.0.1:18735 \
+  --fixture-tokens "$FIXDIR/tokens" --db-name "$DB"
+
+# Mock-surface sweep alone (expects seeded identities in the fixture token file)
+node scripts/testing/sweep-mock-surfaces.mjs --base-url http://127.0.0.1:18735 \
+  --fixture-tokens "$FIXDIR/tokens" --client-id "<seeded-client-uuid>"
+```
+
+The reconciliation and sweep scripts expect the seeded workspaces, users, and
+fixture token indices; `docs/production-ready/rehearsal.sql` mirrors the
+rehearsal schema. Clean up afterwards: stop Astro and the fixture by PID, drop
+the disposable database, and remove Playwright report directories.
+
+---
+
 ## Deployment
 
 Production is served from the Cloudflare Worker `pixelated-empathy` at
@@ -214,16 +391,16 @@ gate register is
 [`planning/pilot-readiness-2026-11-04/LAUNCH_DECISIONS.md`](planning/pilot-readiness-2026-11-04/LAUNCH_DECISIONS.md),
 and the current decision is
 [`planning/pilot-readiness-2026-11-04/evidence/mission-decision-2026-11-12.md`](planning/pilot-readiness-2026-11-04/evidence/mission-decision-2026-11-12.md).
-That decision is **NO-GO**, and the journey is now blocked on **content, not
-structure**: the trainee-to-faculty journey scaffolds exist and fail closed,
-each naming an owner and a stable blocker id, at `/training/scenarios`,
-`/training/sessions/new`, `/training/coaching` and `/training/faculty-review`,
-plus inline on `/training/session/<id>`. What is still missing is approved
-content and the decisions behind it — the scenario catalog, client personas, the
-synthetic-client reply model, the coaching rubric, the competency framework, and
-the faculty-review session-to-workspace relation. The standby origin is offline,
-and the evaluation/release bundle and owner approvals remain open. Enrollment
-and customer launch are not authorized.
+That decision is **NO-GO**. A local `feat/pilot-truth` build now implements the
+trainee → scripted client reply → deterministic feedback → retry → faculty
+review journey with three authored synthetic scenarios and persisted cohort
+events, alongside the real audit, patient-rights export, dashboard, and
+mock-surface sweep work described in
+[Pilot-truth](#pilot-truth-trainee-journey-and-truth-surfaces). That evidence is
+local only: the branch is not pushed or deployed, the release/deploy/rollback
+gate and evaluation bundle remain open, and owner decisions (buyer/program and
+named owners, scenario and rubric approval, support and offer terms, public
+claims) are still open. Enrollment and customer launch are not authorized.
 
 ---
 
diff --git a/tests/e2e/README.md b/tests/e2e/README.md
index 3527f43b6..75bab7b3d 100644
--- a/tests/e2e/README.md
+++ b/tests/e2e/README.md
@@ -22,6 +22,7 @@ The tests are organized into the following files:
   navigation
 - **user-experience.spec.ts**: Tests for UX features like page transitions and
   form interactions
+- **pilot-truth/journey.spec.ts**: Trainee journey proof (see below)
 
 ## Running the Tests
 
@@ -44,8 +45,39 @@ pnpm test:e2e:report
 ## Configuration
 
 E2E tests use the shared Playwright configuration at `config/playwright.config.ts`
-(`testDir: tests/`). Use the `pnpm test:e2e*` scripts above rather than ad-hoc
-config files under `tests/`.
+(`testDir: tests/`). That directory also contains Vitest `.test.ts` files, so
+unqualified `pnpm test:e2e` can fail during `--list`; pass explicit spec paths
+(or a narrowed temporary config) for targeted runs. Do not add ad-hoc config
+files under `tests/`.
+
+### Pilot-truth journey spec
+
+`tests/e2e/pilot-truth/journey.spec.ts` runs against an already-running Astro dev
+server on the disposable validation stack. It covers sign-in → scenario picker →
+session creation → messages with scripted client replies → reload persistence →
+deterministic feedback → retry attempt 2 → faculty review and feedback → trainee
+reload, plus cleared-cookie re-authentication and a failed-send retry with no
+duplicate trainee row.
+
+Inputs (names only; never hardcode tokens):
+
+- `BASE_URL` (for example `http://127.0.0.1:18735`) and
+  `DISABLE_PLAYWRIGHT_WEBSERVER=1`
+- `DB_NAME` for `psql` readback (optional `PILOT_TRUTH_PGHOST`,
+  `PILOT_TRUTH_PGPORT`, `PILOT_TRUTH_PGUSER`)
+- fixture tokens from `PILOT_TRUTH_TRAINEE_TOKEN` / `PILOT_TRUTH_FACULTY_TOKEN`
+  or `PILOT_TRUTH_FIXTURE_DIR/tokens`
+- optional `PILOT_TRUTH_TRAINEE_EMAIL` / `PILOT_TRUTH_TRAINEE_PASSWORD` to sign
+  in through the real `/login` form
+
+```bash
+DISABLE_PLAYWRIGHT_WEBSERVER=1 BASE_URL=http://127.0.0.1:18735 DB_NAME="<disposable>" \
+  PILOT_TRUTH_FIXTURE_DIR=/tmp/pilot-truth-fixture ./node_modules/.bin/playwright test \
+  --config=config/playwright.config.ts --project=chromium tests/e2e/pilot-truth/journey.spec.ts
+```
+
+Remove `config/playwright-report/`, `config/test-results/`, and root
+`test-results/` after runs; they are not evidence.
 
 ## Test Coverage
 
