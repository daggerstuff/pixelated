# AGENTS.md

> Universal Agent Operating Protocol for **Pixelated Empathy** and
> **Foresight**.

---

## CI/CD Pipeline Policy

**Production is deployed off AWS and serves from Cloudflare Workers:
deploy-cloudflare.yml builds the Worker bundle after green staging CI, syncs
the production runtime env from the `CF_WORKER_*` repository secrets, and
routes pixelatedempathy.com to the Worker via a Workers zone route. Vercel stays warm as
the standby origin (its `*.vercel.app` URL). The Worker also claims
`www.pixelatedempathy.com/*` and 301s it to the apex, so `www` does not depend
on the standby: when the Vercel account was billing-blocked, `www` answered 402
`DEPLOYMENT_DISABLED`. App/agent
images publish to Docker Hub from green staging CI. The former AWS EKS
deployment has been retired.** `staging` is the main branch.

### Trigger Rules

- Push to `staging` → CI **+ image publish (backend/agents, Docker Hub) +
  Cloudflare Workers production deploy (credential-gated, follows CI) +
  Vercel standby deploy (frontend, path-filtered)**
- PR to `staging` → Vercel preview (frontend only, path-filtered)
- Feature branches → no deploys; use staging for previews

### Files

- `.github/workflows/deploy-cloudflare.yml` — Cloudflare Workers production deploy
- `.github/workflows/build-images.yml` — app + agent image publishes
- `.github/workflows/vercel.yml` — Vercel standby pipeline (path-filtered)
- `.github/workflows/vercel-policy.md` — full Vercel policy doc
- `.github/branch-pipeline.md` — branch roles diagram
- `scripts/ci/get-changed-frontend-files.sh` — path filter helper

## Skill Home

Shared agent skills live in `~/.agents/skills` (single source of truth for user-scope skills),
declared in `~/.agents/agents.toml` and locked in `~/.agents/agents.lock`; `npx
@sentry/dotagents install` links each declared skill into the agents that manifest names.
Project-scoped skills stay in the repository's own `.agents/skills` and are not moved into the
home. `~/.claude/skills` and `~/.omo/agent/skills` are single directory symlinks to the home.
`~/.codex/skills` is a real directory holding one symlink per skill beside Codex's own hidden
`.system` bundle, so Codex is linked rather than copied; `~/.cursor/skills` and `~/.vscode/skills`
exist only where those tools are installed. Never copy a skill's files: add or edit shared
skills in the home and let `install` relink. Remove a declared skill with `npx
@sentry/dotagents remove <name>`, which edits `agents.toml` as well; deleting its directory
alone is undone by the next `install`, which restores every skill the manifest still declares.

## 1. ⚡ Mandatory Session Lifecycle (Foresight Memory Protocol)

Every agent session touching real work must follow this streamlined continuity
lifecycle:

```mermaid
flowchart LR
    A["Session Start"] --> B["1. inject_context(query)"]
    B --> C["2. Apply Guidance & Execute Surgically"]
    C --> D["3. Capture Preferences & Decisions"]
    D --> E["4. Update pending_items & Wrap Up"]
```

### A. Session Startup (Mandatory)

Ambient auto-injection hooks automatically populate
`[FORESIGHT CONTINUITY CONTEXT]` on Turn 1 across Claude Code, OpenCode, OMP,
and Antigravity.

When calling explicitly (or on topic shifts / subagent starts):

- **Claude / OpenCode / OMP**: Direct MCP tool call
  `inject_context(conversation_text="...")` (or
  `mcp__foresight__inject_context`).
- **Antigravity / Gemini CLI** (lazy MCP tools):
  `call_mcp_tool(ServerName="foresight", ToolName="inject_context", Arguments={"conversation_text": "..."})`.
- **Output**: Surfaces relevant memories, active project directives,
  `user_preferences`, and `pending_items`.
- **Action**: Silently incorporate retrieved context into your reasoning and
  approach.

### B. Continuous In-Flight Capture (Never Wait for Wrap-Up)

Sessions frequently end uncleanly or abruptly (process kill, window close,
timeout, interruption). **Never defer memory storage or context updates to an
end-of-session wrap-up.**

- **When a decision, bug fix, or operational finding occurs**: Store immediately
  via
  `manage_memories(action="store", category="decision"|"fact", content="...")`
  or `capture_in_flight_memory`.
- **When user states a preference or rule** (_"prefer X over Y"_, _"always do
  Z"_): Update `user_preferences` context block immediately
  (`manage_context_blocks`).
- **Ambient Turn-by-Turn Auto-Capture**: Hooks actively stream messages to
  Foresight in-flight on every turn, but explicit tool calls guarantee critical
  items are preserved with high fidelity.

### C. Session Wrap-Up (Fallback Safety Net)

Wrap-up serves as a secondary reconciliation sweep, NOT the primary capture
phase:

- Update `pending_items` block marking finished tasks and listing remaining
  follow-ups (`manage_context_blocks`).
- For long multi-turn sessions: Ambient hooks trigger
  `process_session_transcript` automatically on `Stop`, but all critical
  insights should already be saved.

---

## 2. 🚀 Runtime Services & Key Commands

### Stack

- **Frontend / SSR**: Astro 6 + React 19 (TypeScript, Tailwind CSS)
- **Backend / AI Services**: FastAPI / Express / Flask (Python 3.14 via `uv`,
  Node v24 via `pnpm`)
- **Databases**: PostgreSQL 17 + pgvector (`5432`), MongoDB (`27017`), Redis
  (`6379`)

### Essential Execution Matrix

| Domain         | Action                   | Command                                                                              |
| -------------- | ------------------------ | ------------------------------------------------------------------------------------ |
| **Submodules** | Init & sync (first step) | `git submodule update --init --recursive`                                            |
| **Node / TS**  | Dev Server               | `pnpm dev` _(port 5173)_ or `pnpm dev:all-services`                                  |
|                | Lint (type-aware)        | `pnpm lint` (oxlint)                                                                 |
|                | Format                   | `pnpm format`                                                                        |
|                | Code-quality audits      | `pnpm lint:quality` (see `CONTRIBUTING.md`)                                          |
|                | Unit & Integration Tests | `pnpm vitest run -c config/vitest.config.ts`                                         |
|                | Test performance         | `pnpm test:perf` (slowest tests + regression gate)                                   |
|                | Production Build         | `pnpm build`                                                                         |
| **Python**     | Run script / module      | `uv run python <script.py>` / `uv run python -m <pkg>`                               |
|                | Pytest Test Suite        | `uv run pytest`                                                                      |
|                | Lint & Format            | `uv run ruff check .` / `uv run ruff format .`                                       |
|                | Strict types (mypy)      | `pnpm typecheck:python`                                                              |
| **Foresight**  | System Health            | `foresight doctor` / `foresight security status`                                     |
|                | Run Proof Benchmark      | `foresight prove`                                                                    |
| **Modal**      | Status / smoke check     | `make modal-status` / `make modal-check`                                             |
|                | Workload targets         | `make modal-targets`; `modal-dataset` / `modal-train` / `modal-test` / `modal-embed` |
|                | Deploy GPU/CPU apps      | `make modal-deploy` (needs `uv run modal setup`)                                     |

### Headless MCP Auth (Vercel)

`https://mcp.vercel.com` is OAuth-only: a missing or expired bearer token gets a
`401 invalid_token` + `resource_metadata` challenge, and the client then opens a
browser to finish the login — which never completes on a headless box. Do not
hand-edit tokens; reuse the one the Vercel CLI already holds:

```bash
scripts/devops/vercel-mcp-headless.sh check   # probe the CLI token against the server
scripts/devops/vercel-mcp-headless.sh sync    # write it into the user-level MCP configs
```

`sync` is idempotent, keeps tokens out of the repo, and also disables the
OAuth-only server shipped by the Vercel Claude plugin (`plugin:vercel:vercel`)
so it stops prompting. Re-run it after `vercel login` or a plugin update.

---

## 3. 🛡️ Core Developer Rules & Anti-Suppression Policy

### ✅ Always

- **Zero Project-Level Config Pollution**: Agent-specific configs/dotfiles
  belong strictly in global `~/.<agent_name>`. Never commit agent dotfiles into
  project roots.
- **Surgical Edits**: Keep changes minimal, tightly scoped, and clean. Remove
  only code your changes make obsolete.
- **Clinical Privacy & HIPAA Compliance**: Preserve therapeutic gating and data
  isolation. Never expose clinical PHI or sensitive keys.
- **Verify Explicitly**: Validate every code change with real test/lint
  execution before marking done.
- **Never hand-resolve pnpm-lock.yaml merge conflicts**: run
  `make lockfile-resolve` (regenerates from the merged manifests; see
  CONTRIBUTING.md "Merging PRs").

### 🚫 Banned Type-Check Tooling (OOM Risk)

> [!IMPORTANT] **STOP using `astro check`, `pnpm typecheck`, and `tsc`.** They
> are all far too slow and heavy, and repeatedly cause out-of-memory (OOM)
> failures. Do **not** run them, and do **not** add them to CI, scripts, or
> pre-commit hooks.
>
> Use **oxlint with type-aware flags** for lint/type verification instead:
> `pnpm lint` (type-aware oxlint).

### 🚫 Strict Anti-Suppression Policy (Zero Tolerance)

> [!IMPORTANT] **Never suppress errors or warnings to fake a passing build. Fix
> root causes.**

- **TypeScript**: No `@ts-ignore`, `@ts-nocheck`, or `@ts-expect-error` (unless
  pre-existing in mock fixtures).
- **Python**: No `# noqa`, `# type: ignore`, or blanket `# pylint: disable`.
- **JavaScript / ESLint**: No `/* eslint-disable */` or scoped rule bypasses.
- **Config Downgrades**: Never alter `tsconfig.json`, `.eslintrc`, or test
  configs to lower strictness.
- **Secrets**: Never hardcode credentials, API tokens, passwords, or
  patient-identifiable data in code, tests, or mock fixtures.

---

## 4. 🧠 Foresight Tooling & API Reference

| MCP Tool                     | Purpose                                 | Primary Arguments                            |
| ---------------------------- | --------------------------------------- | -------------------------------------------- |
| `inject_context`             | Single-roundtrip context retrieval      | `conversation_text`, `max_memories=5`        |
| `manage_memories`            | Store, update, delete, archive memories | `action="store"`, `category`, `content`      |
| `capture_in_flight_memory`   | Mid-session immediate memory capture    | `content`, `category`, `importance`          |
| `search_memories`            | Keyword, semantic, hybrid search        | `query`, `use_hybrid=True`, `limit`          |
| `query_memories_temporal`    | Time-window, trend, point-in-time state | `window`, `trend`, `as_of`                   |
| `reprocess_raw_events`       | Replay the retained raw layer           | `window_start`, `window_end`                 |
| `manage_curation_runs`       | Async curation runs (memory banks)      | `action="create"\|"get"\|"list"\|"cancel"`   |
| `manage_context_blocks`      | Standing guidance & user preferences    | `action="get"\|"update"`, `label`, `content` |
| `process_session_transcript` | End-of-session auto-distillation        | `session_id`, `messages`                     |
| `get_system_status`          | Health, cache, and encryption telemetry | `include_trends=True`                        |

AES-256-GCM encryption controls are **CLI-only** (`foresight security
status\|encrypt-all\|rotate-key`) — there is no `manage_encryption` MCP tool.

---

## 5. 🧭 Skill Discovery with SkillRoute

When facing complex, cross-domain, or unfamiliar tasks, discover the optimal
skill:

```bash
skillroute route "<task description>"  # Determine best matching skill
skillroute search "<keyword>"          # Search skill catalog
```

Read confidence scores and activate the recommended skill before implementation.

---

## 6. 🎨 Aesthetic & Design Judgment

When working on UI/UX, layouts, styling, animation, typography, or visual
branding, inspect `TASTES.md` (if present) and apply its design principles and
visual hierarchy.

<!-- BEGIN AWS Agent Toolkit rules -->

# AWS Guidance

- Where these AWS rules conflict with the project's own instructions, the
  project's instructions take precedence.
- Prefer the AWS MCP Server for AWS interactions — it provides sandboxed
  execution, observability, and audit logging. If unavailable, use the AWS CLI
  directly.
- Before starting a task, check whether a relevant AWS skill is available. Load
  the skill with `retrieve_skill` and prefer its guidance over general
  knowledge.
- When uncertain about specific AWS details (API parameters, permissions,
  limits, error codes), verify against documentation rather than guessing. State
  uncertainty explicitly if you cannot confirm.
- When creating infrastructure, prefer infrastructure-as-code (AWS CDK or
  CloudFormation) over direct CLI commands.
- When working with infrastructure, follow AWS Well-Architected Framework
  principles.
- Do not use em dashes in AWS resource names or descriptions. Use hyphens
  instead.

## Secret Safety

- MUST load the `aws-secrets-manager` skill first for any secret, credential,
  API key, token, or password task. MUST NOT call
  `secretsmanager get-secret-value` or `batch-get-secret-value`, and MUST NOT
  hit the Secrets Manager Agent daemon directly. MUST use
  `{{resolve:secretsmanager:secret-id:SecretString:json-key}}` with `asm-exec`
  so the secret resolves at runtime without entering context.

<!-- END AWS Agent Toolkit rules -->

## Maintaining this file

Keep this file for knowledge useful to almost every future agent session in this
project. Do not repeat what the codebase already shows; point to the
authoritative file or command instead. Prefer rewriting or pruning existing
entries over appending new ones. When updating this file, preserve this bar for
all agents and keep entries concise.
