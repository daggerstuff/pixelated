# Production-grade end-to-end proof

- Pinned code commit: `6d38f28fe5a167e071ed0ec977f566322ffd8e0e`
  (`fix(pilot-truth): rotate smoke probe IP per evidence API call`, on top of
  `7c6ddfb48` and `98d7730a2`).
- Scope: model-backed Playwright journey, failure/reconnect paths, production
  surface smoke (analytics, security events, bias metrics, conversation export,
  readiness, clinical validity, backup, recovery, multimodal upload/transcribe/
  fuse with local doubles), and psql readback.
- Text-emotion validation double: `scripts/testing/text-emotion-double.mjs`
  (loopback `127.0.0.1:18738`, `GET /health`, `POST /emotions` JSON
  `{text|transcript}` -> deterministic `{emotions:[...]}`). Registered in
  `services.yaml` (`text_emotion_double`) and `library/user-testing.md`; Astro
  validation env uses `TEXT_EMOTION_ENDPOINT=http://127.0.0.1:18738/emotions`.

## Results on the pinned commit

- Playwright (`tests/e2e/pilot-truth/journey.spec.ts`): 5 passed (1.8m),
  exit 0. Details in `playwright-e2e.txt`.
- Agent-browser evidence driver (`run-agent-browser-evidence.sh`): exit 0,
  27 screenshots, 54 snapshots, 224 OK checks, 123 smoke checks.
  - Journey: real `/login` -> `/training` -> scenario session -> two
    model-backed replies (`I could use a moment to think about what feels
    hardest.`) -> reload -> feedback with cited turns -> retry/attempt 2 ->
    faculty review + feedback -> trainee sees faculty feedback.
  - Failure/reconnect: post-persist 503 retryable with one trainee row;
    model-stop 503 (`Retry-After: 1`, `CLIENT_REPLY_UNAVAILABLE`) -> retry
    persists one trainee row + one model reply -> replay with model stopped
    returns `idempotentReplay:true` without calling the model; feedback failure
    and replay; reload persistence; cleared/expired cookie reconnect.
  - New surfaces: real/empty/503 contracts with auth and workspace scoping;
    observed statuses include 401/403/404/400/409/503/202/200/201, no 410 and
    no fabricated 200. Multimodal transcribe/fuse returns deterministic
    transcript and emotions; stopped STT/text-emotion return
    `STT_UNAVAILABLE`/`TEXT_EMOTION_UNAVAILABLE` 503 and recover on retry.
  - Console errors: none unexpected (only the documented signed-out `/login`
    probe is filtered); psql readback recorded in
    `agent-browser/db-readback.txt`.
  - Evidence files contain no tokens/secrets (export download token redacted).
- Codex handoff fixture preflight: recorded in `codex-fixture-preflight.txt`.
- Lint/format on final code: `oxfmt --check`, `oxlint`, `pnpm lint:ci`,
  `pnpm lint:no-suppressions`, and `pnpm lint:ci:type-aware` all exited 0
  (65 pre-existing branch warnings, 0 errors).
- Cleanup: agent-browser sessions closed, doubles/Astro/fixture stopped,
  disposable DB dropped, Playwright report dirs and scratch files removed;
  ports 18732/18734/18735/18736/18737/18738 verified clear.
