<div align="center">
  <img src="public/android-chrome-512x512.png" alt="Pixelated Empathy Logo" width="140" />

  <br />

# Pixelated Empathy

**Pioneering the digital frontier of mental health.**

  <br />

  <p align="center">
    <a href="https://pixelatedempathy.com"><img src="https://img.shields.io/badge/Focus-Clinical%20AI-2E3440?style=for-the-badge" alt="Focus"></a>
    <a href="https://pixelatedempathy.com/contact"><img src="https://img.shields.io/badge/Status-Early%20Access-A3BE8C?style=for-the-badge" alt="Status"></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-Proprietary-BF616A?style=for-the-badge" alt="License"></a>
  </p>
</div>

<br />

## The Vision

Pixelated Empathy is fundamentally reshaping the mental health landscape.
Historically, the clinical world has pushed back against integrating deeply with
the digital realm—often out of valid concerns for safety, empathy, and privacy.

We are here to bridge that gap in a highly positive and beneficial way. By
merging clinical rigor with advanced, carefully aligned AI, we create
environments where high-stakes, human-centered teams can practice, analyze, and
evolve their emotional intelligence before stepping into real-world scenarios.

Our goal moving forward is to scale deep, genuine empathy through digital
platforms without losing the profoundly human essence of care. We believe that
by thoughtfully bringing therapeutic principles into the digital realm, we can
unlock new paradigms for training, healing, and connection.

---

## Quick Start

### Prerequisites

| Requirement | Version | Check                 |
| ----------- | ------- | --------------------- |
| Node.js     | >= 26   | `node --version`      |
| pnpm        | 12.29.0 | `pnpm --version`      |
| Python      | 3.14    | `python3 --version`   |
| uv          | latest  | `uv --version`        |
| PostgreSQL  | 17+     | `psql --version`      |
| Redis       | 7+      | `redis-cli --version` |
| Docker      | latest  | `docker --version`    |

### Setup

```bash
# 1. Clone with submodules (or init them after cloning)
git clone --recursive https://github.com/daggerstuff/pixelated.git
cd pixelated

# If already cloned without --recursive:
git submodule update --init --recursive

# 2. Install dependencies
pnpm install

# 3. Start the dev server
pnpm dev
```

The app runs at **http://localhost:5173**.

> **Submodule Note:** This repo uses three git submodules (`ai/`, `foresight/`,
> `docs/`). After any clone or pull, run
> `git submodule update --init --recursive` to sync them. Without this step,
> those directories will be empty.

### All Services

To run the full stack (web + AI services + bias detection + analytics + worker):

```bash
pnpm dev:all-services
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the complete developer guide.

---

## The Ecosystem

This platform operates as a cohesive unit across four primary repositories.
Together, they form the secure, intelligent backbone of our clinical AI engine:

| Repository                                                            | Role                                                                                               |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| **[pixelated](https://github.com/daggerstuff/pixelated)** (Main Core) | Primary orchestrator: application surfaces, clinical dashboards, API routes, shared product logic. |
| **[ai](ai/)** (Cognitive Engine)                                      | Model research and training: inference, emotional signal analysis, clinical validity pipelines.    |
| **[foresight](foresight/)** (Continuity & Memory)                     | Persistent contextual memory for AI agents across longitudinal therapeutic simulations.            |
| **[docs](docs/)** (Knowledge Base submodule)                          | HIPAA, security, ADRs, and operations when the submodule is initialized (see below).               |

`ai/`, `foresight/`, and `docs/` are **git submodules** — run
`git submodule update --init --recursive` after cloning to populate them.

---

## Project Structure

```
pixelated/
├── apps/
│   └── web/                    # Main Astro 6 + React 19 application
├── ai/                         # Submodule: AI inference & training (Python)
├── foresight/                  # Submodule: Foresight MCP memory server (Python)
├── docs/                       # Submodule: Documentation knowledge base
├── agents/                     # AI agent packages (advisor, content, eve, intake, pipeline)
├── packages/                   # Shared workspace packages
├── config/                     # Vitest, Playwright, and other configs
├── content/                    # Astro content collections
├── infra/                      # Docker images & compose (local/lab); prod = Workers (see AGENTS.md)
├── scripts/                    # DevOps and utility scripts
└── tests/                      # Integration and E2E tests
```

---

## Development

### Common Commands

```bash
pnpm dev                  # Start dev server (port 5173)
pnpm dev:all-services     # Start all services concurrently
pnpm build                # Production build
pnpm lint                 # Lint (oxlint, type-aware)
pnpm format               # Format with oxfmt (prettier: agent TS)
pnpm test:unit            # Unit tests (Vitest)
pnpm test:integration     # Integration tests
pnpm e2e                  # End-to-end tests (Playwright)
pnpm e2e:ui               # Interactive E2E
```

> **`pnpm deploy` / `pnpm deploy:prod`** run local Docker Compose via
> `scripts/deploy/deploy.sh`. Production deploys to Cloudflare Workers follow CI
> on `staging` (see [`AGENTS.md`](AGENTS.md) and [`CONTRIBUTING.md`](CONTRIBUTING.md)).

### Python (ai/ and foresight/ submodules)

```bash
uv run pytest             # Root Python gate (tests)
uv run ruff check .       # Lint Python
uv run ruff format .      # Format Python
```

Foresight memory and research modules live canonically under `ai/research/`
(`ai.memory` is retired).

The root gate also covers the tracked wave seed assets under
`ai/data/synthetic/assets/`
(`wave{1..4}_seed_{simulation,evaluator,benchmark}.jsonl`), which are
regenerated from the wave packs with
`data.synthetic.synthesis.materialize_seed_pack_records`; keep them
byte-identical when editing seed generators.

### The ai/ Training Submodule

`ai/` is the Python training and research engine (Python 3.14, managed with
`uv`). It is **not** part of the root uv workspace — it ships its own
`pyproject.toml` and `uv.lock`:

```bash
cd ai
uv sync                 # Create the submodule venv
uv run pytest           # Full test suite
make test               # Training test suite (matches CI)
uv run ruff check .     # Lint
uv run pytest tests/data_synthetic tests/qa/test_operational_dashboard_checks.py -q  # Seed + dashboard suites
```

Training datasets are versioned with DVC (remote: Cloudflare R2,
`pixel-archive/ai-data`); fetch them with `cd ai && dvc pull`. Dashboard wrapper
scripts under `ai/monitoring/dashboards/` are generated by
`uv run qa/reports/operational_dashboard_system.py` (run from `ai/`).

**CI gate:** the Quality workflow's `ai submodule strict ratchet` job
(`scripts/ci/ai-strict-ratchet.mjs`) pins the submodule's legacy
strict-typing debt per file and per error code in
`scripts/ci/ai-strict-baseline.json`. It fails when that debt grows or a new
`.py` file fails `mypy --strict` — new code must be strict-clean, and debt
reductions are re-pinned with `--update` / `--prune`.

### Submodule Management

```bash
git submodule update --init --recursive   # Init after fresh clone
pnpm submodules:sync                      # Re-sync after pull
```

---

## Pilot-truth: production-grade trainee journey and truth surfaces

The `feat/pilot-truth` branch adds a local, Postgres-backed pilot build
(migrations `029`–`040`, plus staging's `027`–`028`). All content is
synthetic-only: no PHI, no clinical or efficacy claims. Training generation is
model-backed through a configured OpenAI-compatible endpoint (the tracked local
model double for validation); there is no scripted fallback. Unconfigured
external dependencies fail closed with typed `503` responses and `Retry-After`
where documented.

### Migrations 029–040

Each new migration ships a matching `.rollback.sql`.

- `027`–`028` (staging): `sessions.context.practice` compatibility flag and
  `coach_result.feedback`.
- `029`: audit workspace scoping, `severity`, and append-only `audit_logs`.
- `030`: patient-rights `data_exports`.
- `031`: training-session workspace scoping, scenario metadata, and attempt
  chains.
- `032`: training message authors (`trainee` / `client`).
- `033`: persisted system and faculty feedback.
- `034`: persisted journey events and practice cohort views.
- `035`: legacy session progress tables and `sessions` progress columns
  (`evaluations`, `session_analytics`, `skill_development`,
  `session_milestones`, `session_comparisons`).
- `036`: clinical validity runs and run items.
- `037`: encrypted backup runs; `038`: recovery test runs.
- `039`: multimodal HTTP upload/transcribe/fuse columns and workspace scope.
- `040`: append-only training generation provenance.

### Trainee journey

- **Roles:** `trainee` and `faculty` join the role vocabulary; legacy
  `therapist` keeps trainee-journey access, and `admin` passes faculty review
  through the wildcard permission. Capability helpers live in
  `apps/web/src/lib/auth/training-roles.ts`.
- **Catalog and sessions:** `/training` lists the three approved synthetic
  scenarios (`synthetic-meeting-discomfort`, `synthetic-missed-goal`,
  `synthetic-asking-help`) from `apps/web/src/data/scenarios/catalog.v2.json`,
  shows session history, and creates sessions at `/training/sessions/new` via
  `POST /api/training/sessions`. The loader fails closed on malformed or
  unapproved artifacts. `/training-session` redirects to `/training` (or
  `/login` when signed out).
- **Session page:** `/training/session/[sessionId]` renders persisted trainee and
  client messages. `POST /api/training/sessions/[sessionId]/messages` uses two
  transactions with the model call outside any transaction or row lock:
  transaction A claims the trainee message (deterministic UUIDv8 IDs, idempotent
  replay) and releases the session lock; the model client
  (`apps/web/src/lib/training/model-client.ts`) calls
  `POST {base}/v1/chat/completions` using `TRAINING_LLM_*` with `LLM_*`
  fallbacks, a 5 s per-attempt timeout, at most one retry, and zod validation;
  transaction B persists the validated client reply, its append-only
  `training_generation_provenance` row (`kind=client_reply`, model, attempts),
  and the client-reply journey event atomically. Failures map to typed
  responses: `503 LLM_NOT_CONFIGURED` when no model is configured,
  `503 CLIENT_REPLY_UNAVAILABLE` with `Retry-After: 1` for upstream/timeout
  failures, and `502 CLIENT_REPLY_INVALID` for malformed output. There is no
  scripted fallback, and the route preserves the 8 s deadline. Replays of a
  persisted reply return `idempotentReplay: true` with the stored rows without
  calling the model; a retry after a model failure reuses the claimed trainee
  row and calls the model again.
- **Feedback:** `GET/POST /api/training/sessions/[sessionId]/feedback` asks the
  configured model for rubric dimension scores and cited trainee turn IDs.
  `apps/web/src/lib/training/rubric.ts` validates citations against persisted
  trainee turns, computes weighted and overall scores server-side, derives the
  transcript revision hash and content-addressed UUIDv8 feedback ID, and wraps
  the model comments with the synthetic-practice disclaimer. One system row is
  stored per transcript revision; a one-sided transcript returns
  `409 coaching-transcript-one-sided`, malformed model output returns
  `502 RUBRIC_INVALID`, and generation writes a `kind=rubric` provenance row.
- **Retry:** `POST /api/training/sessions/[sessionId]/retry` creates a linked
  attempt (same root, trainee, workspace, scenario, and opening; capped at 5);
  `GET /api/training/sessions/[sessionId]/attempts` lists the chain.
- **Faculty review:** `/training/faculty-review` and
  `/api/training/faculty/sessions*` let `faculty`/`admin` list workspace
  sessions, read transcripts, and store cited faculty feedback.
- **Events and cohort measures:** journey mutations write
  `training_journey_events` in the same transaction; `/api/training/cohort-metrics`
  and the `training_cohort_session_facts` / `training_cohort_daily` views expose
  persisted counts for practice-or-synthetic sessions without transcript text or
  PII.
- **Coach panel:** `_LocalCoachPanel` stays behind the canary and
  assigned-coach gate (`COACH_CANARY`, `COACH_RELEASE`, `COACH_LOCAL_KEY`).

### Audit subsystem

- Migration `029` adds `audit_logs.workspace_id` and `severity`. Astro-route
  audit writes go through the allowlist redaction module
  (`apps/web/src/lib/audit/redaction.ts`) and the Postgres writer
  (`apps/web/src/lib/audit/postgres.ts`); `audit_logs.changes` never carries
  emails, tokens, cookies, transcript text, or client profiles.
- `GET /api/audit/metrics` (admin-only, workspace-scoped UTC buckets with
  `Cache-Control: no-store`) and `GET /api/audit/logs` (paginated and filterable)
  serve real rows; `/admin/audit-logs` renders them.

### Patient-rights export

- Migration `030` creates `data_exports`; the Postgres-only
  `patientExportService` generates bounded JSON or sectioned CSV exports with a
  24 h expiry and a SHA-256-hashed one-time download token.
- Routes: `POST /api/patient-rights/request-export`,
  `GET /api/patient-rights/list-exports`, `get-export-status`, `download-export`
  (rejects `?token=`, accepts optional `X-Export-Token`), and `cancel-export`.
  Downloads carry `Cache-Control: private, no-store`.
- `/admin/patient-rights` reads real export and audit rows and shows an honest
  unavailable state for deletion requests.

### Rebuilt production surfaces

All rebuilt workspace-scoped surfaces authenticate the caller and scope reads
and writes to the caller's workspace; the public demo bias analysis endpoint
(`POST /api/demos/bias-detection/analyze`) is unauthenticated and returns only
the analysis of the submitted text. Rebuilt surfaces return honest empty states,
`400`/`401`/`403`/`404` contracts, or `503` with `Retry-After` when a declared
dependency is unconfigured or unavailable; no surface is gated with a `410`
stub, and expired exports return `410 export-expired`.

- **Analytics:** `/analytics` and `GET/POST /api/analytics/dashboard` read
  persisted cohort views, journey events, audio emotions, and bias analyses
  with bounded time ranges and filters
  (`apps/web/src/lib/services/analytics/analytics-query.ts`).
- **Security events:** `GET /api/security/events` serves admin-only,
  workspace-scoped audit-derived events with severity/type filters and counts.
- **Bias metrics:** `GET /api/dashboard/bias-detection/summary` and
  `/dashboard/bias-detection`; `GET /api/bias-detection/metrics` serves JSON or
  Prometheus aggregates. Demo bias analysis
  (`POST /api/demos/bias-detection/analyze`) uses the real adapter configured by
  `BIAS_DETECTION_SERVICE_URL` and fails closed when unconfigured; the legacy
  `api/test-bias.ts` route is removed.
- **Conversation export:** `POST /api/export/conversation` creates a
  workspace-scoped JSON export of an owned session, and
  `GET /api/export/download/[id]` downloads it with the header token.
- **Production readiness:** `GET /api/v1/production-readiness` is admin-only and
  reports database, migration, and environment-variable presence probes without
  exposing values.
- **Clinical validity:** `GET /api/dashboard/clinical-validity` and
  `/dashboard/clinical-validity` read real runs;
  `POST /api/dashboard/clinical-validity/runs` enqueues a run (`202`) only when
  `CLINICAL_VALIDITY_RUNNER=local`, returns `409` while a run is active, and
  `503 CLINICAL_VALIDITY_RUNNER_NOT_CONFIGURED` otherwise.
- **Backup and recovery:** `GET/POST /api/security/backup` and
  `GET/POST /api/security/backup/recovery-tests` are admin-only and back onto
  `backup_runs` / `recovery_test_runs`; reads report `configured: false` or an
  empty run list when unconfigured, and writes return typed `503`s
  (`BACKUP_NOT_CONFIGURED`, `RECOVERY_TEST_ENVIRONMENT_UNAVAILABLE`,
  `AUTH0_RECOVERY_NOT_CONFIGURED`) when storage or the restore environment is
  unconfigured.
- **Multimodal HTTP:** `/api/pixel/multimodal/uploads`,
  `/api/pixel/multimodal/recordings`, `recordings/[id]/transcribe`, and
  `recordings/[id]/fuse` implement the workspace-scoped upload → transcribe →
  fuse flow with `STT_*` and `TEXT_EMOTION_*` endpoints and typed `503`s when
  those dependencies are unconfigured or down.
- **Legacy session progress:** `/api/session/progress`, `analytics`, `skills`,
  `snapshots`, and `comparison` persist to the migration `035` tables with
  ownership checks and bounded retryable failures.

### Dashboard and mock-surface sweep

- `GET /api/dashboard` and `/dashboard` require a session and render real
  counts scoped to the signed-in user's own sessions and messages, or honest
  empty states.
- Every surface in `apps/web/src/lib/audit/mock-surface-inventory.json` (66
  surfaces) has one disposition: `real` (40), `removed` (10), or `honest-empty`
  (16); `gated` is 0. Removed surfaces return `404`, honest-empty surfaces
  render explicit empty/unavailable states, and no surface returns `410` or
  `200` with fabricated data. HTTP `503` is accepted only for declared
  unconfigured external-dependency codes. The inventory registry test and
  `scripts/testing/sweep-mock-surfaces.mjs` enforce this.

### Job scripts

All jobs run against the same Postgres env (`DATABASE_URL` or `DB_*`), fail
closed with exit `2` and one JSON line `{"code":"...","missing":[...]}` on
stderr when configuration is absent, and never log secrets or dump/transcript
contents.

- `scripts/backup/db-backup.mjs [--run-id <uuid>]` claims a queued
  `backup_runs` row, runs `pg_dump --format=custom`, encrypts with AES-256-GCM
  using `BACKUP_ENCRYPTION_KEY` / `BACKUP_ENCRYPTION_KEY_ID`, stores through
  `BACKUP_STORAGE_PROVIDER` (`local`, `s3`, `gcs`, `azure`), and records
  checksum, size, and key metadata. The database role needs `BYPASSRLS` (or
  superuser) to read the `FORCE ROW LEVEL SECURITY` EHR tables; the local
  validation path grants that on the disposable cluster.
- `scripts/backup/verify-backup.mjs [--run-id <uuid>]` downloads and decrypts
  the stored backup, verifies SHA-256 and size, confirms `pg_restore --list`,
  and marks the run verified or records an honest failure.
- `scripts/backup/recovery-test.mjs [--run-id <uuid>] [--backup-run-id <uuid>]`
  restores a backup into a scratch database (`RECOVERY_TEST_DB_NAME` or
  `CREATEDB`), compares migrations, table counts, and key-table row counts, and
  drops the scratch database. `kind=auth0_config` probes the Auth0 management
  API with `AUTH0_RECOVERY_DOMAIN`, `AUTH0_RECOVERY_CLIENT_ID`, and
  `AUTH0_RECOVERY_CLIENT_SECRET`.
- `scripts/clinical-validity/run-scorer.mjs [--run-id <uuid>]` claims a queued
  `clinical_validity_runs` row, builds trainee-only practice-or-synthetic
  transcripts, runs the stdlib scorer with `CLINICAL_VALIDITY_PYTHON` and
  `CLINICAL_VALIDITY_AI_DIR`, and persists per-session items plus the run
  aggregate. See `scripts/clinical-validity/README.md`.

### Local validation path

Validation runs on a disposable local Postgres database, the tracked HTTPS
identity fixture, the tracked model/STT/text-emotion doubles, and Astro dev
inside the `18700`–`18799` port range. Never point validation at remote Neon and
never commit `.env` files, tokens, cookies, or credentials.

```bash
# 1. Disposable Postgres database (local cluster on /var/run/postgresql:5432)
DB="pilot_truth_$(date +%s)_$$"
sudo -n -u postgres createdb -h /var/run/postgresql -p 5432 -O "$USER" -- "$DB"
# Migration 021 creates the non-owner role when the migration user can create
# roles; pre-create it once as a superuser if not:
sudo -n -u postgres psql -h /var/run/postgresql -p 5432 -d postgres \
  -c "CREATE ROLE pixelated_ehr_app NOLOGIN"
# The backup job dumps every table; EHR tables use FORCE ROW LEVEL SECURITY, so
# the local validation role needs BYPASSRLS (local disposable cluster only):
sudo -n -u postgres psql -h /var/run/postgresql -p 5432 -d postgres \
  -c "ALTER ROLE \"$USER\" BYPASSRLS"
export DATABASE_URL='' DB_HOST=/var/run/postgresql DB_PORT=5432 DB_NAME="$DB" \
  DB_USER="$USER" DB_PASSWORD='' NODE_ENV=development
pnpm db:migrate    # applies migrations 001-040; each new migration ships a .rollback.sql
pnpm db:status
psql -X -v ON_ERROR_STOP=1 -h /var/run/postgresql -p 5432 -U "$USER" -d "$DB" \
  -f docs/production-ready/rehearsal.sql
psql -X -v ON_ERROR_STOP=1 -h /var/run/postgresql -p 5432 -U "$USER" -d "$DB" \
  -f scripts/testing/pilot-truth-seed.sql

# 2. Tracked HTTPS identity fixture (18734/18732) and local doubles
FIXDIR=$(mktemp -d)
openssl req -x509 -newkey rsa:2048 -nodes -days 1 \
  -subj '/CN=localhost' -addext 'subjectAltName=IP:127.0.0.1' \
  -keyout "$FIXDIR/key" -out "$FIXDIR/cert"
FIXTURE_TTL_SECONDS=14400 node scripts/testing/coach-browser-fixture.cjs "$FIXDIR" &
FIXTURE_PID=$!
for attempt in {1..100}; do
  [ -s "$FIXDIR/tokens" ] && break
  kill -0 "$FIXTURE_PID" || break
  sleep 0.1
done
test -s "$FIXDIR/tokens" || exit 1
node scripts/testing/training-model-double.mjs --port 18736 &
echo $! > "$FIXDIR/model-double.pid"
node scripts/testing/stt-double.mjs --port 18737 &
echo $! > "$FIXDIR/stt-double.pid"
node scripts/testing/text-emotion-double.mjs --port 18738 &
echo $! > "$FIXDIR/text-emotion-double.pid"
for port in 18736 18737 18738; do
  for attempt in {1..100}; do
    curl -fsS "http://127.0.0.1:$port/health" >/dev/null && break
    sleep 0.1
  done
done
# Fixture writes "$FIXDIR/tokens" and "$FIXDIR/bearer" with mode 0600; never
# print or commit them.

# 3. Astro dev server for validation (127.0.0.1:18735)
env ASTRO_DEV_BACKGROUND=0 DATABASE_URL='' \
  DB_HOST=/var/run/postgresql DB_PORT=5432 DB_NAME="$DB" DB_USER="$USER" DB_PASSWORD='' DB_SSL_MODE=disable \
  REDIS_URL=redis://127.0.0.1:6379/15 \
  AUTH0_DOMAIN=127.0.0.1:18734 AUTH0_AUDIENCE=coach-rehearsal \
  AUTH0_CLIENT_ID="fixture" AUTH0_CLIENT_SECRET="fixture" \
  AUTH0_MANAGEMENT_CLIENT_ID="fixture" \
  AUTH0_MANAGEMENT_CLIENT_SECRET="fixture" \
  NODE_EXTRA_CA_CERTS="$FIXDIR/cert" E2E_TEST_AUTH=0 \
  COACH_CANARY=1 COACH_RELEASE="0000000000000000000000000000000000000000000000000000000000000000" \
  COACH_LOCAL_KEY="$(cat "$FIXDIR/bearer")" \
  TRAINING_LLM_BASE_URL=http://127.0.0.1:18736/v1 \
  TRAINING_LLM_API_KEY=fixture TRAINING_LLM_MODEL=training-double \
  STT_ENDPOINT=http://127.0.0.1:18737/v1/transcribe \
  TEXT_EMOTION_ENDPOINT=http://127.0.0.1:18738/emotions \
  AUDIO_LOCAL_DIR="$FIXDIR/audio" \
  BACKUP_STORAGE_PROVIDER=local BACKUP_LOCAL_DIR="$FIXDIR/backups" \
  BACKUP_ENCRYPTION_KEY="$(openssl rand -hex 32)" \
  node node_modules/astro/bin/astro.mjs dev --host 127.0.0.1 --port 18735
```

Cold Astro listen takes 18–35 s and first route compile 3–14 s. `REDIS_URL` is
required for browser sign-in (CSRF state; DB 15 isolates validation keys).
Dummy `AUTH0_*` values are required even against the local fixture.
`COACH_RELEASE` must be 64 lowercase hex characters and `COACH_LOCAL_KEY` at
least 32 characters for the coach panel gate. The tracked fixture mints 22
synthetic identities across the eight workspaces (W1 from migration `010`;
W2–W8 seeded by `scripts/testing/pilot-truth-seed.sql`) after the migrations
and `docs/production-ready/rehearsal.sql`. `rehearsal.sql` is an idempotent
mirror of migrations 026–040 (including staging 027/028,
`coach_result.feedback`, and the practice-or-synthetic changes);
`coach_assignment` itself is created by
`db/migrations/026_coach_pilot_schema.sql` and mirrored by `rehearsal.sql`, and
the seed populates it. The fixture serves HTTPS user info, password
sign-in with the fixture email and `FIXTURE_PASSWORD` (default
`fixture-password`), and token revocation. Set `FIXTURE_TTL_SECONDS` to extend
the default 600-second token lifetime. The standalone fixture accepts
`FIXTURE_IDENTITY_PORT` and `FIXTURE_COACH_PORT` overrides. When changing the
identity port, set `AUTH0_DOMAIN` to match. Keep the coach on port 18732 for
Astro’s local coach route.

Leave `CLINICAL_VALIDITY_RUNNER`, `RECOVERY_TEST_DB_NAME`, and `AUTH0_RECOVERY_*`
unset for the Playwright spec: it asserts the honest `503` contracts for the
clinical-validity enqueue and recovery-test routes. The job scripts above use
those variables when you run a queued job directly. The model double answers
`GET /health` and `POST /v1/chat/completions` with a deterministic client reply
(`I could use a moment to think about what feels hardest.`) and rubric output
citing the latest persisted trainee turn. The STT double answers
`POST /v1/transcribe` with a deterministic transcript; the text-emotion double
answers `POST /emotions` with deterministic scores.

### Environment variables (names only)

| Area              | Variables                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Database          | `DATABASE_URL`, `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`, `DB_SSL_MODE`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Identity / auth   | `AUTH0_DOMAIN`, `AUTH0_AUDIENCE`, `AUTH0_CLIENT_ID`, `AUTH0_CLIENT_SECRET`, `AUTH0_MANAGEMENT_CLIENT_ID`, `AUTH0_MANAGEMENT_CLIENT_SECRET`, `AUTH0_RECOVERY_DOMAIN`, `AUTH0_RECOVERY_CLIENT_ID`, `AUTH0_RECOVERY_CLIENT_SECRET`, `NODE_EXTRA_CA_CERTS`, `E2E_TEST_AUTH`                                                                                                                                                                                                                                                                                                                                                                                  |
| Runtime / cache   | `NODE_ENV`, `REDIS_URL`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Coach panel       | `COACH_CANARY`, `COACH_RELEASE`, `COACH_LOCAL_KEY`, `COACH_UPSTREAM_URL`, `COACH_RESTORE_MODE`, `COACH_RESTORE_MANIFEST`, `COACH_REPLAY_RECEIPT`, `COACH_REPLAY_RECEIPT_SHA256`                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Training model    | `TRAINING_LLM_BASE_URL`, `TRAINING_LLM_API_KEY`, `TRAINING_LLM_MODEL`, `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_DEFAULT_MODEL`, `TRAINING_MODEL_DOUBLE_PORT`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Multimodal        | `STT_ENDPOINT`, `STT_API_KEY`, `STT_PROVIDER`, `STT_MODEL`, `STT_TIMEOUT_MS`, `TEXT_EMOTION_ENDPOINT`, `TEXT_EMOTION_API_KEY`, `TEXT_EMOTION_TIMEOUT_MS`, `TEXT_EMOTION_DOUBLE_PORT`, `AUDIO_LOCAL_DIR`, `AUDIO_S3_BUCKET`, `AUDIO_S3_PREFIX`, `AUDIO_GCS_BUCKET`, `AUDIO_GCS_PROJECT_ID`, `AUDIO_GCS_PREFIX`, `AUDIO_AZURE_CONTAINER`, `AUDIO_AZURE_CONNECTION_STRING`, `AUDIO_AZURE_PREFIX`                                                                                                                                                                                                                                                            |
| Bias / analytics  | `BIAS_DETECTION_SERVICE_URL`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Backup / recovery | `BACKUP_STORAGE_PROVIDER`, `BACKUP_LOCAL_DIR`, `BACKUP_ALLOW_LOCAL`, `BACKUP_ENCRYPTION_KEY`, `BACKUP_ENCRYPTION_KEY_ID`, `BACKUP_S3_BUCKET`, `BACKUP_S3_PREFIX`, `BACKUP_S3_REGION`, `BACKUP_S3_ENDPOINT`, `BACKUP_S3_FORCE_PATH_STYLE`, `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY`, `BACKUP_S3_SESSION_TOKEN`, `BACKUP_GCS_BUCKET`, `BACKUP_GCS_PREFIX`, `BACKUP_GCS_PROJECT_ID`, `BACKUP_GCS_CREDENTIALS_JSON`, `BACKUP_GCS_KEY_FILENAME`, `BACKUP_AZURE_CONTAINER`, `BACKUP_AZURE_ACCOUNT_NAME`, `BACKUP_AZURE_ACCOUNT_KEY`, `BACKUP_AZURE_CONNECTION_STRING`, `BACKUP_AZURE_ENDPOINT`, `BACKUP_AZURE_PREFIX`, `RECOVERY_TEST_DB_NAME` |
| Clinical validity | `CLINICAL_VALIDITY_RUNNER`, `CLINICAL_VALIDITY_PYTHON`, `CLINICAL_VALIDITY_AI_DIR`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Identity fixture  | `FIXTURE_IDENTITY_PORT`, `FIXTURE_COACH_PORT`, `FIXTURE_TTL_SECONDS`, `FIXTURE_PASSWORD`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Validation / E2E  | `BASE_URL`, `DISABLE_PLAYWRIGHT_WEBSERVER`, `PILOT_TRUTH_FIXTURE_DIR`, `PILOT_TRUTH_REPO_ROOT`, `PILOT_TRUTH_TRAINEE_TOKEN`, `PILOT_TRUTH_FACULTY_TOKEN`, `PILOT_TRUTH_ADMIN_TOKEN`, `PILOT_TRUTH_SECOND_ADMIN_TOKEN`, `PILOT_TRUTH_TRAINEE_EMAIL`, `PILOT_TRUTH_TRAINEE_PASSWORD`, `PILOT_TRUTH_PGHOST`, `PILOT_TRUTH_PGPORT`, `PILOT_TRUTH_PGUSER`, `PILOT_TRUTH_MODEL_DOUBLE_PORT`, `PILOT_TRUTH_STT_DOUBLE_PORT`, `PILOT_TRUTH_TEXT_EMOTION_DOUBLE_PORT`, `GITHUB_EVENT_NAME`, `GITHUB_BASE_REF`, `EVIDENCE_IP_PREFIX`                                                                                                                               |

#### Coach panel, upstream, and restore variables

Read by `apps/web/src/pages/api/training/sessions/[sessionId]/coach.ts` and the
session-page coach panel gate (`apps/web/src/pages/training/_coach-panel.ts`).
Outside development the route requires `COACH_CANARY=1`, a 64-character
lowercase-hex `COACH_RELEASE`, a `COACH_LOCAL_KEY` of at least 32 characters,
and a valid upstream; otherwise it answers `404`.

| Variable                      | Default                                                                              | Semantics                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `COACH_UPSTREAM_URL`          | Unset: `http://127.0.0.1:18732/coach` in development; `404` outside development      | Must be an `https:` origin with no credentials, query, fragment, or non-`/` path; the route calls `{origin}/coach`. The Cloudflare deploy workflow sets `https://coach-pilot.pixelatedempathy.com` while the coach authorization window is open.                                                                                           |
| `COACH_RESTORE_MODE`          | Unset (restore admission disabled)                                                   | Any defined value other than `required` makes the route answer `404`. `required` enables restored-archive admission before session authentication: the manifest, receipt, and receipt digest must verify, and `current_database()` must equal the receipt's `coach_browser_<digits>` database name. Ordinary rehearsal does not enable it. |
| `COACH_RESTORE_MANIFEST`      | Unset (restore admission fails closed with `404` when `COACH_RESTORE_MODE=required`) | The manifest text, not a path: line 1 is `coach-restore-v3`, line 7 is a 10-digit Unix expiry that must be in the future and at most 900 seconds away, and the manifest's SHA-256 digest is bound into the receipt.                                                                                                                        |
| `COACH_REPLAY_RECEIPT`        | Unset (restore admission fails closed with `404` when `COACH_RESTORE_MODE=required`) | The newline-terminated receipt text: `coach-replay-v1`, disposable database name (`coach_browser_<digits>`), coach release digest, manifest SHA-256, and `replayed`. Only a trusted operator supplies it after verified replay; `scripts/testing/run-coach-restore.sh` does not emit this route receipt.                                   |
| `COACH_REPLAY_RECEIPT_SHA256` | Unset (restore admission fails closed with `404` when `COACH_RESTORE_MODE=required`) | Separately supplied SHA-256 hex digest of `COACH_REPLAY_RECEIPT`; the route recomputes the digest and rejects a mismatch.                                                                                                                                                                                                                  |

### Test and validation commands

```bash
# Focused vitest (stop Astro dev first; the middleware timing test flakes under load)
NODE_ENV=test pnpm vitest run -c config/vitest.config.ts --coverage.enabled=false --reporter=dot --maxWorkers=2 \
  apps/web/src/pages/api/training apps/web/src/pages/api/audit apps/web/src/pages/api/patient-rights \
  apps/web/src/pages/api/dashboard apps/web/src/pages/api/session apps/web/src/pages/api/security \
  apps/web/src/pages/api/export apps/web/src/pages/api/v1 apps/web/src/pages/api/components \
  apps/web/src/pages/api/bias-detection apps/web/src/pages/api/demos apps/web/src/pages/api/auth \
  apps/web/src/pages/api/ai/pixel apps/web/src/pages/api/analytics apps/web/src/pages/api/__tests__ \
  apps/web/src/lib/auth apps/web/src/lib/audit apps/web/src/lib/training \
  apps/web/src/lib/services apps/web/src/lib/security \
  apps/web/src/pages/training apps/web/src/pages/analytics apps/web/src/pages/admin \
  apps/web/src/pages/dashboard apps/web/src/pages/demo \
  apps/web/src/components/training apps/web/src/components/audit apps/web/src/components/security \
  apps/web/src/components/analytics apps/web/src/components/layout

# Changed-file lint + suppression scan (diff against origin/staging)
GITHUB_EVENT_NAME=pull_request GITHUB_BASE_REF=staging pnpm lint:ci && pnpm lint:no-suppressions

# Type-aware oxlint on changed files (replaces tsc/astro check, which are banned)
GITHUB_EVENT_NAME=pull_request GITHUB_BASE_REF=staging pnpm lint:ci:type-aware

# Playwright pilot-truth spec (5 tests; pass an explicit spec path)
DISABLE_PLAYWRIGHT_WEBSERVER=1 BASE_URL=http://127.0.0.1:18735 DB_NAME="$DB" \
  PILOT_TRUTH_FIXTURE_DIR="$FIXDIR" ./node_modules/.bin/playwright test \
  --config=config/playwright.config.ts --project=chromium tests/e2e/pilot-truth/journey.spec.ts

# Agent-browser evidence capture (screenshots, snapshots, console/network logs, psql readback)
EVIDENCE_IP_PREFIX=198.18.44 BASE_URL=http://127.0.0.1:18735 DB_NAME="$DB" \
  PILOT_TRUTH_FIXTURE_DIR="$FIXDIR" \
  bash planning/pilot-readiness-2026-11-04/evidence/pilot-truth/run-agent-browser-evidence.sh

# L05 truth reconciliation (audit buckets, cohort counts, export metadata, 66-surface sweep)
# Add --prepare once on a fresh seeded DB to drive the journey and request an export first.
node scripts/testing/reconcile-l05-truth.mjs --base-url http://127.0.0.1:18735 \
  --fixture-tokens "$FIXDIR/tokens" --db-name "$DB" --pinned-commit "$(git rev-parse HEAD)"

# Mock-surface sweep alone (expects seeded identities in the fixture token file)
node scripts/testing/sweep-mock-surfaces.mjs --base-url http://127.0.0.1:18735 \
  --fixture-tokens "$FIXDIR/tokens" --client-id 00000000-0000-4000-8000-0000000000a6

# Job scripts (examples against the disposable DB; print {"status":"idle"} when
# no run is queued, and fail closed with exit 2 when unconfigured)
DB_NAME="$DB" DB_HOST=/var/run/postgresql DB_PORT=5432 DB_USER="$USER" DB_PASSWORD='' \
  CLINICAL_VALIDITY_PYTHON=python3 CLINICAL_VALIDITY_AI_DIR="$PWD/ai" \
  node scripts/clinical-validity/run-scorer.mjs
DB_NAME="$DB" DB_HOST=/var/run/postgresql DB_PORT=5432 DB_USER="$USER" DB_PASSWORD='' \
  BACKUP_ENCRYPTION_KEY="$(openssl rand -hex 32)" BACKUP_STORAGE_PROVIDER=local \
  BACKUP_LOCAL_DIR="$FIXDIR/backups" node scripts/backup/db-backup.mjs
```

The Playwright spec exercises five flows: sign-in → scenario → session →
model-backed replies → reload → cited feedback → retry attempt 2 → faculty
review/feedback; reload and cleared/expired-auth re-authentication; a failed
send retry that creates exactly one trainee row; model-stop `503` retry and
idempotent replay without another model call; and the new production surfaces
with auth/workspace scoping and typed `503` contracts. Tests 4 and 5 stop and
restart the doubles through pid files under `PILOT_TRUTH_FIXTURE_DIR` (default
`/tmp/pilot-truth-fixture`), so start the doubles from this repository on
18736/18737/18738 as above. The full five-test spec, the agent-browser evidence
driver, and the reconciliation and sweep scripts expect the seeded workspaces,
users, auth_accounts, audit/export rows, and fixture token indices
(0/1/2/5/7/8/17) from `scripts/testing/pilot-truth-seed.sql`. Run the
Playwright and agent-browser commands before the reconciliation `--prepare`
step so W2 starts with an empty cohort. Clean up afterwards: stop Astro, the
fixture, and the doubles by PID, drop the disposable database, optionally
revert the local role grant (`ALTER ROLE "$USER" NOBYPASSRLS`), and remove
Playwright report directories.

---

## Deployment

Production is served from the Cloudflare Worker `pixelated-empathy` at
[pixelatedempathy.com](https://pixelatedempathy.com); `/api/health` on the apex
answers `200`. Vercel remains the standby origin, and that standby is still
**unavailable by cause**: the Vercel team has an unpaid invoice
(`softBlock: UNPAID_INVOICE`) and holds zero deployments. `www` no longer
depends on it — the Worker claims `www.pixelatedempathy.com/*` and `301`s it to
the apex, so the earlier `402` `x-vercel-error: DEPLOYMENT_DISABLED` symptom is
gone and only the Cloudflare edge serves traffic.

The launch decision and its evidence live in the pilot-readiness record: the
gate register is
[`planning/pilot-readiness-2026-11-04/LAUNCH_DECISIONS.md`](planning/pilot-readiness-2026-11-04/LAUNCH_DECISIONS.md),
and the current decision is
[`planning/pilot-readiness-2026-11-04/evidence/mission-decision-2026-11-12.md`](planning/pilot-readiness-2026-11-04/evidence/mission-decision-2026-11-12.md).
That decision is **NO-GO**. A local `feat/pilot-truth` build now implements the
trainee → model-backed client reply → model-backed cited feedback → retry →
faculty review journey with three authored synthetic scenarios and persisted
cohort events, alongside the rebuilt production surfaces (analytics, security
events, bias metrics, conversation export, readiness, clinical validity,
backup/recovery, multimodal HTTP), the backup/recovery/clinical-validity job
scripts, the real audit and patient-rights export, dashboard, and 66-surface
sweep work described in
[Pilot-truth](#pilot-truth-production-grade-trainee-journey-and-truth-surfaces). That evidence is
local only: this local build is not pushed or deployed, the release/deploy/rollback
gate and evaluation bundle remain open, and owner decisions (buyer/program and
named owners, scenario and rubric approval, support and offer terms, public
claims) are still open. Enrollment and customer launch are not authorized.

---

## Tech Stack

| Layer           | Technology                                       |
| --------------- | ------------------------------------------------ |
| Frontend / SSR  | Astro 6 + React 19 (TypeScript, Tailwind CSS)    |
| Backend / AI    | FastAPI / Express / Flask (Python 3.14 via `uv`) |
| Database        | PostgreSQL 17 + pgvector                         |
| Caching         | Redis                                            |
| State           | Zustand                                          |
| Package Manager | pnpm 12.29.0                                     |
| Runtime         | Node.js >= 26                                    |

---

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for branch naming, commit conventions,
testing, and security rules.

### Key Rules

- **No error suppression**: Never use `@ts-ignore`, `@ts-nocheck`, `# noqa`, or
  `# type: ignore`
- **No credentials in code**: Never commit API keys, passwords, or patient data
- **Lint before push**: Run `pnpm lint` and `pnpm format:check` before pushing
- **AI assistants**: See `AGENTS.md` for AI coding assistant conventions

---

## Documentation

**Two doc locations:**

1. **`docs/` submodule** — run `git submodule update --init --recursive` first.
   When empty, the tree is not checked out; see [`DOCS.md`](DOCS.md) for the
   index once initialized.
2. **In-app docs** — `apps/web/src/content-store/docs/` (served with the web app;
   includes [`documentation-index.md`](apps/web/src/content-store/docs/documentation-index.md)).

The `docs/` submodule holds HIPAA, operations, and ADR material. Browse the key
areas below after initializing the submodule:

- **[Getting Started](docs/getting-started/)** — Onboarding guides
- **[Architecture](docs/architecture/)** — System design and ADRs
- **[API Reference](docs/api-reference/)** — API documentation
- **[Compliance](docs/compliance/)** — HIPAA, security, threat models
- **[Google Cloud & Gemini Usage Policy](/docs/compliance/google-cloud-gemini-usage)** — in-app docs collection (`apps/web/src/content-store/docs/`):
  product Gemini usage routes through Vertex AI only, a Google Cloud HIPAA BAA is signed before PHI touches GCP, and
  no PHI passes through the Gemini API/AI Studio or logs/metadata
- **[Clinical Validity](docs/clinical-validity/)** — Clinical evaluation
  protocols
- **[Database](docs/database/)** — Schema and migration docs
- **[Operations](docs/operations/)** — Runbooks and deployment guides
- **[Guides](docs/guides/)** — Developer tutorials

> Run `git submodule update --init --recursive` first if `docs/` is empty.

---

## Security

Report vulnerabilities to
[security@pixelatedempathy.com](mailto:security@pixelatedempathy.com).

See [docs/SECURITY.md](docs/SECURITY.md) and
[docs/THREAT_MODEL.md](docs/THREAT_MODEL.md) for details.

---

<br />

<div align="center">
  <b>Pixelated Empathy is proprietary software.</b><br><br>
  <a href="https://pixelatedempathy.com">Website</a> •
  <a href="https://pixelatedempathy.com/contact">Enterprise Access</a> •
  <a href="https://pixelatedempathy.com/research">Research</a> •
  <a href="https://pixelatedempathy.com/team">Our Team</a>

<br><br> <code>© 2026 Pixelated Empathy. All rights reserved.</code>
</div>
