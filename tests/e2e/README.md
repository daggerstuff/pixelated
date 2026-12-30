# End-to-End Tests for Critical User Journeys

This directory contains end-to-end tests that verify critical user journeys in
the application using Playwright.

## Overview

End-to-end tests are designed to validate the complete flow of critical user
journeys through the application, simulating real user behavior across multiple
pages and interactions. These tests ensure that core functionality works
correctly from the user's perspective.

## Test Structure

The tests are organized into the following files:

- **test-utils.ts**: Common utility functions for login, registration, and
  testing toast notifications
- **auth-journey.spec.ts**: Tests for the complete authentication flow
  (registration, login, password reset)
- **dashboard-journey.spec.ts**: Tests for dashboard functionality and
  navigation
- **user-experience.spec.ts**: Tests for UX features like page transitions and
  form interactions
- **pilot-truth/journey.spec.ts**: Trainee journey proof (see below)

## Running the Tests

To run the end-to-end tests:

```bash
# Run all E2E tests
pnpm test:e2e

# Run with UI for debugging
pnpm test:e2e:ui

# Run in debug mode
pnpm test:e2e:debug

# View the HTML report after running tests
pnpm test:e2e:report
```

## Configuration

E2E tests use the shared Playwright configuration at `config/playwright.config.ts`
(`testDir: tests/`). That directory also contains Vitest `.test.ts` files, so
unqualified `pnpm test:e2e` can fail during `--list`; pass explicit spec paths
(or a narrowed temporary config) for targeted runs. Do not add ad-hoc config
files under `tests/`.

### Pilot-truth journey spec

`tests/e2e/pilot-truth/journey.spec.ts` runs against an already-running Astro dev
server on the disposable validation stack. Its five tests cover:

1. sign-in → scenario picker → session creation → messages with model-backed
   client replies → reload persistence → model-backed feedback with cited
   trainee turns → retry attempt 2 → faculty review and feedback → trainee
   reload;
2. reload keeping transcript and feedback while expired or cleared auth
   redirects to `/login` and re-authentication restores the session;
3. a failed send surfacing a retryable error where retry creates exactly one
   trainee row;
4. model-stop `503 CLIENT_REPLY_UNAVAILABLE` retries, retry persisting one
   trainee row and one model reply, and idempotent replay without another model
   call;
5. the rebuilt production surfaces (analytics, security events, bias metrics,
   conversation export, readiness, clinical validity, backup, recovery,
   multimodal upload/transcribe/fuse) returning real, empty, or typed `503`
   contracts with auth and workspace scoping.

Tests 4 and 5 stop and restart the local validation doubles through pid files
under `PILOT_TRUTH_FIXTURE_DIR` (default `/tmp/pilot-truth-fixture`). Start the
doubles from this repository on their ports before the run: model `18736`, STT
`18737`, text-emotion `18738` (`scripts/testing/training-model-double.mjs`,
`stt-double.mjs`, `text-emotion-double.mjs`), and write their PIDs to
`model-double.pid`, `stt-double.pid`, and `text-emotion-double.pid` in that
directory. The full spec expects the seeded rows from
`scripts/testing/pilot-truth-seed.sql` and fixture admin tokens at indices 2 and
5 (plus indices 0/1 for the journey).

Inputs (names only; never hardcode tokens):

- `BASE_URL` (for example `http://127.0.0.1:18735`) and
  `DISABLE_PLAYWRIGHT_WEBSERVER=1`
- `DB_NAME` for `psql` readback (optional `PILOT_TRUTH_PGHOST`,
  `PILOT_TRUTH_PGPORT`, `PILOT_TRUTH_PGUSER`)
- fixture tokens from `PILOT_TRUTH_TRAINEE_TOKEN`, `PILOT_TRUTH_FACULTY_TOKEN`,
  `PILOT_TRUTH_ADMIN_TOKEN`, and `PILOT_TRUTH_SECOND_ADMIN_TOKEN`, or
  `PILOT_TRUTH_FIXTURE_DIR/tokens`
- optional `PILOT_TRUTH_TRAINEE_EMAIL` / `PILOT_TRUTH_TRAINEE_PASSWORD` to sign
  in through the real `/login` form
- optional `PILOT_TRUTH_REPO_ROOT`, `PILOT_TRUTH_MODEL_DOUBLE_PORT`,
  `PILOT_TRUTH_STT_DOUBLE_PORT`, and
  `PILOT_TRUTH_TEXT_EMOTION_DOUBLE_PORT` when overriding the repository root or
  double ports

```bash
DISABLE_PLAYWRIGHT_WEBSERVER=1 BASE_URL=http://127.0.0.1:18735 DB_NAME="<disposable>" \
  PILOT_TRUTH_FIXTURE_DIR=/tmp/pilot-truth-fixture ./node_modules/.bin/playwright test \
  --config=config/playwright.config.ts --project=chromium tests/e2e/pilot-truth/journey.spec.ts
```

Remove `config/playwright-report/`, `config/test-results/`, and root
`test-results/` after runs; they are not evidence.

## Test Coverage

These tests cover the following critical user journeys:

### Authentication Journey

- Registration of new users
- Login with correct and incorrect credentials
- Password reset flow
- "Remember me" functionality
- CSRF protection

### Dashboard Journey

- Dashboard access and component loading
- Sidebar navigation between sections
- Data visualization interaction
- Profile management and editing
- Mobile responsiveness

### User Experience

- Page transitions between routes
- Toast notifications for user feedback
- Loading states during async operations
- Form interaction feedback

## Adding New Tests

When adding new tests:

1. Consider whether the test represents a critical user journey
2. Reuse utility functions from `test-utils.ts` where possible
3. Structure tests to be independent and repeatable
4. Include mobile viewport testing for critical flows
5. Verify both happy path and error cases

## Test Data

The tests use mock data defined in utility functions. For authentication tests,
predefined test accounts are used rather than creating new accounts for each
test run, to avoid database pollution.

## Handling Flakiness

If tests become flaky, consider:

1. Adding explicit waits for dynamic content
2. Increasing timeouts for specific operations
3. Improving selectors to be more resilient
4. Adding retry logic for unstable operations

## Visual Testing

Some tests include visual comparison using Playwright's screenshot comparison
capabilities. The baseline screenshots are stored in the repository and compared
during test execution.
