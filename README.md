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
├── data/                       # Seed data and fixtures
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

## Pilot-truth: trainee journey and truth surfaces

The `feat/pilot-truth` branch adds a local, Postgres-backed pilot build
(migrations `027`–`034`). All content is synthetic-only: no PHI, no clinical or
efficacy claims, and no model or external network calls in the journey path.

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
  unapproved artifacts.
- **Session page:** `/training/session/[sessionId]` renders persisted trainee and
  client messages. `POST /api/training/sessions/[sessionId]/messages` writes the
  trainee message and a deterministic scripted client reply in one transaction
  and preserves the 8 s deadline/`503` behavior.
- **Feedback:** `GET/POST /api/training/sessions/[sessionId]/feedback` produces
  deterministic rubric scores citing persisted trainee turn IDs, stores one row
  per transcript revision, and returns `409 coaching-transcript-one-sided` for a
  one-sided transcript.
- **Retry:** `POST /api/training/sessions/[sessionId]/retry` creates a linked
  attempt (same root, trainee, workspace, scenario, and opening; capped at 5);
  `GET /api/training/sessions/[sessionId]/attempts` lists the chain.
- **Faculty review:** `/training/faculty-review` and
  `/api/training/faculty/sessions*` let `faculty`/`admin` list workspace
  sessions, read transcripts, and store cited faculty feedback.
- **Events and cohort measures:** journey mutations write
  `training_journey_events` in the same transaction; `/api/training/cohort-metrics`
  and the `training_cohort_session_facts` / `training_cohort_daily` views expose
  persisted counts without transcript text or PII.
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

### Dashboard and mock-surface sweep

- `GET /api/dashboard` and `/dashboard` require a session and render real
  workspace-scoped counts or honest empty states.
- Every surface in `apps/web/src/lib/audit/mock-surface-inventory.json` (57
  surfaces) has one disposition. `real` covers live data and session-aware
  redirects, `gated` returns a stable `410`, `removed` returns `404`, and
  `honest-empty` covers explicit empty
  or unavailable states, including demo-only labels (`simulated: true`). No surface
  returns `200` with fabricated data. The inventory registry test and
  `scripts/testing/sweep-mock-surfaces.mjs` enforce this.

### Local validation path

Validation runs on a disposable local Postgres database, the HTTPS identity
fixture, and Astro dev inside the `18700`–`18799` port range. Never point
validation at remote Neon and never commit `.env` files, tokens, cookies, or
credentials.

```bash
# 1. Disposable Postgres database (local cluster on /var/run/postgresql:5432)
DB="pilot_truth_$(date +%s)_$$"
sudo -n -u postgres createdb -h /var/run/postgresql -p 5432 -O "$USER" -- "$DB"
# If the role does not exist yet (migration 021 requires it), create it once:
sudo -n -u postgres psql -h /var/run/postgresql -p 5432 -d postgres \
  -c "CREATE ROLE pixelated_ehr_app NOLOGIN"
export DATABASE_URL='' DB_HOST=/var/run/postgresql DB_PORT=5432 DB_NAME="$DB" \
  DB_USER="$USER" DB_PASSWORD='' NODE_ENV=development
pnpm db:migrate    # applies migrations 001-034; each new migration ships a .rollback.sql
pnpm db:status

# 2. Local HTTPS identity fixture (127.0.0.1:18734) + coach stub (127.0.0.1:18732)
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
# Writes "$FIXDIR/tokens" and "$FIXDIR/bearer" with mode 0600; never print or commit them.

# 3. Astro dev server for validation (127.0.0.1:18735)
env ASTRO_DEV_BACKGROUND=0 DATABASE_URL='' \
  DB_HOST=/var/run/postgresql DB_PORT=5432 DB_NAME="$DB" DB_USER="$USER" DB_PASSWORD='' DB_SSL_MODE=disable \
  REDIS_URL=redis://127.0.0.1:6379/15 \
  AUTH0_DOMAIN=127.0.0.1:18734 AUTH0_AUDIENCE=coach-rehearsal \
  AUTH0_CLIENT_ID="<dummy-client-id>" AUTH0_CLIENT_SECRET="<dummy-client-secret>" \
  AUTH0_MANAGEMENT_CLIENT_ID="<dummy-management-client-id>" \
  AUTH0_MANAGEMENT_CLIENT_SECRET="<dummy-management-client-secret>" \
  NODE_EXTRA_CA_CERTS="$FIXDIR/cert" E2E_TEST_AUTH=0 \
  COACH_CANARY=1 COACH_RELEASE="<64-hex>" COACH_LOCAL_KEY="$(cat "$FIXDIR/bearer")" \
  node node_modules/astro/bin/astro.mjs dev --host 127.0.0.1 --port 18735
```

Cold Astro listen takes 18–35 s and first route compile 3–14 s. `REDIS_URL` is
required for browser sign-in (CSRF state; DB 15 isolates validation keys).
Dummy `AUTH0_*` values are required even against the local fixture.
`COACH_RELEASE` must be 64 hex characters and `COACH_LOCAL_KEY` at least 32
characters for the coach panel gate. The tracked fixture mints 22 synthetic
identities across the eight workspaces in the mission seed. It serves HTTPS
user info, password sign-in with the fixture email and `FIXTURE_PASSWORD`
(default `fixture-password`), and token revocation. Set `FIXTURE_TTL_SECONDS`
to extend the default 600-second token lifetime. The standalone fixture accepts
`FIXTURE_IDENTITY_PORT` and `FIXTURE_COACH_PORT` overrides. When changing the
identity port, set `AUTH0_DOMAIN` to match. Keep the coach on port 18732 for
Astro’s local coach route.

### Environment variables (names only)

| Area             | Variables                                                                                                                                                                                                                                                                                                                    |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Database         | `DATABASE_URL`, `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`, `DB_SSL_MODE`                                                                                                                                                                                                                                     |
| Identity / auth  | `AUTH0_DOMAIN`, `AUTH0_AUDIENCE`, `AUTH0_CLIENT_ID`, `AUTH0_CLIENT_SECRET`, `AUTH0_MANAGEMENT_CLIENT_ID`, `AUTH0_MANAGEMENT_CLIENT_SECRET`, `NODE_EXTRA_CA_CERTS`, `E2E_TEST_AUTH`                                                                                                                                           |
| Runtime / cache  | `NODE_ENV`, `REDIS_URL`                                                                                                                                                                                                                                                                                                      |
| Coach panel      | `COACH_CANARY`, `COACH_RELEASE`, `COACH_LOCAL_KEY`                                                                                                                                                                                                                                                                           |
| Identity fixture | `FIXTURE_IDENTITY_PORT`, `FIXTURE_COACH_PORT`, `FIXTURE_TTL_SECONDS`, `FIXTURE_PASSWORD`                                                                                                                                                                                                                                     |
| Validation / E2E | `BASE_URL`, `DISABLE_PLAYWRIGHT_WEBSERVER`, `PILOT_TRUTH_FIXTURE_DIR`, `PILOT_TRUTH_TRAINEE_TOKEN`, `PILOT_TRUTH_FACULTY_TOKEN`, `PILOT_TRUTH_TRAINEE_EMAIL`, `PILOT_TRUTH_TRAINEE_PASSWORD`, `PILOT_TRUTH_PGHOST`, `PILOT_TRUTH_PGPORT`, `PILOT_TRUTH_PGUSER`, `GITHUB_EVENT_NAME`, `GITHUB_BASE_REF`, `EVIDENCE_IP_PREFIX` |

### Test and validation commands

```bash
# Focused vitest (stop Astro dev first; the middleware timing test flakes under load)
NODE_ENV=test pnpm vitest run -c config/vitest.config.ts --coverage.enabled=false --reporter=dot --maxWorkers=2 \
  apps/web/src/pages/api/training apps/web/src/pages/api/audit apps/web/src/pages/api/patient-rights \
  apps/web/src/pages/api/dashboard apps/web/src/lib/auth apps/web/src/lib/audit apps/web/src/lib/training \
  apps/web/src/lib/services/patient-rights apps/web/src/lib/services/training apps/web/src/pages/training \
  apps/web/src/components/training apps/web/src/components/audit apps/web/src/components/security \
  apps/web/src/pages/admin/__tests__ apps/web/src/pages/dashboard apps/web/src/components/layout

# Changed-file lint + suppression scan (diff against origin/staging)
GITHUB_EVENT_NAME=pull_request GITHUB_BASE_REF=staging pnpm lint:ci && pnpm lint:no-suppressions

# Type-aware oxlint on changed files (replaces tsc/astro check, which are banned)
GITHUB_EVENT_NAME=pull_request GITHUB_BASE_REF=staging pnpm lint:ci:type-aware

# Playwright trainee journey spec against the running stack (pass an explicit spec path)
DISABLE_PLAYWRIGHT_WEBSERVER=1 BASE_URL=http://127.0.0.1:18735 DB_NAME="$DB" \
  PILOT_TRUTH_FIXTURE_DIR="$FIXDIR" ./node_modules/.bin/playwright test \
  --config=config/playwright.config.ts --project=chromium tests/e2e/pilot-truth/journey.spec.ts

# Agent-browser evidence capture (screenshots, snapshots, console/network logs, psql readback)
EVIDENCE_IP_PREFIX=198.18.44 BASE_URL=http://127.0.0.1:18735 DB_NAME="$DB" \
  PILOT_TRUTH_FIXTURE_DIR="$FIXDIR" \
  bash planning/pilot-readiness-2026-11-04/evidence/pilot-truth/run-agent-browser-evidence.sh

# L05 truth reconciliation (audit buckets, cohort counts, export metadata, 57-surface sweep)
# Add --prepare once on a fresh seeded DB to drive the journey and request an export first.
node scripts/testing/reconcile-l05-truth.mjs --base-url http://127.0.0.1:18735 \
  --fixture-tokens "$FIXDIR/tokens" --db-name "$DB"

# Mock-surface sweep alone (expects seeded identities in the fixture token file)
node scripts/testing/sweep-mock-surfaces.mjs --base-url http://127.0.0.1:18735 \
  --fixture-tokens "$FIXDIR/tokens" --client-id "<seeded-client-uuid>"
```

The reconciliation and sweep scripts expect the seeded workspaces, users, and
fixture token indices; `docs/production-ready/rehearsal.sql` mirrors the
rehearsal schema. Clean up afterwards: stop Astro and the fixture by PID, drop
the disposable database, and remove Playwright report directories.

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
trainee → scripted client reply → deterministic feedback → retry → faculty
review journey with three authored synthetic scenarios and persisted cohort
events, alongside the real audit, patient-rights export, dashboard, and
mock-surface sweep work described in
[Pilot-truth](#pilot-truth-trainee-journey-and-truth-surfaces). That evidence is
local only: the branch is not pushed or deployed, the release/deploy/rollback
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
