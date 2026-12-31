#!/usr/bin/env bash
# Drives the model-backed pilot-truth trainee -> feedback -> retry -> faculty
# journey, failure/reconnect cases, and the production-surface smoke with
# agent-browser against an already-running stack. Captures screenshots,
# snapshots, console/page-error output, sanitized network logs, API smoke
# snapshots, and psql readback under the evidence directory.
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
MODEL_DOUBLE_PORT="${PILOT_TRUTH_MODEL_DOUBLE_PORT:-18736}"
STT_DOUBLE_PORT="${PILOT_TRUTH_STT_DOUBLE_PORT:-18737}"
TEXT_EMOTION_DOUBLE_PORT="${PILOT_TRUTH_TEXT_EMOTION_DOUBLE_PORT:-18738}"
MODEL_DOUBLE_SCRIPT="$ROOT_DIR/scripts/testing/training-model-double.mjs"
STT_DOUBLE_SCRIPT="$ROOT_DIR/scripts/testing/stt-double.mjs"
TEXT_EMOTION_DOUBLE_SCRIPT="$ROOT_DIR/scripts/testing/text-emotion-double.mjs"
MODEL_REPLY="I could use a moment to think about what feels hardest."
W1_WORKSPACE_ID="00000000-0000-0000-0000-000000000001"
W2_WORKSPACE_ID="00000000-0000-4000-8000-000000000002"
W1_SEEDED_AUDIT_ID="00000000-0000-4000-8000-0000000a0102"
W2_SEEDED_AUDIT_ID="00000000-0000-4000-8000-0000000b0203"
FOREIGN_W3_SESSION_ID="00000000-0000-4000-8000-0000000c0101"
UA="Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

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
ADMIN_TOKEN="$(load_token 2 "${PILOT_TRUTH_ADMIN_TOKEN:-}")"
SECOND_ADMIN_TOKEN="$(load_token 5 "${PILOT_TRUTH_SECOND_ADMIN_TOKEN:-}")"
if [ -z "$TRAINEE_TOKEN" ] || [ -z "$FACULTY_TOKEN" ]; then
  echo "Trainee and faculty fixture tokens are required (env or $FIXTURE_DIR/tokens)" >&2
  exit 1
fi
if [ -z "$ADMIN_TOKEN" ] || [ -z "$SECOND_ADMIN_TOKEN" ]; then
  echo "Admin fixture tokens (indices 2 and 5) are required for the surface smoke" >&2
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
mkdir -p "$OUT_DIR/screenshots" "$OUT_DIR/snapshots" "$OUT_DIR/console" "$OUT_DIR/network" "$OUT_DIR/api"
TMP_DIR="$(mktemp -d /tmp/pilot-truth-evidence-XXXXXX)"
printf '%s\n' "$PINNED_COMMIT" > "$OUT_DIR/pinned-commit.txt"
RUN_LOG="$OUT_DIR/run.log"
: > "$RUN_LOG"
CHECKS_FILE="$OUT_DIR/checks.txt"
: > "$CHECKS_FILE"
SMOKE_FILE="$OUT_DIR/new-surfaces-smoke.txt"
: > "$SMOKE_FILE"
SMOKE_STATUSES=""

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

double_health() {
  local port="$1"
  curl -fsS -m 2 "http://127.0.0.1:${port}/health" >/dev/null 2>&1
}

double_pids() {
  local match_name="$1" port="$2" pid_file="$3" candidate cmdline
  {
    if [ -f "$pid_file" ]; then cat "$pid_file" 2>/dev/null || true; fi
    lsof -ti ":$port" 2>/dev/null || true
  } | tr ' ' '\n' | sort -u | while IFS= read -r candidate; do
    [[ "$candidate" =~ ^[0-9]+$ ]] || continue
    [ "$candidate" -gt 1 ] || continue
    if [ -r "/proc/$candidate/cmdline" ]; then
      cmdline="$(tr '\0' ' ' < "/proc/$candidate/cmdline" 2>/dev/null || true)"
      case "$cmdline" in
        *"$match_name"*) printf '%s\n' "$candidate" ;;
      esac
    fi
  done
}

stop_double() {
  local match_name="$1" port="$2" pid_file="$3" pid i
  if ! double_health "$port"; then return 0; fi
  while IFS= read -r pid; do
    [ -n "$pid" ] || continue
    kill "$pid" 2>/dev/null || true
  done < <(double_pids "$match_name" "$port" "$pid_file")
  for i in $(seq 1 50); do
    if ! double_health "$port"; then return 0; fi
    sleep 0.1
  done
  while IFS= read -r pid; do
    [ -n "$pid" ] || continue
    kill -9 "$pid" 2>/dev/null || true
  done < <(double_pids "$match_name" "$port" "$pid_file")
  for i in $(seq 1 50); do
    if ! double_health "$port"; then return 0; fi
    sleep 0.1
  done
  return 1
}

ensure_double() {
  local script_path="$1" port="$2" pid_file="$3" log_file="$4" i
  if double_health "$port"; then return 0; fi
  mkdir -p "$FIXTURE_DIR"
  nohup "$NODE_BIN" "$script_path" --port "$port" > "$log_file" 2>&1 < /dev/null &
  printf '%s\n' "$!" > "$pid_file"
  chmod 600 "$pid_file" 2>/dev/null || true
  for i in $(seq 1 150); do
    if double_health "$port"; then return 0; fi
    sleep 0.1
  done
  return 1
}

cleanup() {
  timeout 90 "$AB" --session "$SESSION_TRAINEE" close >/dev/null 2>&1 || true
  timeout 90 "$AB" --session "$SESSION_FACULTY" close >/dev/null 2>&1 || true
  ensure_double "$MODEL_DOUBLE_SCRIPT" "$MODEL_DOUBLE_PORT" "$FIXTURE_DIR/model-double.pid" "$FIXTURE_DIR/model-double.log" >/dev/null 2>&1 || true
  ensure_double "$STT_DOUBLE_SCRIPT" "$STT_DOUBLE_PORT" "$FIXTURE_DIR/stt-double.pid" "$FIXTURE_DIR/stt-double.log" >/dev/null 2>&1 || true
  ensure_double "$TEXT_EMOTION_DOUBLE_SCRIPT" "$TEXT_EMOTION_DOUBLE_PORT" "$FIXTURE_DIR/text-emotion-double.pid" "$FIXTURE_DIR/text-emotion-double.log" >/dev/null 2>&1 || true
  rm -rf -- "$TMP_DIR"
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

assert_secret_eq() {
  local label="$1" expected="$2" actual="$3"
  if [ "$actual" != "$expected" ]; then
    fail "$label: redacted values do not match"
  fi
  check "OK $label (redacted match)"
}

assert_json_eq() {
  local label="$1" expected="$2" filter="$3" file="$4" actual
  actual="$(jq -r "$filter" "$file")" || fail "$label: jq failed on $file"
  assert_eq "$label" "$expected" "$actual"
}

smoke_check() {
  printf '%s\n' "$*" | tee -a "$SMOKE_FILE" "$CHECKS_FILE" >> "$RUN_LOG"
}

smoke_expect() {
  local label="$1" expected="$2" actual="$3"
  SMOKE_STATUSES="$SMOKE_STATUSES $actual"
  if [ "$actual" != "$expected" ]; then
    fail "smoke $label: expected [$expected] actual [$actual]"
  fi
  if [ "$actual" = "410" ]; then
    fail "smoke $label returned 410"
  fi
  smoke_check "OK smoke $label=$actual"
}

LAST_HEADERS="$TMP_DIR/last.headers"

next_api_ip_octet() {
  local counter_file="$TMP_DIR/api-ip-counter" value
  value="$(cat "$counter_file" 2>/dev/null || printf '70')"
  value=$((value + 1))
  printf '%s' "$value" > "$counter_file"
  printf '%s' "$value"
}

header_value() {
  local name="$1"
  awk -v name="$name" '/^[A-Za-z0-9-]+:/ { key = $1; sub(/:$/, "", key); if (tolower(key) == tolower(name)) { value = substr($0, index($0, ":") + 1); gsub(/^[ \t]+|[ \t\r]+$/, "", value); print value; exit } }' "$LAST_HEADERS"
}

api_curl() {
  local token="$1" method="$2" path="$3" body="${4:-}" out="$5" ip_octet
  shift 5
  ip_octet="$(next_api_ip_octet)"
  local -a args=(-sS -A "$UA" -X "$method" -D "$LAST_HEADERS" -H "X-Forwarded-For: ${IP_PREFIX}.${ip_octet}" -o "$out" -w '%{http_code}')
  if [ -n "$token" ]; then args+=(-H "Cookie: auth_token=$token"); fi
  if [ "$method" != "GET" ] && [ "$method" != "HEAD" ]; then
    args+=(-H "Origin: $BASE_URL")
  fi
  if [ -n "$body" ]; then
    args+=(-H 'Content-Type: application/json' --data-binary "$body")
  fi
  if [ "$#" -gt 0 ]; then args+=("$@"); fi
  curl "${args[@]}" "$BASE_URL$path"
}

upload_curl() {
  local token="$1" session_id="$2" file="$3" out="$4" filename="${5:-validation.wav}" ip_octet
  ip_octet="$(next_api_ip_octet)"
  local -a args=(-sS -A "$UA" -D "$LAST_HEADERS" -H "X-Forwarded-For: ${IP_PREFIX}.${ip_octet}" -o "$out" -w '%{http_code}')
  if [ -n "$token" ]; then args+=(-H "Cookie: auth_token=$token"); fi
  args+=(-H "Origin: $BASE_URL")
  args+=(-F "file=@${file};type=audio/wav;filename=${filename}")
  if [ -n "$session_id" ]; then args+=(-F "sessionId=${session_id}"); fi
  curl "${args[@]}" "$BASE_URL/api/pixel/multimodal/uploads"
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
  ab_t wait --fn "(() => { const nodes = document.querySelectorAll('#messages-container .message-client .message-content'); const last = nodes[nodes.length - 1]; return Boolean(last && last.textContent.trim() === '$MODEL_REPLY'); })()" >/dev/null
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

# 3. Send two messages with model-backed client replies.
log "step 3: send two trainee messages and observe model-backed client replies"
send_message_t "I hear that the meeting feels overwhelming for you." 1 2
capture_t "04-message-one-client-reply"
send_message_t "Can you tell me more about what worries you most?" 2 3
capture_t "05-message-two-client-reply"
assert_db_eq "attempt1 trainee rows after two sends" "2" "SELECT count(*) FROM training_session_messages WHERE session_id = $(uuid_literal "$attempt1_session_id") AND author_role = 'trainee'"
assert_db_eq "attempt1 client rows after two replies" "3" "SELECT count(*) FROM training_session_messages WHERE session_id = $(uuid_literal "$attempt1_session_id") AND author_role = 'client'"
assert_db_eq "attempt1 model client reply content" "$MODEL_REPLY" "SELECT content FROM training_session_messages WHERE session_id = $(uuid_literal "$attempt1_session_id") AND author_role = 'client' ORDER BY created_at DESC, id DESC LIMIT 1"
assert_db_eq "attempt1 client_reply provenance rows" "2" "SELECT count(*) FROM training_generation_provenance WHERE session_id = $(uuid_literal "$attempt1_session_id") AND kind = 'client_reply' AND model = 'training-double' AND attempts >= 1"
assert_db_eq "attempt1 client_reply provenance linked to client messages" "2" "SELECT count(*) FROM training_generation_provenance p JOIN training_session_messages m ON m.id = p.message_id WHERE p.session_id = $(uuid_literal "$attempt1_session_id") AND p.kind = 'client_reply' AND m.author_role = 'client'"

# 4. Reload mid-session and verify transcript persistence.
log "step 4: reload mid-session (transcript persistence)"
ab_t reload
ab_t wait --fn "document.querySelectorAll('#messages-container .message-therapist').length === 2" >/dev/null
ab_t wait --fn "document.querySelectorAll('#messages-container .message-client').length === 3" >/dev/null
ab_t wait --fn "document.querySelectorAll('#messages-container [data-message-id]').length === 5" >/dev/null
capture_t "06-reload-persisted-transcript"
check "OK reload persisted 2 trainee + 3 client messages with server message ids"

# 5. Request model-backed feedback and verify cited turns.
log "step 5: request model-backed feedback and verify cited trainee turns"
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
assert_db_eq "attempt1 rubric provenance row" "1" "SELECT count(*) FROM training_generation_provenance WHERE session_id = $(uuid_literal "$attempt1_session_id") AND kind = 'rubric' AND feedback_id = $(uuid_literal "$feedback_id") AND model = 'training-double' AND attempts >= 1"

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

# 7. Send a model-backed message in attempt 2 and reload.
log "step 7: send model-backed message in attempt 2 and reload"
send_message_t "I want to understand what happened at the meeting." 1 2
capture_t "09-attempt2-message-sent"
assert_db_eq "attempt2 client_reply provenance rows" "1" "SELECT count(*) FROM training_generation_provenance WHERE session_id = $(uuid_literal "$attempt2_session_id") AND kind = 'client_reply' AND model = 'training-double' AND attempts >= 1"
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
assert_db_eq "post-persist failure client_reply provenance after upstream persist" "1" "SELECT count(*) FROM training_generation_provenance WHERE session_id = $(uuid_literal "$failure_session_id") AND kind = 'client_reply' AND model = 'training-double' AND attempts >= 1"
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
assert_db_eq "failure session client_reply provenance rows after retry" "1" "SELECT count(*) FROM training_generation_provenance WHERE session_id = $(uuid_literal "$failure_session_id") AND kind = 'client_reply' AND model = 'training-double' AND attempts >= 1"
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

# 12. Model failure: with the real model double stopped, the send answers a
# retryable 503 and persists only the trainee row; retrying with the model
# restored creates one reply, and replaying while the model is stopped proves
# the idempotent path never calls the model.
log "step 12: model failure — create a fresh session"
create_session_t
model_failure_session_id="$CREATED_SESSION_ID"
[ "$model_failure_session_id" != "$attempt1_session_id" ] && [ "$model_failure_session_id" != "$attempt2_session_id" ] && [ "$model_failure_session_id" != "$failure_session_id" ] || fail "model failure session id collides with an earlier session"
capture_t "23-model-failure-session-created"

log "step 12: model failure — stop model double, send, observe retryable 503"
stop_double "training-model-double.mjs" "$MODEL_DOUBLE_PORT" "$FIXTURE_DIR/model-double.pid" || fail "could not stop model double"
ab_t eval --stdin >/dev/null <<'JS'
(() => {
  const originalFetch = window.fetch.bind(window)
  window.__pilotTruthModelFailureLog = []
  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url
    const method = ((init && init.method) || 'GET').toUpperCase()
    const isTrainingPost =
      method === 'POST' &&
      /\/api\/training\/sessions\/[^/]+\/(messages|feedback)$/.test(url)
    if (!isTrainingPost) return originalFetch(input, init)
    const headers = new Headers((init && init.headers) || {})
    const submissionId = headers.get('x-message-submission-id')
    const real = await originalFetch(input, init)
    let body = null
    try {
      body = await real.clone().json()
    } catch {
      body = null
    }
    window.__pilotTruthModelFailureLog.push({
      url,
      status: real.status,
      retryAfter: real.headers.get('retry-after'),
      code: body && typeof body.code === 'string' ? body.code : null,
      idempotentReplay:
        body && typeof body.idempotentReplay === 'boolean'
          ? body.idempotentReplay
          : null,
      messageId: body && typeof body.id === 'string' ? body.id : null,
      clientReplyId:
        body && body.clientReply && typeof body.clientReply.id === 'string'
          ? body.clientReply.id
          : null,
      clientReplyContent:
        body && body.clientReply && typeof body.clientReply.content === 'string'
          ? body.clientReply.content
          : null,
      submissionId,
    })
    return real
  }
  return true
})()
JS
model_failure_content="I am here with you; take your time."
remove_toolbar_t
ab_t fill "#message-input" "$model_failure_content"
ab_t wait --fn "!document.querySelector('#send-message').disabled" >/dev/null
ab_t click "#send-message"
ab_t wait --text "Message could not be saved; your text remains available to retry" >/dev/null
model_failure_error_text="$(ab_t get text "#feedback-messages")"
assert_contains "model failure retryable send error" "Message could not be saved; your text remains available to retry" "$model_failure_error_text"
ab_t wait --fn "document.querySelectorAll('#messages-container .message-therapist').length === 0" >/dev/null
model_failure_retained_input="$(ab_eval_text "$SESSION_TRAINEE" "document.querySelector('#message-input')?.value || ''")"
assert_eq "model failure retained input" "$model_failure_content" "$model_failure_retained_input"
ab_t wait --fn "!document.querySelector('#send-message').disabled" >/dev/null
ab_eval_json_result "$SESSION_TRAINEE" "window.__pilotTruthModelFailureLog" > "$OUT_DIR/network/model-failure-first.json"
assert_json_eq "model failure first status" "503" '.[0].status' "$OUT_DIR/network/model-failure-first.json"
assert_json_eq "model failure first Retry-After" "1" '.[0].retryAfter' "$OUT_DIR/network/model-failure-first.json"
assert_json_eq "model failure first code" "CLIENT_REPLY_UNAVAILABLE" '.[0].code' "$OUT_DIR/network/model-failure-first.json"
model_failure_submission_id="$(jq -r '.[0].submissionId' "$OUT_DIR/network/model-failure-first.json")"
[[ "$model_failure_submission_id" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]] || fail "model failure submission id missing"
assert_db_eq "model failure trainee row count" "1" "SELECT count(*) FROM training_session_messages WHERE session_id = $(uuid_literal "$model_failure_session_id") AND author_role = 'trainee' AND content = $(sql_literal "$model_failure_content")"
assert_db_eq "model failure client rows before retry" "1" "SELECT count(*) FROM training_session_messages WHERE session_id = $(uuid_literal "$model_failure_session_id") AND author_role = 'client'"
assert_db_eq "model failure client_reply provenance before retry" "0" "SELECT count(*) FROM training_generation_provenance WHERE session_id = $(uuid_literal "$model_failure_session_id") AND kind = 'client_reply'"
assert_db_eq "model failure CLIENT_REPLY_SENT before retry" "1" "SELECT count(*) FROM training_journey_events WHERE session_id = $(uuid_literal "$model_failure_session_id") AND UPPER(TRIM(event_type)) = 'CLIENT_REPLY_SENT'"
capture_t "24-model-failure-503-retryable"

log "step 12: model failure — restart double, retry, verify one trainee row and one reply"
ensure_double "$MODEL_DOUBLE_SCRIPT" "$MODEL_DOUBLE_PORT" "$FIXTURE_DIR/model-double.pid" "$FIXTURE_DIR/model-double.log" || fail "model double did not restart"
ab_t click "#send-message"
ab_t wait --fn "document.querySelectorAll('#messages-container .message-therapist').length === 1" >/dev/null
ab_t wait --fn "document.querySelectorAll('#messages-container .message-client').length === 2" >/dev/null
ab_t wait --fn "document.querySelector('#message-input').value === ''" >/dev/null
ab_eval_json_result "$SESSION_TRAINEE" "window.__pilotTruthModelFailureLog" > "$OUT_DIR/network/model-failure-retry.json"
assert_json_eq "model failure retry first status" "503" '.[0].status' "$OUT_DIR/network/model-failure-retry.json"
assert_json_eq "model failure retry status" "201" '.[1].status' "$OUT_DIR/network/model-failure-retry.json"
assert_json_eq "model failure retry idempotentReplay" "false" '.[1].idempotentReplay' "$OUT_DIR/network/model-failure-retry.json"
assert_json_eq "model failure retry reply content" "$MODEL_REPLY" '.[1].clientReplyContent' "$OUT_DIR/network/model-failure-retry.json"
jq -e '.[0].submissionId == .[1].submissionId' "$OUT_DIR/network/model-failure-retry.json" >/dev/null || fail "model failure retry did not reuse submission id"
check "OK model failure retry reused submission id"
model_failure_retry_message_id="$(jq -r '.[1].messageId' "$OUT_DIR/network/model-failure-retry.json")"
model_failure_retry_reply_id="$(jq -r '.[1].clientReplyId' "$OUT_DIR/network/model-failure-retry.json")"
uuid_literal "$model_failure_retry_message_id" >/dev/null
uuid_literal "$model_failure_retry_reply_id" >/dev/null
assert_db_eq "model failure trainee rows after retry" "1" "SELECT count(*) FROM training_session_messages WHERE session_id = $(uuid_literal "$model_failure_session_id") AND author_role = 'trainee'"
assert_db_eq "model failure client rows after retry" "2" "SELECT count(*) FROM training_session_messages WHERE session_id = $(uuid_literal "$model_failure_session_id") AND author_role = 'client'"
assert_db_eq "model failure client_reply provenance after retry" "1" "SELECT count(*) FROM training_generation_provenance WHERE session_id = $(uuid_literal "$model_failure_session_id") AND kind = 'client_reply' AND message_id = $(uuid_literal "$model_failure_retry_reply_id") AND model = 'training-double' AND attempts >= 1"
assert_db_eq "model failure CLIENT_REPLY_SENT after retry" "2" "SELECT count(*) FROM training_journey_events WHERE session_id = $(uuid_literal "$model_failure_session_id") AND UPPER(TRIM(event_type)) = 'CLIENT_REPLY_SENT'"
capture_t "25-model-failure-retry-single-row"

log "step 12: model failure — replay while model double is stopped (no model call)"
stop_double "training-model-double.mjs" "$MODEL_DOUBLE_PORT" "$FIXTURE_DIR/model-double.pid" || fail "could not stop model double for replay"
model_failure_replay_raw="$TMP_DIR/model-failure-replay.raw"
model_failure_replay_status="$(api_curl "$TRAINEE_TOKEN" POST "/api/training/sessions/${model_failure_session_id}/messages" "{\"content\":\"${model_failure_content}\"}" "$model_failure_replay_raw" -H "X-Message-Submission-Id: ${model_failure_submission_id}")"
jq -c --argjson status "$model_failure_replay_status" '{status:$status, id:(.id // null), idempotentReplay:(.idempotentReplay // null), clientReplyId:(.clientReply.id? // null), clientReplyContent:(.clientReply.content? // null), code:(.code // null)}' "$model_failure_replay_raw" > "$OUT_DIR/network/model-failure-replay.json"
assert_json_eq "model failure replay status" "201" '.status' "$OUT_DIR/network/model-failure-replay.json"
assert_json_eq "model failure replay idempotentReplay" "true" '.idempotentReplay' "$OUT_DIR/network/model-failure-replay.json"
assert_json_eq "model failure replay message id" "$model_failure_retry_message_id" '.id' "$OUT_DIR/network/model-failure-replay.json"
assert_json_eq "model failure replay client reply id" "$model_failure_retry_reply_id" '.clientReplyId' "$OUT_DIR/network/model-failure-replay.json"
assert_json_eq "model failure replay reply content" "$MODEL_REPLY" '.clientReplyContent' "$OUT_DIR/network/model-failure-replay.json"
assert_db_eq "model failure trainee rows after replay" "1" "SELECT count(*) FROM training_session_messages WHERE session_id = $(uuid_literal "$model_failure_session_id") AND author_role = 'trainee'"
assert_db_eq "model failure client rows after replay" "2" "SELECT count(*) FROM training_session_messages WHERE session_id = $(uuid_literal "$model_failure_session_id") AND author_role = 'client'"
assert_db_eq "model failure client_reply provenance after replay" "1" "SELECT count(*) FROM training_generation_provenance WHERE session_id = $(uuid_literal "$model_failure_session_id") AND kind = 'client_reply'"
ensure_double "$MODEL_DOUBLE_SCRIPT" "$MODEL_DOUBLE_PORT" "$FIXTURE_DIR/model-double.pid" "$FIXTURE_DIR/model-double.log" || fail "model double did not restart after replay"
capture_t "26-model-failure-replay-no-model"

log "step 12: model failure — reload confirms persisted transcript"
ab_t reload
ab_t wait --fn "document.querySelectorAll('#messages-container .message-therapist').length === 1" >/dev/null
ab_t wait --fn "document.querySelectorAll('#messages-container .message-client').length === 2" >/dev/null
assert_db_eq "model failure trainee rows after reload" "1" "SELECT count(*) FROM training_session_messages WHERE session_id = $(uuid_literal "$model_failure_session_id") AND author_role = 'trainee'"
assert_db_eq "model failure client rows after reload" "2" "SELECT count(*) FROM training_session_messages WHERE session_id = $(uuid_literal "$model_failure_session_id") AND author_role = 'client'"
assert_db_eq "model failure client_reply provenance after reload" "1" "SELECT count(*) FROM training_generation_provenance WHERE session_id = $(uuid_literal "$model_failure_session_id") AND kind = 'client_reply'"
capture_t "27-model-failure-reload-persisted"

# 13. New production surfaces smoke: auth and workspace scoping, real/empty/
# 503 contracts, no 410 and no fabricated 200, with psql readback.
log "step 13: new production surfaces smoke"
{
  echo "pinned_commit=$PINNED_COMMIT"
  echo "generated_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "database=$DB_NAME"
} > "$SMOKE_FILE"

smoke_json() {
  local label="$1" expected="$2" filter="$3" file="$4" actual
  actual="$(jq -c -r "$filter" "$file")" || fail "smoke $label: jq failed on $file"
  if [ "$actual" != "$expected" ]; then
    fail "smoke $label: expected [$expected] actual [$actual]"
  fi
  smoke_check "OK smoke $label=$actual"
}

smoke_jq() {
  local label="$1" filter="$2" file="$3"
  jq -e "$filter" "$file" >/dev/null || fail "smoke $label: jq assertion failed on $file"
  smoke_check "OK smoke $label"
}

# --- Analytics: real W1 data, honest empty W2, auth/validation errors ---
anon_out="$TMP_DIR/smoke-anon.json"
analytics_w1="$TMP_DIR/smoke-analytics-w1.json"
analytics_w2="$TMP_DIR/smoke-analytics-w2.json"
bad_out="$TMP_DIR/smoke-bad.json"
status="$(api_curl "" GET "/api/analytics/dashboard" "" "$anon_out")"
smoke_expect "analytics unauthenticated" "401" "$status"
status="$(api_curl "$TRAINEE_TOKEN" GET "/api/analytics/dashboard?timeRange=30d" "" "$analytics_w1")"
smoke_expect "analytics W1" "200" "$status"
smoke_json "analytics W1 workspace" "$W1_WORKSPACE_ID" '.workspaceId' "$analytics_w1"
smoke_jq "analytics W1 cohort has current session data" '.cohort.sessionCount >= 1 and .cohort.messageCount >= 3' "$analytics_w1"
case "$(header_value "Cache-Control")" in
  *no-store*) smoke_check "OK smoke analytics cache-control no-store" ;;
  *) fail "smoke analytics cache-control missing no-store" ;;
esac
jq '{workspaceId, cohort, filters, bias}' "$analytics_w1" > "$OUT_DIR/api/analytics-w1.json"
status="$(api_curl "$SECOND_ADMIN_TOKEN" GET "/api/analytics/dashboard" "" "$analytics_w2")"
smoke_expect "analytics W2" "200" "$status"
smoke_json "analytics W2 workspace" "$W2_WORKSPACE_ID" '.workspaceId' "$analytics_w2"
smoke_json "analytics W2 cohort sessions" "0" '.cohort.sessionCount' "$analytics_w2"
smoke_json "analytics W2 bias analyses" "0" '.bias.totalAnalyses' "$analytics_w2"
jq '{workspaceId, cohort, filters, bias}' "$analytics_w2" > "$OUT_DIR/api/analytics-w2.json"
status="$(api_curl "$TRAINEE_TOKEN" GET "/api/analytics/dashboard?timeRange=decade" "" "$bad_out")"
smoke_expect "analytics invalid query" "400" "$status"
smoke_json "analytics invalid query code" "invalid-query-params" '.code' "$bad_out"

# --- Security events: admin-only, workspace-scoped seeded rows ---
events_w1="$TMP_DIR/smoke-events-w1.json"
events_w2="$TMP_DIR/smoke-events-w2.json"
status="$(api_curl "" GET "/api/security/events" "" "$anon_out")"
smoke_expect "security events unauthenticated" "401" "$status"
status="$(api_curl "$TRAINEE_TOKEN" GET "/api/security/events" "" "$bad_out")"
smoke_expect "security events non-admin" "403" "$status"
status="$(api_curl "$ADMIN_TOKEN" GET "/api/security/events?limit=50" "" "$events_w1")"
smoke_expect "security events W1" "200" "$status"
jq -e --arg w2id "$W2_SEEDED_AUDIT_ID" '.stats.total > 0 and (.events | length) > 0 and ([.events[].id] | index($w2id) | not)' "$events_w1" >/dev/null || fail "smoke security events W1 scoping failed"
smoke_check "OK smoke security events W1 real and excludes W2 seeded event"
jq '{stats, events: [.events[:5][] | {id, action, severity, type}]}' "$events_w1" > "$OUT_DIR/api/security-events-w1.json"
status="$(api_curl "$SECOND_ADMIN_TOKEN" GET "/api/security/events?limit=50" "" "$events_w2")"
smoke_expect "security events W2" "200" "$status"
jq -e --arg w2id "$W2_SEEDED_AUDIT_ID" --arg w1id "$W1_SEEDED_AUDIT_ID" '([.events[].id] | index($w2id) != null) and ([.events[].id] | index($w1id) == null) and (.stats.bySeverity.high >= 1)' "$events_w2" >/dev/null || fail "smoke security events W2 scoping failed"
smoke_check "OK smoke security events W2 shows seeded W2 event and hides W1"
jq '{stats, events: [.events[:5][] | {id, action, severity, type}]}' "$events_w2" > "$OUT_DIR/api/security-events-w2.json"
status="$(api_curl "$ADMIN_TOKEN" GET "/api/security/events?severity=urgent" "" "$bad_out")"
smoke_expect "security events invalid query" "400" "$status"

# --- Bias metrics: workspace-scoped honest zero JSON + Prometheus ---
bias_json="$TMP_DIR/smoke-bias.json"
bias_prom="$TMP_DIR/smoke-bias.prometheus.txt"
status="$(api_curl "" GET "/api/bias-detection/metrics" "" "$anon_out")"
smoke_expect "bias metrics unauthenticated" "401" "$status"
status="$(api_curl "$TRAINEE_TOKEN" GET "/api/bias-detection/metrics?format=json&aggregation=summary" "" "$bias_json")"
smoke_expect "bias metrics JSON" "200" "$status"
jq -e '.meta.workspaceScoped == true and .meta.latencyScope == "isolate" and .latency.scope == "isolate" and .aggregates.totalAnalyses == 0 and .aggregates.alertsTriggered == 0 and .aggregates.alertLevels == {low:0, medium:0, high:0, critical:0}' "$bias_json" >/dev/null || fail "smoke bias metrics JSON contract failed"
smoke_check "OK smoke bias metrics JSON workspace-scoped honest zero"
jq '{meta, latency, aggregates}' "$bias_json" > "$OUT_DIR/api/bias-metrics.json"
status="$(api_curl "$ADMIN_TOKEN" GET "/api/bias-detection/metrics?format=prometheus" "" "$bias_prom")"
smoke_expect "bias metrics prometheus" "200" "$status"
case "$(header_value "Content-Type")" in
  *text/plain*) smoke_check "OK smoke bias metrics prometheus content-type text/plain" ;;
  *) fail "smoke bias metrics prometheus content-type missing text/plain" ;;
esac
grep -Fq 'bias_detection_workspace_analyses_total 0' "$bias_prom" || fail "smoke bias metrics prometheus missing workspace zero metric"
smoke_check "OK smoke bias metrics prometheus workspace zero metric"
cp "$bias_prom" "$OUT_DIR/api/bias-metrics.prometheus.txt"
status="$(api_curl "$TRAINEE_TOKEN" GET "/api/bias-detection/metrics?format=xml" "" "$bad_out")"
smoke_expect "bias metrics invalid format" "400" "$status"

# --- Conversation export: create, header-token download, scoping, psql ---
export_create_raw="$TMP_DIR/smoke-export-create.json"
status="$(api_curl "" POST "/api/export/conversation" "{\"sessionId\":\"${model_failure_session_id}\"}" "$anon_out")"
smoke_expect "conversation export unauthenticated" "401" "$status"
status="$(api_curl "$TRAINEE_TOKEN" POST "/api/export/conversation" '{"sessionId":"not-a-uuid"}' "$bad_out")"
smoke_expect "conversation export invalid session id" "400" "$status"
status="$(api_curl "$TRAINEE_TOKEN" POST "/api/export/conversation" "{\"sessionId\":\"${FOREIGN_W3_SESSION_ID}\"}" "$bad_out")"
smoke_expect "conversation export foreign session" "404" "$status"
status="$(api_curl "$TRAINEE_TOKEN" POST "/api/export/conversation" "{\"sessionId\":\"${model_failure_session_id}\"}" "$export_create_raw")"
smoke_expect "conversation export create" "201" "$status"
jq -e '.exportId | test("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")' "$export_create_raw" >/dev/null || fail "smoke export missing UUID exportId"
export_id="$(jq -r '.exportId' "$export_create_raw")"
export_token="$(jq -r '.downloadToken' "$export_create_raw")"
[ -n "$export_token" ] || fail "smoke export missing download token"
smoke_check "OK smoke export download token issued (redacted)"
smoke_json "export downloadUrl" "/api/export/download/${export_id}" '.downloadUrl' "$export_create_raw"
jq -e '.counts.messages == 3 and .counts.traineeMessages == 1 and .counts.clientMessages == 2' "$export_create_raw" >/dev/null || fail "smoke export counts mismatch"
smoke_check "OK smoke export counts=3/1/2"
export_header_token="$(header_value "X-Export-Token")"
assert_secret_eq "export X-Export-Token matches body token" "$export_token" "$export_header_token"
jq '.downloadToken as $t | del(.downloadToken) | . + {downloadTokenPresent: (($t | type) == "string" and ($t | length) > 0)}' "$export_create_raw" > "$OUT_DIR/api/export-create.json"
status="$(api_curl "$TRAINEE_TOKEN" GET "/api/export/download/${export_id}?token=${export_token}" "" "$bad_out")"
smoke_expect "export download query token" "400" "$status"
smoke_json "export download query token code" "token-in-query" '.code' "$bad_out"
status="$(api_curl "$TRAINEE_TOKEN" GET "/api/export/download/${export_id}" "" "$bad_out" -H "X-Export-Token: wrong-token")"
smoke_expect "export download wrong token" "403" "$status"
smoke_json "export download wrong token code" "invalid-export-token" '.code' "$bad_out"
status="$(api_curl "$TRAINEE_TOKEN" GET "/api/export/download/00000000-0000-4000-8000-00000000dead" "" "$bad_out")"
smoke_expect "export download unknown id" "404" "$status"
status="$(api_curl "$SECOND_ADMIN_TOKEN" GET "/api/export/download/${export_id}" "" "$bad_out" -H "X-Export-Token: ${export_token}")"
smoke_expect "export download foreign workspace" "404" "$status"
export_download_raw="$TMP_DIR/smoke-export-download.json"
status="$(api_curl "$TRAINEE_TOKEN" GET "/api/export/download/${export_id}" "" "$export_download_raw" -H "X-Export-Token: ${export_token}")"
smoke_expect "export download owned" "200" "$status"
case "$(header_value "Content-Disposition")" in
  *attachment*) smoke_check "OK smoke export download content-disposition attachment" ;;
  *) fail "smoke export download missing attachment disposition" ;;
esac
jq -e --arg sid "$model_failure_session_id" --arg mid "$model_failure_retry_message_id" '.metadata.counts.messages == 3 and .metadata.counts.traineeMessages == 1 and .metadata.counts.clientMessages == 2 and .session.id == $sid and (.messages | length) == 3 and ([.messages[].id] | index($mid) != null)' "$export_download_raw" >/dev/null || fail "smoke export download content mismatch"
smoke_check "OK smoke export download owned session content"
cp "$export_download_raw" "$OUT_DIR/api/export-download.json"
assert_db_eq "smoke export data_exports row" "${W1_WORKSPACE_ID}|completed|json|session_messages|application/json; charset=utf-8" "SELECT workspace_id || '|' || status || '|' || format || '|' || array_to_string(data_types, ',') || '|' || content_type FROM data_exports WHERE id = $(uuid_literal "$export_id")"
assert_db_eq "smoke export file sha/size" "64|true" "SELECT length(file_sha256) || '|' || (file_size_bytes > 0)::text FROM data_exports WHERE id = $(uuid_literal "$export_id")"

# --- Readiness: admin-only live probes over the migrated DB ---
readiness_raw="$TMP_DIR/smoke-readiness.json"
status="$(api_curl "" GET "/api/v1/production-readiness" "" "$anon_out")"
smoke_expect "readiness unauthenticated" "401" "$status"
status="$(api_curl "$TRAINEE_TOKEN" GET "/api/v1/production-readiness" "" "$bad_out")"
smoke_expect "readiness non-admin" "403" "$status"
status="$(api_curl "$ADMIN_TOKEN" GET "/api/v1/production-readiness" "" "$readiness_raw")"
smoke_expect "readiness admin" "200" "$status"
jq -e '.status == "ready" and .probes.database.status == "ok" and .probes.schemaMigrations.status == "ok" and (.probes.schemaMigrations.appliedCount >= 40) and (any(.probes.environment.variables[]; .name == "TRAINING_LLM_BASE_URL" and .present == true))' "$readiness_raw" >/dev/null || fail "smoke readiness probe contract failed"
smoke_check "OK smoke readiness ready with migrated schema and model env present"
if grep -Fq '"fs"' "$readiness_raw"; then
  fail "smoke readiness body contains fs"
fi
smoke_check "OK smoke readiness body has no fs leakage"
cp "$readiness_raw" "$OUT_DIR/api/readiness.json"

# --- Clinical validity: honest empty reads, unconfigured runner 503 ---
clinical_w1="$TMP_DIR/smoke-clinical-w1.json"
clinical_w2="$TMP_DIR/smoke-clinical-w2.json"
status="$(api_curl "" GET "/api/dashboard/clinical-validity" "" "$anon_out")"
smoke_expect "clinical validity unauthenticated" "401" "$status"
status="$(api_curl "$TRAINEE_TOKEN" GET "/api/dashboard/clinical-validity" "" "$clinical_w1")"
smoke_expect "clinical validity W1" "200" "$status"
smoke_jq "clinical validity W1 honest empty" '.latestRun == null and (.runs | length) == 0' "$clinical_w1"
status="$(api_curl "$SECOND_ADMIN_TOKEN" GET "/api/dashboard/clinical-validity" "" "$clinical_w2")"
smoke_expect "clinical validity W2" "200" "$status"
smoke_jq "clinical validity W2 honest empty" '.latestRun == null and (.runs | length) == 0' "$clinical_w2"
cp "$clinical_w1" "$OUT_DIR/api/clinical-validity-w1.json"
status="$(api_curl "$TRAINEE_TOKEN" POST "/api/dashboard/clinical-validity/runs" '{}' "$bad_out")"
smoke_expect "clinical validity enqueue trainee" "503" "$status"
smoke_json "clinical validity enqueue code" "CLINICAL_VALIDITY_RUNNER_NOT_CONFIGURED" '.code' "$bad_out"
assert_eq "smoke clinical validity Retry-After" "1" "$(header_value "Retry-After")"
status="$(api_curl "$ADMIN_TOKEN" POST "/api/dashboard/clinical-validity/runs" '{}' "$bad_out")"
smoke_expect "clinical validity enqueue admin" "503" "$status"
smoke_json "clinical validity enqueue admin code" "CLINICAL_VALIDITY_RUNNER_NOT_CONFIGURED" '.code' "$bad_out"
assert_db_eq "smoke clinical validity runs count" "0" "SELECT count(*) FROM clinical_validity_runs"

# --- Backup: configured local target, real enqueue row, workspace-scoped ---
backup_list_w1="$TMP_DIR/smoke-backup-w1.json"
backup_list_w2="$TMP_DIR/smoke-backup-w2.json"
backup_list_w1_after="$TMP_DIR/smoke-backup-w1-after.json"
backup_list_w2_after="$TMP_DIR/smoke-backup-w2-after.json"
status="$(api_curl "" GET "/api/security/backup" "" "$anon_out")"
smoke_expect "backup unauthenticated" "401" "$status"
status="$(api_curl "$TRAINEE_TOKEN" GET "/api/security/backup" "" "$bad_out")"
smoke_expect "backup non-admin" "403" "$status"
status="$(api_curl "$ADMIN_TOKEN" GET "/api/security/backup" "" "$backup_list_w1")"
smoke_expect "backup list W1" "200" "$status"
smoke_json "backup configured" "true" '.configured' "$backup_list_w1"
status="$(api_curl "$SECOND_ADMIN_TOKEN" GET "/api/security/backup" "" "$backup_list_w2")"
smoke_expect "backup list W2" "200" "$status"
smoke_json "backup W2 configured" "true" '.configured' "$backup_list_w2"
smoke_jq "backup W2 empty" '.runs | length == 0' "$backup_list_w2"
status="$(api_curl "$ADMIN_TOKEN" POST "/api/security/backup" '{}' "$export_create_raw")"
smoke_expect "backup enqueue" "202" "$status"
jq -e '.runId | test("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")' "$export_create_raw" >/dev/null || fail "smoke backup missing UUID runId"
backup_run_id="$(jq -r '.runId' "$export_create_raw")"
smoke_json "backup enqueue status" "queued" '.status' "$export_create_raw"
smoke_json "backup enqueue run id" "$backup_run_id" '.run.id' "$export_create_raw"
smoke_json "backup enqueue run status" "queued" '.run.status' "$export_create_raw"
jq '{runId, status, run: {id: .run.id, kind: .run.kind, status: .run.status}}' "$export_create_raw" > "$OUT_DIR/api/backup-create.json"
status="$(api_curl "$ADMIN_TOKEN" GET "/api/security/backup" "" "$backup_list_w1_after")"
smoke_expect "backup list W1 after enqueue" "200" "$status"
jq -e --arg id "$backup_run_id" '.runs | map(.id) | index($id) != null' "$backup_list_w1_after" >/dev/null || fail "smoke backup W1 list missing enqueued run"
smoke_check "OK smoke backup W1 list includes enqueued run"
status="$(api_curl "$SECOND_ADMIN_TOKEN" GET "/api/security/backup" "" "$backup_list_w2_after")"
smoke_expect "backup list W2 after enqueue" "200" "$status"
smoke_jq "backup W2 still empty after W1 enqueue" '.runs | length == 0' "$backup_list_w2_after"
cp "$backup_list_w2_after" "$OUT_DIR/api/backup-list-w2.json"
assert_db_eq "smoke backup run row" "${W1_WORKSPACE_ID}|queued" "SELECT workspace_id || '|' || status FROM backup_runs WHERE id = $(uuid_literal "$backup_run_id")"

# --- Recovery: honest unconfigured read, 503s, invalid request 400 ---
recovery_list="$TMP_DIR/smoke-recovery.json"
status="$(api_curl "" GET "/api/security/backup/recovery-tests" "" "$anon_out")"
smoke_expect "recovery unauthenticated" "401" "$status"
status="$(api_curl "$TRAINEE_TOKEN" GET "/api/security/backup/recovery-tests" "" "$bad_out")"
smoke_expect "recovery non-admin" "403" "$status"
status="$(api_curl "$ADMIN_TOKEN" GET "/api/security/backup/recovery-tests" "" "$recovery_list")"
smoke_expect "recovery list W1" "200" "$status"
smoke_jq "recovery list unconfigured honest empty" '.environmentAvailable == false and .backupConfigured == true and .auth0RecoveryConfigured == false and .configured == false and (.runs | length) == 0' "$recovery_list"
cp "$recovery_list" "$OUT_DIR/api/recovery-list.json"
status="$(api_curl "$ADMIN_TOKEN" POST "/api/security/backup/recovery-tests" '{"kind":"database"}' "$bad_out")"
smoke_expect "recovery database enqueue" "503" "$status"
smoke_json "recovery database code" "RECOVERY_TEST_ENVIRONMENT_UNAVAILABLE" '.code' "$bad_out"
assert_eq "smoke recovery database Retry-After" "1" "$(header_value "Retry-After")"
status="$(api_curl "$ADMIN_TOKEN" POST "/api/security/backup/recovery-tests" '{"kind":"auth0_config"}' "$bad_out")"
smoke_expect "recovery auth0 enqueue" "503" "$status"
smoke_json "recovery auth0 code" "AUTH0_RECOVERY_NOT_CONFIGURED" '.code' "$bad_out"
assert_eq "smoke recovery auth0 Retry-After" "1" "$(header_value "Retry-After")"
status="$(api_curl "$ADMIN_TOKEN" POST "/api/security/backup/recovery-tests" '{"kind":"bogus"}' "$bad_out")"
smoke_expect "recovery invalid request" "400" "$status"
smoke_json "recovery invalid request code" "RECOVERY_TEST_INVALID_REQUEST" '.code' "$bad_out"
assert_db_eq "smoke recovery runs count" "0" "SELECT count(*) FROM recovery_test_runs"

# --- Multimodal: upload -> transcribe -> fuse with local doubles ---
audio_file="$TMP_DIR/validation.wav"
printf 'RIFF$\000\000\000WAVEfmt synthetic validation audio\n' > "$audio_file"
audio_sha="$(sha256sum "$audio_file" | awk '{print $1}')"
audio_size="$(wc -c < "$audio_file" | tr -d ' ')"
upload_anon="$TMP_DIR/smoke-upload-anon.json"
upload_raw="$TMP_DIR/smoke-upload.json"
status="$(upload_curl "" "$model_failure_session_id" "$audio_file" "$upload_anon")"
smoke_expect "multimodal upload unauthenticated" "401" "$status"
status="$(upload_curl "$TRAINEE_TOKEN" "$FOREIGN_W3_SESSION_ID" "$audio_file" "$upload_anon")"
smoke_expect "multimodal upload foreign session" "404" "$status"
status="$(upload_curl "$TRAINEE_TOKEN" "$model_failure_session_id" "$audio_file" "$upload_raw" "validation.wav")"
smoke_expect "multimodal upload" "201" "$status"
jq -e '.recordingId | test("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")' "$upload_raw" >/dev/null || fail "smoke multimodal upload missing UUID recordingId"
smoke_recording_id="$(jq -r '.recordingId' "$upload_raw")"
smoke_json "multimodal upload status" "uploaded" '.status' "$upload_raw"
smoke_json "multimodal upload workspace" "$W1_WORKSPACE_ID" '.recording.workspaceId' "$upload_raw"
smoke_json "multimodal upload session" "$model_failure_session_id" '.recording.sessionId' "$upload_raw"
smoke_json "multimodal upload sha256" "$audio_sha" '.recording.sha256' "$upload_raw"
smoke_json "multimodal upload size" "$audio_size" '.recording.sizeBytes' "$upload_raw"
smoke_json "multimodal upload mime" "audio/wav" '.recording.mimeType' "$upload_raw"
jq '{recordingId, status, recording: {id: .recording.id, workspaceId: .recording.workspaceId, sessionId: .recording.sessionId, status: .recording.status, sha256: .recording.sha256, sizeBytes: .recording.sizeBytes, mimeType: .recording.mimeType}}' "$upload_raw" > "$OUT_DIR/api/multimodal-upload.json"

recordings_w1="$TMP_DIR/smoke-recordings-w1.json"
recordings_w2="$TMP_DIR/smoke-recordings-w2.json"
status="$(api_curl "" GET "/api/pixel/multimodal/recordings" "" "$anon_out")"
smoke_expect "recordings unauthenticated" "401" "$status"
status="$(api_curl "$TRAINEE_TOKEN" GET "/api/pixel/multimodal/recordings?sessionId=${model_failure_session_id}" "" "$recordings_w1")"
smoke_expect "recordings W1" "200" "$status"
jq -e --arg rid "$smoke_recording_id" --arg ws "$W1_WORKSPACE_ID" '(.recordings | map(.id) | index($rid) != null) and (all(.recordings[]; .workspaceId == $ws))' "$recordings_w1" >/dev/null || fail "smoke recordings W1 scoping failed"
smoke_check "OK smoke recordings W1 includes upload and is workspace-scoped"
jq --arg rid "$smoke_recording_id" '{recordings: [.recordings[] | select(.id == $rid) | {id, workspaceId, status}]}' "$recordings_w1" > "$OUT_DIR/api/multimodal-recordings-w1.json"
status="$(api_curl "$SECOND_ADMIN_TOKEN" GET "/api/pixel/multimodal/recordings" "" "$recordings_w2")"
smoke_expect "recordings W2" "200" "$status"
smoke_jq "recordings W2 empty" '.recordings | length == 0' "$recordings_w2"
cp "$recordings_w2" "$OUT_DIR/api/multimodal-recordings-w2.json"

status="$(api_curl "$TRAINEE_TOKEN" POST "/api/pixel/multimodal/recordings/${smoke_recording_id}/fuse" "" "$bad_out")"
smoke_expect "multimodal fuse before transcription" "409" "$status"
smoke_json "multimodal fuse before transcription code" "TRANSCRIPTION_REQUIRED" '.code' "$bad_out"

transcribe_raw="$TMP_DIR/smoke-transcribe.json"
status="$(api_curl "$TRAINEE_TOKEN" POST "/api/pixel/multimodal/recordings/${smoke_recording_id}/transcribe" "" "$transcribe_raw")"
smoke_expect "multimodal transcribe" "200" "$status"
smoke_json "multimodal transcribe status" "completed" '.status' "$transcribe_raw"
transcript_text="$(jq -r '.transcription.fullText' "$transcribe_raw")"
expected_transcript="Synthetic validation transcript ${audio_sha}"
smoke_json "multimodal transcribe fullText" "$expected_transcript" '.transcription.fullText' "$transcribe_raw"
smoke_json "multimodal transcribe language" "en" '.transcription.language' "$transcribe_raw"
smoke_json "multimodal transcribe confidence" "0.9" '.transcription.overallConfidence' "$transcribe_raw"
smoke_json "multimodal transcribe provider" "openai-compatible" '.transcription.provider' "$transcribe_raw"
smoke_json "multimodal transcribe model" "whisper-1" '.transcription.modelName' "$transcribe_raw"
jq '{recordingId, transcriptionId, status, transcription: {fullText: .transcription.fullText, language: .transcription.language, overallConfidence: .transcription.overallConfidence, provider: .transcription.provider, modelName: .transcription.modelName, status: .transcription.status}}' "$transcribe_raw" > "$OUT_DIR/api/multimodal-transcribe.json"

fuse_raw="$TMP_DIR/smoke-fuse.json"
status="$(api_curl "$TRAINEE_TOKEN" POST "/api/pixel/multimodal/recordings/${smoke_recording_id}/fuse" "" "$fuse_raw")"
smoke_expect "multimodal fuse" "200" "$status"
jq -e '.fusionId | test("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")' "$fuse_raw" >/dev/null || fail "smoke multimodal fuse missing UUID fusionId"
smoke_fusion_id="$(jq -r '.fusionId' "$fuse_raw")"
smoke_json "multimodal fuse recording" "$smoke_recording_id" '.recordingId' "$fuse_raw"
smoke_json "multimodal fusion workspace" "$W1_WORKSPACE_ID" '.fusion.workspaceId' "$fuse_raw"
smoke_json "multimodal fusion session" "$model_failure_session_id" '.fusion.sessionId' "$fuse_raw"
smoke_json "multimodal fusion audioEmotion" "null" '.fusion.audioEmotion' "$fuse_raw"
expected_emotions="$("$NODE_BIN" -e 'const {createHash}=require("node:crypto"); const text=process.argv[1]; const digest=createHash("sha256").update(text,"utf8").digest(); const labels=["sadness","anxiety","neutral"]; console.log(JSON.stringify({emotions:labels.map((label,index)=>({label,score:Number((digest[index]/255).toFixed(2))}))}));' "$transcript_text")"
expected_emotions_sorted="$(printf '%s' "$expected_emotions" | jq -S -c .)"
actual_text_emotion="$(jq -S -c '.fusion.textEmotion' "$fuse_raw")"
actual_fused_emotion="$(jq -S -c '.fusion.fusedEmotion' "$fuse_raw")"
[ "$actual_text_emotion" = "$expected_emotions_sorted" ] || fail "smoke multimodal textEmotion mismatch"
smoke_check "OK smoke multimodal textEmotion matches deterministic double"
[ "$actual_fused_emotion" = "$expected_emotions_sorted" ] || fail "smoke multimodal fusedEmotion mismatch"
smoke_check "OK smoke multimodal fusedEmotion matches textEmotion without audio"
jq '{fusionId, recordingId, fusion: {id: .fusion.id, workspaceId: .fusion.workspaceId, sessionId: .fusion.sessionId, textEmotion: .fusion.textEmotion, fusedEmotion: .fusion.fusedEmotion, audioEmotion: .fusion.audioEmotion}}' "$fuse_raw" > "$OUT_DIR/api/multimodal-fuse.json"
assert_db_eq "smoke multimodal audio recording" "completed|${W1_WORKSPACE_ID}|${audio_sha}" "SELECT status || '|' || workspace_id || '|' || sha256 FROM audio_recordings WHERE id = $(uuid_literal "$smoke_recording_id")"
assert_db_eq "smoke multimodal transcription" "completed|openai-compatible|whisper-1|${transcript_text}" "SELECT status || '|' || provider || '|' || model_name || '|' || full_text FROM transcriptions WHERE audio_recording_id = $(uuid_literal "$smoke_recording_id") AND status = 'completed'"
assert_db_eq "smoke multimodal fusion row" "${smoke_recording_id}|3|3" "SELECT audio_recording_id || '|' || jsonb_array_length(text_emotion->'emotions') || '|' || jsonb_array_length(fused_emotion->'emotions') FROM multimodal_fusion_results WHERE id = $(uuid_literal "$smoke_fusion_id")"
assert_db_eq "smoke multimodal fusion audit" "1" "SELECT count(*) FROM audit_logs WHERE action = 'MULTIMODAL_FUSION_COMPLETED' AND resource_id = $(sql_literal "$smoke_fusion_id")"

# Retryable 503s when local STT/text-emotion doubles are stopped.
upload_retry_raw="$TMP_DIR/smoke-upload-retry.json"
status="$(upload_curl "$TRAINEE_TOKEN" "$model_failure_session_id" "$audio_file" "$upload_retry_raw" "validation-retry.wav")"
smoke_expect "multimodal second upload" "201" "$status"
retry_recording_id="$(jq -r '.recordingId' "$upload_retry_raw")"
uuid_literal "$retry_recording_id" >/dev/null
[ "$retry_recording_id" != "$smoke_recording_id" ] || fail "smoke multimodal retry recording reused id"
stop_double "stt-double.mjs" "$STT_DOUBLE_PORT" "$FIXTURE_DIR/stt-double.pid" || fail "could not stop STT double"
status="$(api_curl "$TRAINEE_TOKEN" POST "/api/pixel/multimodal/recordings/${retry_recording_id}/transcribe" "" "$bad_out")"
smoke_expect "multimodal transcribe unavailable" "503" "$status"
smoke_json "multimodal transcribe unavailable code" "STT_UNAVAILABLE" '.code' "$bad_out"
assert_eq "smoke transcribe unavailable Retry-After" "1" "$(header_value "Retry-After")"
assert_db_eq "smoke failed transcription row" "failed|STT_UNAVAILABLE" "SELECT status || '|' || error_code FROM transcriptions WHERE audio_recording_id = $(uuid_literal "$retry_recording_id") AND status = 'failed'"
ensure_double "$STT_DOUBLE_SCRIPT" "$STT_DOUBLE_PORT" "$FIXTURE_DIR/stt-double.pid" "$FIXTURE_DIR/stt-double.log" || fail "STT double did not restart"
transcribe_retry_raw="$TMP_DIR/smoke-transcribe-retry.json"
status="$(api_curl "$TRAINEE_TOKEN" POST "/api/pixel/multimodal/recordings/${retry_recording_id}/transcribe" "" "$transcribe_retry_raw")"
smoke_expect "multimodal transcribe retry" "200" "$status"
smoke_json "multimodal transcribe retry status" "completed" '.status' "$transcribe_retry_raw"
stop_double "text-emotion-double.mjs" "$TEXT_EMOTION_DOUBLE_PORT" "$FIXTURE_DIR/text-emotion-double.pid" || fail "could not stop text-emotion double"
status="$(api_curl "$TRAINEE_TOKEN" POST "/api/pixel/multimodal/recordings/${retry_recording_id}/fuse" "" "$bad_out")"
smoke_expect "multimodal fuse unavailable" "503" "$status"
smoke_json "multimodal fuse unavailable code" "TEXT_EMOTION_UNAVAILABLE" '.code' "$bad_out"
assert_eq "smoke fuse unavailable Retry-After" "1" "$(header_value "Retry-After")"
assert_db_eq "smoke fusion rows after unavailable" "0" "SELECT count(*) FROM multimodal_fusion_results WHERE audio_recording_id = $(uuid_literal "$retry_recording_id")"
ensure_double "$TEXT_EMOTION_DOUBLE_SCRIPT" "$TEXT_EMOTION_DOUBLE_PORT" "$FIXTURE_DIR/text-emotion-double.pid" "$FIXTURE_DIR/text-emotion-double.log" || fail "text-emotion double did not restart"
fuse_retry_raw="$TMP_DIR/smoke-fuse-retry.json"
status="$(api_curl "$TRAINEE_TOKEN" POST "/api/pixel/multimodal/recordings/${retry_recording_id}/fuse" "" "$fuse_retry_raw")"
smoke_expect "multimodal fuse retry" "200" "$status"
smoke_json "multimodal fuse retry recording" "$retry_recording_id" '.recordingId' "$fuse_retry_raw"
jq -e '.fusion.textEmotion.emotions | length == 3' "$fuse_retry_raw" >/dev/null || fail "smoke multimodal fuse retry missing 3 emotions"
smoke_check "OK smoke multimodal fuse retry returned 3 text emotions"
assert_db_eq "smoke fusion rows after retry" "1" "SELECT count(*) FROM multimodal_fusion_results WHERE audio_recording_id = $(uuid_literal "$retry_recording_id")"

# Removed multimodal websocket route is 404, never 410.
status="$(api_curl "" GET "/api/ws/pixel/multimodal-stream" "" "$anon_out")"
smoke_expect "removed multimodal websocket GET" "404" "$status"
status="$(api_curl "" POST "/api/ws/pixel/multimodal-stream" "" "$anon_out")"
smoke_expect "removed multimodal websocket POST" "404" "$status"
case "$SMOKE_STATUSES" in
  *" 410 "*) fail "smoke observed a 410 response" ;;
esac
smoke_check "OK smoke no 410 statuses observed"
{
  echo "observed_statuses=$SMOKE_STATUSES"
  echo "smoke_check_count=$(grep -c '^OK smoke' "$SMOKE_FILE" || true)"
} >> "$SMOKE_FILE"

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
  echo "model_failure_session_id=$model_failure_session_id"
  echo "model_failure_submission_id=$model_failure_submission_id"
  echo "model_failure_message_id=$model_failure_retry_message_id"
  echo "model_failure_client_reply_id=$model_failure_retry_reply_id"
  echo "attempt2_trainee_message_id=$attempt2_trainee_message_id"
  echo "system_feedback_id=$feedback_id"
  echo "system_feedback_cited_turn_ids=$cited_ids_csv"
  echo "smoke_export_id=$export_id"
  echo "smoke_backup_run_id=$backup_run_id"
  echo "smoke_recording_id=$smoke_recording_id"
  echo "smoke_fusion_id=$smoke_fusion_id"
  echo "smoke_retry_recording_id=$retry_recording_id"
  echo
  echo "== sessions =="
  db_query "SELECT id || '|' || scenario_id || '|attempt=' || attempt_number || '|parent=' || COALESCE(parent_session_id::text, '-') || '|state=' || state FROM sessions WHERE id IN ($(uuid_literal "$attempt1_session_id"), $(uuid_literal "$attempt2_session_id"), $(uuid_literal "$failure_session_id"), $(uuid_literal "$model_failure_session_id")) ORDER BY attempt_number, created_at"
  echo
  echo "== message counts by session/role =="
  for entry in "attempt1:$attempt1_session_id" "attempt2:$attempt2_session_id" "failure:$failure_session_id" "model_failure:$model_failure_session_id"; do
    label="${entry%%:*}"
    sid="${entry#*:}"
    echo "[$label $sid]"
    db_query "SELECT author_role || '=' || count(*) FROM training_session_messages WHERE session_id = $(uuid_literal "$sid") GROUP BY author_role ORDER BY author_role"
  done
  echo
  echo "== message rows =="
  db_query "SELECT session_id || '|' || id || '|' || author_role || '|turn=' || COALESCE(scenario_turn_index::text, '-') || '|' || content FROM training_session_messages WHERE session_id IN ($(uuid_literal "$attempt1_session_id"), $(uuid_literal "$attempt2_session_id"), $(uuid_literal "$failure_session_id"), $(uuid_literal "$model_failure_session_id")) ORDER BY session_id, created_at, id"
  echo
  echo "== feedback rows =="
  db_query "SELECT session_id || '|' || id || '|' || author_role || '|cited=' || COALESCE(array_length(cited_turn_ids, 1), 0) || '|' || COALESCE(comments, '') FROM training_session_feedback WHERE session_id IN ($(uuid_literal "$attempt1_session_id"), $(uuid_literal "$attempt2_session_id"), $(uuid_literal "$failure_session_id"), $(uuid_literal "$model_failure_session_id")) ORDER BY created_at, id"
  echo
  echo "== journey events =="
  db_query "SELECT session_id || '|' || UPPER(TRIM(event_type)) || '=' || count(*) FROM training_journey_events WHERE session_id IN ($(uuid_literal "$attempt1_session_id"), $(uuid_literal "$attempt2_session_id"), $(uuid_literal "$failure_session_id"), $(uuid_literal "$model_failure_session_id")) GROUP BY session_id, UPPER(TRIM(event_type)) ORDER BY session_id, UPPER(TRIM(event_type))"
  echo
  echo "== generation provenance =="
  db_query "SELECT session_id || '|' || kind || '|' || COALESCE(model, '-') || '|attempts=' || attempts || '|msg=' || COALESCE(message_id::text, '-') || '|fb=' || COALESCE(feedback_id::text, '-') FROM training_generation_provenance WHERE session_id IN ($(uuid_literal "$attempt1_session_id"), $(uuid_literal "$attempt2_session_id"), $(uuid_literal "$failure_session_id"), $(uuid_literal "$model_failure_session_id")) ORDER BY session_id, kind, created_at, id"
  echo
  echo "== faculty feedback audit rows =="
  db_query "SELECT action || '|resource_id=' || resource_id || '|count=' || count(*) FROM audit_logs WHERE action = 'FACULTY_FEEDBACK_CREATED' AND resource_id = '${attempt2_session_id}' GROUP BY action, resource_id"
  echo
  echo "== smoke export =="
  db_query "SELECT id || '|' || workspace_id || '|' || status || '|' || format || '|' || array_to_string(data_types, ',') || '|' || content_type || '|sha_len=' || length(file_sha256) || '|size=' || file_size_bytes FROM data_exports WHERE id = $(uuid_literal "$export_id")"
  echo
  echo "== smoke backup =="
  db_query "SELECT id || '|' || workspace_id || '|' || status FROM backup_runs WHERE id = $(uuid_literal "$backup_run_id")"
  echo
  echo "== smoke multimodal recordings =="
  db_query "SELECT id || '|' || status || '|' || workspace_id || '|' || sha256 FROM audio_recordings WHERE id IN ($(uuid_literal "$smoke_recording_id"), $(uuid_literal "$retry_recording_id")) ORDER BY created_at, id"
  echo
  echo "== smoke multimodal transcriptions =="
  db_query "SELECT audio_recording_id || '|' || status || '|' || COALESCE(error_code, '-') || '|' || COALESCE(provider, '-') || '|' || COALESCE(model_name, '-') FROM transcriptions WHERE audio_recording_id IN ($(uuid_literal "$smoke_recording_id"), $(uuid_literal "$retry_recording_id")) ORDER BY created_at, id"
  echo
  echo "== smoke multimodal fusion =="
  db_query "SELECT id || '|' || audio_recording_id || '|' || jsonb_array_length(text_emotion->'emotions') || '|' || jsonb_array_length(fused_emotion->'emotions') FROM multimodal_fusion_results WHERE id = $(uuid_literal "$smoke_fusion_id") OR audio_recording_id = $(uuid_literal "$retry_recording_id") ORDER BY created_at, id"
} > "$DB_READBACK"

# Final aggregate assertions for the two journey sessions.
assert_db_eq "attempt1+attempt2 total messages" "8" "SELECT count(*) FROM training_session_messages WHERE session_id IN ($(uuid_literal "$attempt1_session_id"), $(uuid_literal "$attempt2_session_id"))"
assert_db_eq "attempt1+attempt2 journey event aggregate" "CLIENT_REPLY_SENT:5|FACULTY_FEEDBACK_CREATED:1|TRAINEE_MESSAGE_SENT:3|TRAINING_FEEDBACK_GENERATED:1|TRAINING_RETRY_CREATED:1|TRAINING_SESSION_CREATED:1" "SELECT string_agg(event_type || ':' || event_count, '|' ORDER BY event_type) FROM (SELECT UPPER(TRIM(event_type)) AS event_type, count(*)::text AS event_count FROM training_journey_events WHERE session_id IN ($(uuid_literal "$attempt1_session_id"), $(uuid_literal "$attempt2_session_id")) GROUP BY UPPER(TRIM(event_type))) grouped_events"
assert_db_eq "attempt1+attempt2 provenance aggregate" "client_reply:3|rubric:1" "SELECT string_agg(kind || ':' || kind_count, '|' ORDER BY kind) FROM (SELECT kind, count(*)::text AS kind_count FROM training_generation_provenance WHERE session_id IN ($(uuid_literal "$attempt1_session_id"), $(uuid_literal "$attempt2_session_id")) GROUP BY kind) grouped_provenance"
assert_db_eq "model failure session total messages" "3" "SELECT count(*) FROM training_session_messages WHERE session_id = $(uuid_literal "$model_failure_session_id")"

log "evidence complete: $OUT_DIR"
log "screenshots=$(find "$OUT_DIR/screenshots" -type f | wc -l | tr -d ' ')"
log "snapshots=$(find "$OUT_DIR/snapshots" -type f | wc -l | tr -d ' ')"
