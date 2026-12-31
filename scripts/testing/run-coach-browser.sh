#!/usr/bin/env bash
set -euo pipefail
umask 077
unset PGHOST PGPORT PGUSER PGSERVICE PGOPTIONS PGPASSWORD
export COACH_BROWSER_DB_SOCKET="${COACH_BROWSER_DB_SOCKET:-/var/run/postgresql}"
export COACH_BROWSER_DB_PORT="${COACH_BROWSER_DB_PORT:-5432}"
export AUTH0_CLIENT_ID="${AUTH0_CLIENT_ID-fixture}"
export AUTH0_CLIENT_SECRET="${AUTH0_CLIENT_SECRET-fixture}"
export AUTH0_MANAGEMENT_CLIENT_ID="${AUTH0_MANAGEMENT_CLIENT_ID-fixture}"
export AUTH0_MANAGEMENT_CLIENT_SECRET="${AUTH0_MANAGEMENT_CLIENT_SECRET-fixture}"
socket=$COACH_BROWSER_DB_SOCKET
port=$COACH_BROWSER_DB_PORT
owner=$(id -un)
dir=$(mktemp -d)
db=coach_browser_$(od -An -N6 -tu8 /dev/urandom | tr -d ' ')
admin=()
created=0
fixture=
model_double=
port_open() {
  (echo > "/dev/tcp/127.0.0.1/$1") 2>/dev/null
}
cleanup() {
  if [[ -n $fixture ]]; then kill "$fixture" 2>/dev/null || true; wait "$fixture" 2>/dev/null || true; fi
  if [[ -n $model_double ]]; then kill "$model_double" 2>/dev/null || true; wait "$model_double" 2>/dev/null || true; fi
  local failed=0
  if ((created)); then "${admin[@]}" dropdb -h "$socket" -p "$port" -- "$db" || failed=1; fi
  rm -rf -- "$dir"
  return "$failed"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
if ! createdb -h "$socket" -p "$port" -- "$db"; then
  admin=(sudo -n -u postgres)
  "${admin[@]}" createdb -h "$socket" -p "$port" -O "$owner" -- "$db"
fi
created=1
printf '%s\n' "$db" > "$dir/db"
psql -Xq -h "$socket" -p "$port" -d "$db" -v ON_ERROR_STOP=1 \
  -f db/migrations/001_create_initial_tables.sql -f db/migrations/002_add_auth_tables.sql \
  -f db/migrations/010_create_workspaces_table.sql -f db/migrations/011_add_workspace_id_to_users.sql \
  -f db/migrations/011_create_audit_logs_table.sql \
  -f db/migrations/017_training_session_messages.sql -f db/migrations/031_training_journey_sessions.sql \
  -f docs/production-ready/rehearsal.sql -f - <<'SQL'
INSERT INTO users(email,password_hash,role,is_active,workspace_id)
SELECT role || '@example.invalid','not-used','therapist',true,w.id
FROM unnest(ARRAY['trainee','faculty','trainee-role']) role
CROSS JOIN workspaces w WHERE w.slug='personal';
INSERT INTO auth_accounts(id,user_id,provider_id,provider)
SELECT sub,id,sub,'auth0' FROM (SELECT id,'auth0|fixture-' || split_part(email,'@',1) AS sub FROM users WHERE email LIKE '%@example.invalid') u;
INSERT INTO sessions(id,therapist_id,workspace_id,session_type,context,state)
SELECT '00000000-0000-4000-8000-000000000001',u.id,u.workspace_id,'training',
'{"practice":true,"synthetic":true,"difficultyLevel":1,"clientProfile":{"age":30,"name":"Fictional trainee exercise","gender":"unspecified","personalityType":"reserved","presentingProblem":"Practice reflective listening"}}','active'
FROM users u WHERE u.email='trainee@example.invalid';
INSERT INTO coach_assignment(session_id,tenant,trainee,faculty,opening,release,expires,revoked)
SELECT s.id,gen_random_uuid(),s.therapist_id,u.id,'I feel unheard.',repeat('0',64),now()+interval '10 minutes',false
FROM sessions s CROSS JOIN users u WHERE u.email='faculty@example.invalid' AND s.session_type='training';
SQL
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=localhost' \
  -addext 'subjectAltName=IP:127.0.0.1' -keyout "$dir/key" -out "$dir/cert" 2>"$dir/openssl.log" || { cat "$dir/openssl.log" >&2; exit 1; }
export FIXTURE_IDENTITY_PORT="${FIXTURE_IDENTITY_PORT-18734}"
# The app’s local coach endpoint uses port 18732.
FIXTURE_COACH_PORT=18732 node scripts/testing/coach-browser-fixture.cjs "$dir" &
fixture=$!
for ((i=0; i<100; i++)); do
  [[ -s $dir/tokens ]] && break
  kill -0 "$fixture"
  sleep 0.1
done
test -s "$dir/tokens"
model_port=
if ! port_open 18736; then
  model_port=18736
else
  for candidate in $(seq 18740 18799); do
    if ! port_open "$candidate"; then model_port=$candidate; break; fi
  done
fi
if [[ -z $model_port ]]; then
  printf 'Model double port 18736 is busy and no free port exists in 18740-18799\n' >&2
  exit 1
fi
node scripts/testing/training-model-double.mjs --port "$model_port" >"$dir/model-double.log" 2>&1 &
model_double=$!
ready=0
for ((i=0; i<100; i++)); do
  if ! kill -0 "$model_double" 2>/dev/null; then break; fi
  if curl -fsS "http://127.0.0.1:${model_port}/health" >/dev/null 2>&1; then ready=1; break; fi
  sleep 0.1
done
if (( ! ready )); then
  printf 'Model double failed to become healthy on 127.0.0.1:%s\n' "$model_port" >&2
  cat "$dir/model-double.log" >&2 || true
  exit 1
fi
export TRAINING_LLM_BASE_URL="http://127.0.0.1:${model_port}/v1"
export TRAINING_LLM_API_KEY="${TRAINING_LLM_API_KEY-fixture}"
export TRAINING_LLM_MODEL="${TRAINING_LLM_MODEL-training-double}"
node scripts/testing/coach-browser-cold.mjs "$dir"
cleanup
trap - EXIT
printf 'Disposable database and fixture removed: %s\n' "$db"
