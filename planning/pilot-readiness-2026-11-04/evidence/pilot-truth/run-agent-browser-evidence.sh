#!/usr/bin/env bash
# Drives the pilot-truth trainee -> feedback -> retry -> faculty journey and
# failure/reconnect cases with agent-browser against an already-running stack.
# Captures screenshots, snapshots, console/page-error output, a sanitized
# failure/retry network log, and psql readback under the evidence directory.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/../../../.." && pwd)"

AB="${AGENT_BROWSER_BIN:-/home/vivi/.nvm/versions/node/v26.15.0/bin/agent-browser}"
NODE_BIN="${NODE_BIN:-/home/vivi/.nvm/versions/node/v26.15.0/bin/node}"
if [ ! -x "$NODE_BIN" ]; then
  NODE_BIN="$(command -v node)"
fi
BASE_URL="${BASE_URL:-http://127.0.0.1:18735}"
FIXTURE_DIR="${PILOT_TRUTH_FIXTURE_DIR:-/tmp/pilot-truth-fixture}"
OUT_DIR="${EVIDENCE_OUT_DIR:-$SCRIPT_DIR/agent-browser}"
SCENARIO_ID="${SCENARIO_ID:-synthetic-meeting-discomfort}"
IP_PREFIX="${EVIDENCE_IP_PREFIX:-198.18.41}"

DB_NAME="${DB_NAME:-${PILOT_TRUTH_DB_NAME:-}}"
if [ -z "$DB_NAME" ] && [ -f /tmp/pilot-truth-e2e-dbname ]; then
  DB_NAME="$(cat /tmp/pilot-truth-e2e-dbname)"
fi
if [ -z "$DB_NAME" ]; then
  echo "DB_NAME (or PILOT_TRUTH_DB_NAME) is required for psql readback" >&2
  exit 1
fi

TRAINEE_EMAIL="${PILOT_TRUTH_TRAINEE_EMAIL:-}"
TRAINEE_PASSWORD="${PILOT_TRUTH_TRAINEE_PASSWORD:-}"

load_token() {
  local index="$1" env_value="$2" token=""
  if [ -n "$env_value" ]; then
    printf '%s' "$env_value"
    return 0
  fi
  if [ -f "$FIXTURE_DIR/tokens" ]; then
    token="$("$NODE_BIN" -e "const fs=require('node:fs');const t=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));process.stdout.write(typeof t[Number(process.argv[2])]==='string'?t[Number(process.argv[2])]:'')" "$FIXTURE_DIR/tokens" "$index")"
  fi
  printf '%s' "$token"
}

TRAINEE_TOKEN="$(load_token 0 "${PILOT_TRUTH_TRAINEE_TOKEN:-}")"
FACULTY_TOKEN="$(load_token 1 "${PILOT_TRUTH_FACULTY_TOKEN:-}")"
if [ -z "$TRAINEE_TOKEN" ] || [ -z "$FACULTY_TOKEN" ]; then
  echo "Trainee and faculty fixture tokens are required (env or $FIXTURE_DIR/tokens)" >&2
  exit 1
fi

if [ ! -x "$AB" ]; then
  echo "agent-browser binary not executable: $AB" >&2
  exit 1
fi

PINNED_COMMIT="${PINNED_COMMIT:-$(git -C "$ROOT_DIR" rev-parse HEAD)}"
RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)-$$"
SESSION_TRAINEE="${EVIDENCE_SESSION_PREFIX:-pilot-truth-evidence}-${RUN_ID}-trainee"
SESSION_FACULTY="${EVIDENCE_SESSION_PREFIX:-pilot-truth-evidence}-${RUN_ID}-faculty"

export AGENT_BROWSER_DEFAULT_TIMEOUT=120000
export AGENT_BROWSER_ARGS="${AGENT_BROWSER_ARGS:---no-sandbox}"

rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR/screenshots" "$OUT_DIR/snapshots" "$OUT_DIR/console" "$OUT_DIR/network"
printf '%s\n' "$PINNED_COMMIT" > "$OUT_DIR/pinned-commit.txt"
RUN_LOG="$OUT_DIR/run.log"
: > "$RUN_LOG"
CHECKS_FILE="$OUT_DIR/checks.txt"
: > "$CHECKS_FILE"

log() {
  printf '%s\n' "$*" | tee -a "$RUN_LOG"
}

check() {
  printf '%s\n' "$*" | tee -a "$CHECKS_FILE" >> "$RUN_LOG"
}

fail() {
  log "EVIDENCE FAILURE: $*"
  exit 1
}

cleanup() {
  timeout 90 "$AB" --session "$SESSION_TRAINEE" close >/dev/null 2>&1 || true
  timeout 90 "$AB" --session "$SESSION_FACULTY" close >/dev/null 2>&1 || true
}
trap cleanup EXIT

ab_t() {
  timeout 180 "$AB" --session "$SESSION_TRAINEE" "$@"
}

ab_f() {
  timeout 180 "$AB" --session "$SESSION_FACULTY" "$@"
}

ab_eval_raw() {
  local session="$1" expression="$2" raw
  raw="$(timeout 180 "$AB" --session "$session" eval --json "$expression")"
  printf '%s' "$raw" | jq -e '.success == true' >/dev/null
  printf '%s' "$raw"
}

ab_eval_text() {
  ab_eval_raw "$1" "$2" | jq -r '.data.result'
}

ab_eval_json_result() {
  ab_eval_raw "$1" "$2" | jq -c '.data.result'
}

db_query() {
  PGHOST="${PILOT_TRUTH_PGHOST:-/var/run/postgresql}" \
    PGPORT="${PILOT_TRUTH_PGPORT:-5432}" \
    PGUSER="${PILOT_TRUTH_PGUSER:-vivi}" \
    PGDATABASE="$DB_NAME" \
    PGCONNECT_TIMEOUT=5 \
    psql -X -q -A -t -w -v ON_ERROR_STOP=1 -c "$1"
}

uuid_literal() {
  local value="$1"
  if [[ ! "$value" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]]; then
    fail "invalid UUID: $value"
  fi
  printf "'%s'::uuid" "$value"
}

sql_literal() {
  local value="$1"
  value="${value//\'/\'\'}"
  printf "'%s'" "$value"
}

assert_eq() {
  local label="$1" expected="$2" actual="$3"
  if [ "$actual" != "$expected" ]; then
    fail "$label: expected [$expected] actual [$actual]"
  fi
  check "OK $label=$actual"
}

assert_db_eq() {
  local label="$1" expected="$2" sql="$3" actual
  actual="$(db_query "$sql")"
  assert_eq "$label" "$expected" "$actual"
}

assert_contains() {
  local label="$1" needle="$2" haystack="$3"
  case "$haystack" in
    *"$needle"*) check "OK $label contains expected text" ;;
    *) fail "$label: missing [$needle] in [$haystack]" ;;
  esac
}

remove_toolbar_t() {
  ab_t eval "document.querySelector('astro-dev-toolbar')?.remove()" >/dev/null 2>&1 || true
}

remove_toolbar_f() {
  ab_f eval "document.querySelector('astro-dev-toolbar')?.remove()" >/dev/null 2>&1 || true
}

capture_t() {
  local step="$1"
  remove_toolbar_t
  ab_t screenshot --full "$OUT_DIR/screenshots/${step}.png" >/dev/null
  ab_t snapshot -i > "$OUT_DIR/snapshots/${step}.snapshot.txt"
  ab_t snapshot > "$OUT_DIR/snapshots/${step}.snapshot-full.txt"
  ab_t console --json > "$OUT_DIR/console/${step}.console.json" 2>/dev/null || true
  ab_t errors --json > "$OUT_DIR/console/${step}.errors.json" 2>/dev/null || true
  ab_t console --clear >/dev/null 2>&1 || true
  ab_t errors --clear >/dev/null 2>&1 || true
  log "captured $step"
}

capture_f() {
  local step="$1"
  remove_toolbar_f
  ab_f screenshot --full "$OUT_DIR/screenshots/${step}.png" >/dev/null
  ab_f snapshot -i > "$OUT_DIR/snapshots/${step}.snapshot.txt"
  ab_f snapshot > "$OUT_DIR/snapshots/${step}.snapshot-full.txt"
  ab_f console --json > "$OUT_DIR/console/${step}.console.json" 2>/dev/null || true
  ab_f errors --json > "$OUT_DIR/console/${step}.errors.json" 2>/dev/null || true
  ab_f console --clear >/dev/null 2>&1 || true
  ab_f errors --clear >/dev/null 2>&1 || true
  log "captured $step"
}

session_id_from_path() {
  local path="$1"
  if [[ "$path" =~ ^/training/session/([0-9a-fA-F-]{36})$ ]]; then
    printf '%s' "${BASH_REMATCH[1]}"
  else
    fail "unexpected session path: $path"
  fi
}

login_trainee_form() {
  local expected_path="$1"
  ab_t wait "#email" >/dev/null
  ab_t wait --fn "Object.keys(document.querySelector('[data-testid=\"login-form\"]')||{}).some(k=>k.startsWith('__reactProps$'))" >/dev/null
  remove_toolbar_t
  ab_t fill "#email" "$TRAINEE_EMAIL"
  ab_t fill "#password" "$TRAINEE_PASSWORD"
  remove_toolbar_t
  ab_t click '[data-testid="login-form"] button[type="submit"]'
  ab_t wait --fn "location.pathname === '$expected_path'" >/dev/null
}

create_session_t() {
  ab_t open "$BASE_URL/training" >/dev/null
  ab_t wait "#scenario-list" >/dev/null
  remove_toolbar_t
  ab_t check "#scenario-input-${SCENARIO_ID}" >/dev/null
  ab_t click "#create-session" >/dev/null
  ab_t wait --fn "location.pathname.startsWith('/training/session/')" >/dev/null
  ab_t wait "#messages-container" >/dev/null
  local path
  path="$(ab_eval_text "$SESSION_TRAINEE" "location.pathname")"
  CREATED_SESSION_ID="$(session_id_from_path "$path")"
}

send_message_t() {
  local content="$1" trainee_expected="$2" client_expected="$3"
  ab_t wait "#message-input" >/dev/null
  remove_toolbar_t
  ab_t fill "#message-input" "$content"
  ab_t wait --fn "!document.querySelector('#send-message').disabled" >/dev/null
  ab_t click "#send-message"
  ab_t wait --fn "document.querySelectorAll('#messages-container .message-therapist').length === $trainee_expected" >/dev/null
  ab_t wait --fn "document.querySelectorAll('#messages-container .message-client').length === $client_expected" >/dev/null
}

log "pinned_commit=$PINNED_COMMIT"
log "base_url=$BASE_URL"
log "database=$DB_NAME"
log "scenario_id=$SCENARIO_ID"
log "trainee_session_name=$SESSION_TRAINEE"
log "faculty_session_name=$SESSION_FACULTY"

# 1. Sign in as the trainee (real login form when fixture credentials are
# provided, otherwise fixture cookie injection). Each browser session uses its
# own synthetic X-Forwarded-For address so rate-limit buckets do not collide
# with other validators or with the reconnect login flows below.
log "step 1: trainee sign-in"
ab_t open >/dev/null
ab_t set headers "{\"X-Forwarded-For\":\"${IP_PREFIX}.51\"}" >/dev/null
ab_t open "$BASE_URL/training"
ab_t wait "#email" >/dev/null
remove_toolbar_t
capture_t "01-login-page"
if [ -n "$TRAINEE_EMAIL" ] && [ -n "$TRAINEE_PASSWORD" ]; then
  login_trainee_form "/training"
else
  ab_t cookies set auth_token "$TRAINEE_TOKEN" --url "$BASE_URL" --http-only --same-site Lax >/dev/null
  ab_t open "$BASE_URL/training"
fi
ab_t wait "#scenario-list" >/dev/null
remove_toolbar_t
capture_t "02-training-scenarios"
check "OK trainee signed in and /training loaded"

# 2. Pick scenario and create attempt 1.
log "step 2: select scenario and create session"
ab_t check "#scenario-input-${SCENARIO_ID}" >/dev/null
ab_t click "#create-session"
ab_t wait --fn "location.pathname.startsWith('/training/session/')" >/dev/null
ab_t wait "#messages-container" >/dev/null
attempt1_path="$(ab_eval_text "$SESSION_TRAINEE" "location.pathname")"
attempt1_session_id="$(session_id_from_path "$attempt1_path")"
attempt1_opening="$(ab_eval_text "$SESSION_TRAINEE" "document.querySelector('#messages-container .message-client .message-content')?.textContent?.trim() || ''")"
[ -n "$attempt1_opening" ] || fail "attempt 1 opening message is empty"
capture_t "03-session-created-opening"
assert_db_eq "attempt1 session scenario/attempt" "${SCENARIO_ID}|1" "SELECT scenario_id || '|' || attempt_number FROM sessions WHERE id = $(uuid_literal "$attempt1_session_id")"
assert_db_eq "attempt1 initial client rows" "1" "SELECT count(*) FROM training_session_messages WHERE session_id = $(uuid_literal "$attempt1_session_id") AND author_role = 'client'"

# 3. Send two messages with scripted client replies.
log "step 3: send two trainee messages and observe scripted client replies"
send_message_t "I hear that the meeting feels overwhelming for you." 1 2
capture_t "04-message-one-client-reply"
send_message_t "Can you tell me more about what worries you most?" 2 3
capture_t "05-message-two-client-reply"
assert_db_eq "attempt1 trainee rows after two sends" "2" "SELECT count(*) FROM training_session_messages WHERE session_id = $(uuid_literal "$attempt1_session_id") AND author_role = 'trainee'"
assert_db_eq "attempt1 client rows after two replies" "3" "SELECT count(*) FROM training_session_messages WHERE session_id = $(uuid_literal "$attempt1_session_id") AND author_role = 'client'"

# 4. Reload mid-session and verify transcript persistence.
log "step 4: reload mid-session (transcript persistence)"
ab_t reload
ab_t wait --fn "document.querySelectorAll('#messages-container .message-therapist').length === 2" >/dev/null
ab_t wait --fn "document.querySelectorAll('#messages-container .message-client').length === 3" >/dev/null
ab_t wait --fn "document.querySelectorAll('#messages-container [data-message-id]').length === 5" >/dev/null
capture_t "06-reload-persisted-transcript"
check "OK reload persisted 2 trainee + 3 client messages with server message ids"

# 5. Request deterministic feedback and verify cited turns.
log "step 5: request feedback and verify cited trainee turns"
remove_toolbar_t
ab_t click "#request-feedback"
ab_t wait --fn "document.querySelector('#feedback-status')?.textContent?.includes('Feedback stored.')" >/dev/null
ab_t wait "#feedback-system article" >/dev/null
feedback_item_id="$(ab_eval_text "$SESSION_TRAINEE" "document.querySelector('#feedback-system article')?.id || ''")"
feedback_id="${feedback_item_id#feedback-item-}"
[ -n "$feedback_id" ] && [ "$feedback_id" != "$feedback_item_id" ] || fail "missing feedback item id"
cited_ids_csv="$(ab_eval_text "$SESSION_TRAINEE" "Array.from(document.querySelectorAll('#feedback-item-${feedback_id} [data-cited-turn-id]')).map(n=>n.getAttribute('data-cited-turn-id')).join(',')")"
[ -n "$cited_ids_csv" ] || fail "system feedback has no cited turns"
attempt1_trainee_ids_csv="$(db_query "SELECT string_agg(id::text, ',' ORDER BY created_at) FROM training_session_messages WHERE session_id = $(uuid_literal "$attempt1_session_id") AND author_role = 'trainee'")"
IFS=',' read -r -a cited_ids <<< "$cited_ids_csv"
for cited_id in "${cited_ids[@]}"; do
  case ",$attempt1_trainee_ids_csv," in
    *",$cited_id,"*) ;;
    *) fail "cited turn $cited_id is not a persisted attempt 1 trainee turn" ;;
  esac
done
check "OK system feedback cites persisted trainee turns: $cited_ids_csv"
capture_t "07-system-feedback-cited-turns"
assert_db_eq "attempt1 system feedback rows" "1" "SELECT count(*) FROM training_session_feedback WHERE session_id = $(uuid_literal "$attempt1_session_id") AND author_role = 'system'"

# 6. Retry to attempt 2 with copied opening.
log "step 6: retry to attempt 2 (copied opening)"
remove_toolbar_t
ab_t click "#retry-session"
ab_t wait --fn "location.pathname.startsWith('/training/session/') && location.pathname !== '/training/session/${attempt1_session_id}'" >/dev/null
attempt2_path="$(ab_eval_text "$SESSION_TRAINEE" "location.pathname")"
attempt2_session_id="$(session_id_from_path "$attempt2_path")"
[ "$attempt2_session_id" != "$attempt1_session_id" ] || fail "retry did not create a new session"
ab_t wait "#attempt-badge" >/dev/null
attempt_badge="$(ab_eval_text "$SESSION_TRAINEE" "document.querySelector('#attempt-badge')?.textContent?.trim() || ''")"
assert_eq "attempt badge" "Attempt 2" "$attempt_badge"
ab_t wait --fn "document.querySelectorAll('#messages-container .message-client').length === 1" >/dev/null
copied_opening="$(ab_eval_text "$SESSION_TRAINEE" "document.querySelector('#messages-container .message-client .message-content')?.textContent?.trim() || ''")"
assert_eq "copied opening" "$attempt1_opening" "$copied_opening"
attempt_history_count="$(ab_t get count "#attempt-history a")"
assert_eq "attempt history link count" "2" "$attempt_history_count"
capture_t "08-retry-attempt2-copied-opening"
assert_db_eq "attempt2 parent/attempt" "${attempt1_session_id}|2" "SELECT parent_session_id || '|' || attempt_number FROM sessions WHERE id = $(uuid_literal "$attempt2_session_id")"
assert_db_eq "attempt2 opening client rows" "1" "SELECT count(*) FROM training_session_messages WHERE session_id = $(uuid_literal "$attempt2_session_id") AND author_role = 'client'"
assert_db_eq "attempt2 retry journey event" "1" "SELECT count(*) FROM training_journey_events WHERE session_id = $(uuid_literal "$attempt2_session_id") AND UPPER(TRIM(event_type)) = 'TRAINING_RETRY_CREATED'"

# 7. Send a message in attempt 2 and reload.
log "step 7: send message in attempt 2 and reload"
send_message_t "I want to understand what happened at the meeting." 1 2
capture_t "09-attempt2-message-sent"
ab_t reload
ab_t wait --fn "document.querySelectorAll('#messages-container .message-therapist').length === 1" >/dev/null
ab_t wait --fn "document.querySelectorAll('#messages-container .message-client').length === 2" >/dev/null
attempt2_trainee_message_id="$(ab_eval_text "$SESSION_TRAINEE" "Array.from(document.querySelectorAll('#messages-container .message-therapist')).map(n=>n.getAttribute('data-message-id')).filter(Boolean)[0] || ''")"
[ -n "$attempt2_trainee_message_id" ] || fail "attempt 2 trainee message id missing after reload"
capture_t "10-attempt2-reload"
check "OK attempt 2 reload kept 1 trainee + 2 client messages (trainee id=$attempt2_trainee_message_id)"

# 8. Faculty in a separate browser session reviews transcript and posts feedback.
log "step 8: faculty separate session reviews transcript and posts feedback"
faculty_comment="Clear reflection; keep naming the client concern before asking a question."
ab_f open >/dev/null
ab_f set headers "{\"X-Forwarded-For\":\"${IP_PREFIX}.52\"}" >/dev/null
ab_f cookies set auth_token "$FACULTY_TOKEN" --url "$BASE_URL" --http-only --same-site Lax >/dev/null
ab_f open "$BASE_URL/training/faculty-review"
ab_f wait "#faculty-session-list" >/dev/null
remove_toolbar_f
ab_f wait "#faculty-session-row-${attempt2_session_id}" >/dev/null
capture_f "11-faculty-review-list"
ab_f click "#faculty-session-row-${attempt2_session_id}"
ab_f wait --fn "location.pathname === '/training/faculty-review' && new URLSearchParams(location.search).get('sessionId') === '${attempt2_session_id}'" >/dev/null
ab_f wait "#faculty-transcript" >/dev/null
faculty_trainee_bubbles="$(ab_f get count "#faculty-transcript .message-therapist")"
faculty_client_bubbles="$(ab_f get count "#faculty-transcript .message-client")"
assert_eq "faculty transcript trainee bubbles" "1" "$faculty_trainee_bubbles"
assert_eq "faculty transcript client bubbles" "2" "$faculty_client_bubbles"
capture_f "12-faculty-transcript"
remove_toolbar_f
ab_f fill "#faculty-feedback-comment" "$faculty_comment"
ab_f check "#faculty-cited-turn-${attempt2_trainee_message_id}" >/dev/null
ab_f click "#faculty-feedback-submit"
ab_f wait "#faculty-feedback-existing" >/dev/null
ab_f wait --text "$faculty_comment" >/dev/null
faculty_existing_text="$(ab_f get text "#faculty-feedback-existing")"
assert_contains "faculty posted feedback" "$faculty_comment" "$faculty_existing_text"
capture_f "13-faculty-feedback-posted"
assert_db_eq "attempt2 faculty feedback rows" "1" "SELECT count(*) FROM training_session_feedback WHERE session_id = $(uuid_literal "$attempt2_session_id") AND author_role = 'faculty' AND comments = $(sql_literal "$faculty_comment")"
assert_db_eq "faculty feedback audit rows" "1" "SELECT count(*) FROM audit_logs WHERE action = 'FACULTY_FEEDBACK_CREATED' AND resource_id = '${attempt2_session_id}'"

# 9. Trainee reloads and sees faculty feedback.
log "step 9: trainee reloads and sees faculty feedback"
ab_t reload
ab_t wait "#feedback-faculty" >/dev/null
trainee_faculty_text="$(ab_t get text "#feedback-faculty")"
assert_contains "trainee sees faculty feedback" "$faculty_comment" "$trainee_faculty_text"
trainee_faculty_cited="$(ab_eval_text "$SESSION_TRAINEE" "Array.from(document.querySelectorAll('#feedback-faculty [data-feedback-author=faculty] [data-cited-turn-id]')).map(n=>n.getAttribute('data-cited-turn-id')).join(',')")"
case ",$trainee_faculty_cited," in
  *",$attempt2_trainee_message_id,"*) check "OK trainee sees faculty citation of attempt 2 trainee turn" ;;
  *) fail "faculty citation missing from trainee feedback panel: $trainee_faculty_cited" ;;
esac
capture_t "14-trainee-sees-faculty-feedback"

# 10. Failure/reconnect: clearing or expiring the auth_token cookie redirects
# the session URL to /login, and re-authentication restores the session with
# its persisted transcript and feedback.
log "step 10: reconnect — cleared cookie redirect"
ab_t set headers "{\"X-Forwarded-For\":\"${IP_PREFIX}.53\"}" >/dev/null
ab_t cookies clear >/dev/null
ab_t reload
ab_t wait --fn "location.pathname === '/login'" >/dev/null
cleared_redirect="$(ab_eval_text "$SESSION_TRAINEE" "new URLSearchParams(location.search).get('redirect') || ''")"
assert_eq "cleared-cookie login redirect" "$attempt2_path" "$cleared_redirect"
capture_t "15-reconnect-cleared-cookie-login"

log "step 10: reconnect — re-authenticate after cleared cookie"
if [ -n "$TRAINEE_EMAIL" ] && [ -n "$TRAINEE_PASSWORD" ]; then
  login_trainee_form "$attempt2_path"
else
  ab_t cookies set auth_token "$TRAINEE_TOKEN" --url "$BASE_URL" --http-only --same-site Lax >/dev/null
  ab_t open "$BASE_URL$attempt2_path"
fi
ab_t wait --fn "location.pathname === '${attempt2_path}'" >/dev/null
ab_t wait --fn "document.querySelectorAll('#messages-container .message-therapist').length === 1" >/dev/null
ab_t wait --fn "document.querySelectorAll('#messages-container .message-client').length === 2" >/dev/null
ab_t wait "#feedback-faculty" >/dev/null
restored_text="$(ab_t get text "#feedback-faculty")"
assert_contains "re-auth restored faculty feedback after cleared cookie" "$faculty_comment" "$restored_text"
capture_t "16-reconnect-reauth-session-restored"

log "step 10: reconnect — expired token redirect"
ab_t set headers "{\"X-Forwarded-For\":\"${IP_PREFIX}.54\"}" >/dev/null
ab_t cookies clear >/dev/null
ab_t cookies set auth_token expired-token --url "$BASE_URL" --http-only --same-site Lax >/dev/null
ab_t reload
ab_t wait --fn "location.pathname === '/login'" >/dev/null
expired_redirect="$(ab_eval_text "$SESSION_TRAINEE" "new URLSearchParams(location.search).get('redirect') || ''")"
assert_eq "expired-token login redirect" "$attempt2_path" "$expired_redirect"
capture_t "17-reconnect-expired-token-login"

log "step 10: reconnect — re-authenticate after expired token"
if [ -n "$TRAINEE_EMAIL" ] && [ -n "$TRAINEE_PASSWORD" ]; then
  login_trainee_form "$attempt2_path"
else
  ab_t cookies clear >/dev/null
  ab_t cookies set auth_token "$TRAINEE_TOKEN" --url "$BASE_URL" --http-only --same-site Lax >/dev/null
  ab_t open "$BASE_URL$attempt2_path"
fi
ab_t wait --fn "location.pathname === '${attempt2_path}'" >/dev/null
ab_t wait --fn "document.querySelectorAll('#messages-container .message-therapist').length === 1" >/dev/null
ab_t wait --fn "document.querySelectorAll('#messages-container .message-client').length === 2" >/dev/null
ab_t wait "#feedback-faculty" >/dev/null
restored_after_expired_text="$(ab_t get text "#feedback-faculty")"
assert_contains "re-auth restored faculty feedback after expired token" "$faculty_comment" "$restored_after_expired_text"
capture_t "18-reconnect-reauth-after-expired"
assert_db_eq "attempt2 messages after reconnect" "3" "SELECT count(*) FROM training_session_messages WHERE session_id = $(uuid_literal "$attempt2_session_id")"
assert_db_eq "attempt2 feedback rows after reconnect" "1" "SELECT count(*) FROM training_session_feedback WHERE session_id = $(uuid_literal "$attempt2_session_id")"

# 11. Failure/retry: let the first send persist server-side, then surface a
# 503 to the client; retry reuses the same submission id and leaves one row.
log "step 11: failure/retry — create a fresh session"
create_session_t
failure_session_id="$CREATED_SESSION_ID"
[ "$failure_session_id" != "$attempt1_session_id" ] && [ "$failure_session_id" != "$attempt2_session_id" ] || fail "failure session id collides with journey session"
capture_t "19-failure-session-created"

log "step 11: failure/retry — inject post-persist 503 once, send, observe retryable error"
ab_t eval --stdin >/dev/null <<'JS'
(() => {
  const originalFetch = window.fetch.bind(window)
  window.__pilotTruthOriginalFetch = originalFetch
  window.__pilotTruthNetworkLog = []
  let failedOnce = false
  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url
    const method = (init && init.method) || 'GET'
    const isMessagePost =
      method === 'POST' &&
      /\/api\/training\/sessions\/[^/]+\/messages$/.test(url)
    if (!isMessagePost) return originalFetch(input, init)
    const real = await originalFetch(input, init)
    let body = null
    try {
      body = await real.clone().json()
    } catch {
      body = null
    }
    const entry = {
      phase: failedOnce ? 'retry' : 'first',
      url,
      status: real.status,
      idempotentReplay: body ? body.idempotentReplay : null,
      messageId: body ? body.id : null,
    }
    window.__pilotTruthNetworkLog.push(entry)
    if (!failedOnce) {
      failedOnce = true
      return new Response(
        JSON.stringify({ error: 'Simulated post-persist failure' }),
        {
          status: 503,
          headers: {
            'Content-Type': 'application/json',
            'Retry-After': '1',
          },
        },
      )
    }
    return real
  }
  return true
})()
JS
failure_content="I am here with you; take your time."
remove_toolbar_t
ab_t fill "#message-input" "$failure_content"
ab_t wait --fn "!document.querySelector('#send-message').disabled" >/dev/null
ab_t click "#send-message"
ab_t wait --text "Message could not be saved; your text remains available to retry" >/dev/null
failure_error_text="$(ab_t get text "#feedback-messages")"
assert_contains "retryable send error" "Message could not be saved; your text remains available to retry" "$failure_error_text"
ab_t wait --fn "document.querySelectorAll('#messages-container .message-therapist').length === 0" >/dev/null
retained_input="$(ab_eval_text "$SESSION_TRAINEE" "document.querySelector('#message-input')?.value || ''")"
assert_eq "retained input after failed send" "$failure_content" "$retained_input"
ab_t wait --fn "!document.querySelector('#send-message').disabled" >/dev/null
assert_db_eq "post-persist failure trainee row count before retry" "1" "SELECT count(*) FROM training_session_messages WHERE session_id = $(uuid_literal "$failure_session_id") AND author_role = 'trainee' AND content = $(sql_literal "$failure_content")"
ab_eval_json_result "$SESSION_TRAINEE" "window.__pilotTruthNetworkLog" > "$OUT_DIR/network/failure-first.json"
capture_t "20-failure-send-error-retryable"

log "step 11: failure/retry — retry reuses submission identity and yields one trainee row"
ab_t click "#send-message"
ab_t wait --fn "document.querySelectorAll('#messages-container .message-therapist').length === 1" >/dev/null
ab_t wait --fn "document.querySelectorAll('#messages-container .message-client').length === 2" >/dev/null
ab_t wait --fn "document.querySelector('#message-input').value === ''" >/dev/null
ab_eval_json_result "$SESSION_TRAINEE" "window.__pilotTruthNetworkLog" > "$OUT_DIR/network/failure-retry.json"
first_status="$(jq -r '.[0].status' "$OUT_DIR/network/failure-retry.json")"
first_replay="$(jq -r '.[0].idempotentReplay' "$OUT_DIR/network/failure-retry.json")"
retry_status="$(jq -r '.[1].status' "$OUT_DIR/network/failure-retry.json")"
retry_replay="$(jq -r '.[1].idempotentReplay' "$OUT_DIR/network/failure-retry.json")"
assert_eq "first send upstream status" "201" "$first_status"
assert_eq "first send upstream idempotentReplay" "false" "$first_replay"
assert_eq "retry send status" "201" "$retry_status"
assert_eq "retry send idempotentReplay" "true" "$retry_replay"
assert_db_eq "failure session trainee row count after retry" "1" "SELECT count(*) FROM training_session_messages WHERE session_id = $(uuid_literal "$failure_session_id") AND author_role = 'trainee'"
assert_db_eq "failure session trainee row content" "$failure_content" "SELECT content FROM training_session_messages WHERE session_id = $(uuid_literal "$failure_session_id") AND author_role = 'trainee'"
assert_db_eq "failure session client rows after retry" "2" "SELECT count(*) FROM training_session_messages WHERE session_id = $(uuid_literal "$failure_session_id") AND author_role = 'client'"
assert_db_eq "failure session trainee journey events" "1" "SELECT count(*) FROM training_journey_events WHERE session_id = $(uuid_literal "$failure_session_id") AND UPPER(TRIM(event_type)) = 'TRAINEE_MESSAGE_SENT'"
assert_db_eq "failure session client reply journey events" "2" "SELECT count(*) FROM training_journey_events WHERE session_id = $(uuid_literal "$failure_session_id") AND UPPER(TRIM(event_type)) = 'CLIENT_REPLY_SENT'"
capture_t "21-failure-retry-single-row"

log "step 11: failure/retry — reload confirms one trainee row persisted"
ab_t reload
ab_t wait --fn "document.querySelectorAll('#messages-container .message-therapist').length === 1" >/dev/null
ab_t wait --fn "document.querySelectorAll('#messages-container .message-client').length === 2" >/dev/null
assert_db_eq "failure session trainee rows after reload" "1" "SELECT count(*) FROM training_session_messages WHERE session_id = $(uuid_literal "$failure_session_id") AND author_role = 'trainee'"
assert_db_eq "failure session total rows after reload" "3" "SELECT count(*) FROM training_session_messages WHERE session_id = $(uuid_literal "$failure_session_id")"
capture_t "22-failure-reload-single-row"

# Console/page-error evidence summary and assertions.
console_errors_file="$OUT_DIR/console-errors.txt"
: > "$console_errors_file"
unexpected_errors_file="$OUT_DIR/unexpected-console-errors.txt"
: > "$unexpected_errors_file"
for console_file in "$OUT_DIR"/console/*.console.json; do
  [ -f "$console_file" ] || continue
  jq -r --arg file "$(basename "$console_file")" '.data.messages[]? | select(.type == "error") | "\($file): \(.text)"' "$console_file" >> "$console_errors_file"
done
while IFS= read -r line; do
  [ -n "$line" ] || continue
  case "$line" in
    *"Failed to load resource: the server responded with a status of 401 (Unauthorized)"*)
      check "EXPECTED auth probe console error: $line"
      ;;
    *)
      printf '%s\n' "$line" >> "$unexpected_errors_file"
      ;;
  esac
done < "$console_errors_file"
if [ -s "$unexpected_errors_file" ]; then
  fail "unexpected console errors: $(cat "$unexpected_errors_file")"
fi
for error_file in "$OUT_DIR"/console/*.errors.json; do
  [ -f "$error_file" ] || continue
  count="$(jq -r '.data.errors | length' "$error_file")"
  if [ "$count" != "0" ]; then
    fail "page errors present in $(basename "$error_file"): $(jq -c '.data.errors' "$error_file")"
  fi
done
check "OK page errors empty and no unexpected console errors across captured steps"

# DB readback summary.
DB_READBACK="$OUT_DIR/db-readback.txt"
{
  echo "pinned_commit=$PINNED_COMMIT"
  echo "generated_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "database=$DB_NAME"
  echo "scenario_id=$SCENARIO_ID"
  echo "attempt_one_session_id=$attempt1_session_id"
  echo "attempt_two_session_id=$attempt2_session_id"
  echo "failure_session_id=$failure_session_id"
  echo "attempt2_trainee_message_id=$attempt2_trainee_message_id"
  echo "system_feedback_id=$feedback_id"
  echo "system_feedback_cited_turn_ids=$cited_ids_csv"
  echo
  echo "== sessions =="
  db_query "SELECT id || '|' || scenario_id || '|attempt=' || attempt_number || '|parent=' || COALESCE(parent_session_id::text, '-') || '|state=' || state FROM sessions WHERE id IN ($(uuid_literal "$attempt1_session_id"), $(uuid_literal "$attempt2_session_id"), $(uuid_literal "$failure_session_id")) ORDER BY attempt_number, created_at"
  echo
  echo "== message counts by session/role =="
  for entry in "attempt1:$attempt1_session_id" "attempt2:$attempt2_session_id" "failure:$failure_session_id"; do
    label="${entry%%:*}"
    sid="${entry#*:}"
    echo "[$label $sid]"
    db_query "SELECT author_role || '=' || count(*) FROM training_session_messages WHERE session_id = $(uuid_literal "$sid") GROUP BY author_role ORDER BY author_role"
  done
  echo
  echo "== message rows =="
  db_query "SELECT session_id || '|' || id || '|' || author_role || '|turn=' || COALESCE(scenario_turn_index::text, '-') || '|' || content FROM training_session_messages WHERE session_id IN ($(uuid_literal "$attempt1_session_id"), $(uuid_literal "$attempt2_session_id"), $(uuid_literal "$failure_session_id")) ORDER BY session_id, created_at, id"
  echo
  echo "== feedback rows =="
  db_query "SELECT session_id || '|' || id || '|' || author_role || '|cited=' || COALESCE(array_length(cited_turn_ids, 1), 0) || '|' || COALESCE(comments, '') FROM training_session_feedback WHERE session_id IN ($(uuid_literal "$attempt1_session_id"), $(uuid_literal "$attempt2_session_id"), $(uuid_literal "$failure_session_id")) ORDER BY created_at, id"
  echo
  echo "== journey events =="
  db_query "SELECT session_id || '|' || UPPER(TRIM(event_type)) || '=' || count(*) FROM training_journey_events WHERE session_id IN ($(uuid_literal "$attempt1_session_id"), $(uuid_literal "$attempt2_session_id"), $(uuid_literal "$failure_session_id")) GROUP BY session_id, UPPER(TRIM(event_type)) ORDER BY session_id, UPPER(TRIM(event_type))"
  echo
  echo "== faculty feedback audit rows =="
  db_query "SELECT action || '|resource_id=' || resource_id || '|count=' || count(*) FROM audit_logs WHERE action = 'FACULTY_FEEDBACK_CREATED' AND resource_id = '${attempt2_session_id}' GROUP BY action, resource_id"
} > "$DB_READBACK"

# Final aggregate assertions for the two journey sessions.
assert_db_eq "attempt1+attempt2 total messages" "8" "SELECT count(*) FROM training_session_messages WHERE session_id IN ($(uuid_literal "$attempt1_session_id"), $(uuid_literal "$attempt2_session_id"))"
assert_db_eq "attempt1+attempt2 journey event aggregate" "CLIENT_REPLY_SENT:5|FACULTY_FEEDBACK_CREATED:1|TRAINEE_MESSAGE_SENT:3|TRAINING_FEEDBACK_GENERATED:1|TRAINING_RETRY_CREATED:1|TRAINING_SESSION_CREATED:1" "SELECT string_agg(event_type || ':' || event_count, '|' ORDER BY event_type) FROM (SELECT UPPER(TRIM(event_type)) AS event_type, count(*)::text AS event_count FROM training_journey_events WHERE session_id IN ($(uuid_literal "$attempt1_session_id"), $(uuid_literal "$attempt2_session_id")) GROUP BY UPPER(TRIM(event_type))) grouped_events"

log "evidence complete: $OUT_DIR"
log "screenshots=$(find "$OUT_DIR/screenshots" -type f | wc -l | tr -d ' ')"
log "snapshots=$(find "$OUT_DIR/snapshots" -type f | wc -l | tr -d ' ')"
