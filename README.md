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
That decision is **NO-GO**, and the journey is now blocked on **content, not
structure**: the trainee-to-faculty journey scaffolds exist and fail closed,
each naming an owner and a stable blocker id, at `/training/scenarios`,
`/training/sessions/new`, `/training/coaching` and `/training/faculty-review`,
plus inline on `/training/session/<id>`. What is still missing is approved
content and the decisions behind it — the scenario catalog, client personas, the
synthetic-client reply model, the coaching rubric, the competency framework, and
the faculty-review session-to-workspace relation. The standby origin is offline,
and the evaluation/release bundle and owner approvals remain open. Enrollment
and customer launch are not authorized.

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
