# Production-grade sweep and L05 reconciliation evidence

Pinned code commit: `1aa14693604c23f251c48593df7e407003ac96e4`
(`feat(pilot-truth): reconcile sweep inventory and remove random demo helpers`).

The older `pilot-truth/` evidence files remain pinned to `50992dc53` and the
historical `gated=14` contract; this directory records the rebuilt
`gated=0` contract and the production-grade reconciliation on the new commit.

## Results

- Inventory registry: 66 surfaces, `real=40`, `removed=10`,
  `honest-empty=16`, `gated=0`. Rebuilt surfaces include analytics, security
  events, bias metrics, conversation export, readiness, clinical validity,
  backup, recovery, multimodal HTTP, and demo bias.
- Live sweep: 66/66 PASS, exit 0, `gated=0`, no HTTP 410, no fabricated 200.
  HTTP 503 is accepted only for declared unconfigured external-dependency codes
  or markers; undeclared 503 fails.
- Sweep regression checks: unregistered surface under a swept path exits 1;
  a stub returning 410 for every surface exits 1 (`gated=66 failed=66`); a stub
  returning fabricated 200 exits 1 (`failed=66`).
- L05 reconciliation on the seeded stack:
  - before prepare: exit 1, `passed=31 failed=2` (expected journey/export gaps);
  - `--prepare`: exit 0, `passed=7 failed=0`, model-backed client replies and
    W3 JSON export;
  - clean: exit 0, `passed=91 failed=0` (audit, cohort, export, sweep).
- `reconcile-l05-truth.mjs` uses renumbered migration `034` cohort views and
  practice-or-synthetic session scope; comments describe model-backed client
  replies.
- `demo-helpers.ts` no longer contains `calculateBiasFactors`,
  `generateCounterfactualScenarios`, `generateHistoricalComparison`, or any
  `Math.random` generator; `generateSessionId` requires `crypto.getRandomValues`
  and fails closed when unavailable. Focused tests: 5 files, 48 tests passed.
- Lint gates on the pinned commit: `lint:ci` 0 errors (67 warnings),
  `lint:no-suppressions` clean, `lint:ci:type-aware` 0 errors (67 warnings),
  `lint:ci:unused-exports` clean.
- No tokens, secrets, cookies, or PHI are present in these evidence files.
