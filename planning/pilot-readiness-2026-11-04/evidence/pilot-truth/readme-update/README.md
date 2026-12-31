# README update evidence (VAL-DOCS-002)

Pinned commit: `b467be3ad14d18d239cf564e945fe26f2cd304a4` on `feat/pilot-truth`.

Updated files:

- `README.md` — added "Pilot-truth: trainee journey and truth surfaces" covering
  the trainee journey, audit subsystem, patient-rights export, dashboard, and
  mock-surface sweep policy; added the local validation path (disposable
  Postgres, HTTPS identity fixture, Astro dev), required environment variable
  names, and focused test/validation commands. Replaced the stale deployment
  paragraph that still described the journey as fail-closed scaffolds.
- `tests/e2e/README.md` — documented `tests/e2e/pilot-truth/journey.spec.ts`,
  its inputs and explicit-spec-path invocation, and corrected the unqualified
  `pnpm test:e2e` caveat.

Checks run:

- `pnpm exec markdownlint --config .markdownlint.json README.md tests/e2e/README.md` — exit 0.
- `pnpm lint:no-suppressions` — exit 0, scanned 3183 files.
- Secret/PII scan over the touched files — no matches.
- `git diff --check` — clean.
- Pre-commit hook (markdownlint, secret scan, lockfile sync) — passed on commit `b467be3ad`.

Artifacts: `readme-diff.txt`, `commit-stat.txt`, `pinned-commit.txt`.
