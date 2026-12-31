README accuracy correction evidence
Recorded: 2026-12-30 (local feat/pilot-truth, not pushed or deployed)
Pinned code commit: 8cb238ace43b3cedd328a4682c333d4f228b22b3
Commit message: docs(pilot-truth): correct README accuracy claims

Files corrected in pinned commit:
- README.md
- planning/pilot-readiness-2026-11-04/evidence/pilot-truth/readme-production-grade/README.md

Scrutiny-blocking corrections:
1. POST /api/training/sessions/[sessionId]/messages: README now states the route
   uses two transactions with the model call outside any transaction or row
   lock (transaction A claims the trainee message and releases the session lock;
   transaction B persists the validated client reply, its append-only
   training_generation_provenance row, and the client-reply journey event).
   Replay wording now distinguishes a replay of a persisted reply
   (idempotentReplay: true, no model call) from a retry after a model failure
   (reuses the claimed trainee row and calls the model again).
   Code: apps/web/src/pages/api/training/sessions/[sessionId]/messages.ts;
   architecture.md §8.7 and invariant 10; messages.test.ts and
   messages-idempotency.test.ts.
2. docs/production-ready/rehearsal.sql: README and this directory's README now
   state rehearsal.sql is an idempotent mirror of migrations 026-040 and that
   coach_assignment is created by db/migrations/026_coach_pilot_schema.sql and
   populated by scripts/testing/pilot-truth-seed.sql.

Additional cross-check corrections in README.md:
- Qualified the rebuilt-surfaces intro: public demo bias analysis
  (POST /api/demos/bias-detection/analyze) is unauthenticated; no surface is
  gated with a 410 stub, and expired exports return 410 export-expired.
- Backup/recovery: reads report configured: false or empty runs when
  unconfigured; writes return typed 503s.
- Dashboard counts are scoped to the signed-in user's own sessions/messages.
- Fixture provenance: W1 from migration 010, W2-W8 from the seed.
- Fixture token indices corrected to 0/1/2/5/7/8/17 (index 21 is seeded but not
  read by the spec, agent-browser driver, reconciliation, or sweep scripts).
- Analytics reads cohort views, journey events, audio emotions, and bias
  analyses.
- Focused vitest path list adds pages/api/components, pages/api/auth, and
  pages/api/__tests__ to match services.yaml.
- Removed nonexistent data/ entry from Project Structure.
- Deployment wording: this local build is not pushed or deployed.
- Evidence README token indices corrected to 0/1/2/5.

Verification (run after the pinned commit's edits):
$ pnpm exec markdownlint --config .markdownlint.json README.md tests/e2e/README.md planning/pilot-readiness-2026-11-04/evidence/pilot-truth/readme-production-grade/README.md
exit 0 (no output)
$ pnpm lint:no-suppressions
Scanned 3244 files - no forbidden suppression tokens found.
exit 0
$ rg -n 'eyJ[A-Za-z0-9_-]{20,}|Bearer [A-Za-z0-9._-]{8,}|auth_token=[A-Za-z0-9]|-----BEGIN (RSA |OPENSSH |EC )?PRIVATE KEY|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9]{20,}' README.md tests/e2e/README.md planning/pilot-readiness-2026-11-04/evidence/pilot-truth/readme-production-grade/README.md
exit 1 (no matches)
$ git diff --check
exit 0
$ git -C docs status --short --branch
## docs/pilot-truth...origin/docs/pilot-truth [ahead 16] (clean)
Submodules unchanged: ai 30b925ae6ae2cbf24bbb5076e665b04f4e52ebca,
docs 0b0b10414a67ea15fdaeffb1a1b8bde0d2fbf658,
foresight 9c8f6ad9804ec528145e868f47c45961417cd3b2.
Pre-commit hook on the pinned commit: secret scan passed (2 files), markdownlint
passed on staged Markdown, lockfile sync check passed.

Scope: docs-only; no services or browser sessions started; no tests added.
