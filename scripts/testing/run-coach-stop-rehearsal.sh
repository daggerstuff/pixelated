#!/usr/bin/env bash
set -euo pipefail
umask 077
unset PGHOST PGPORT PGUSER PGSERVICE PGOPTIONS PGPASSWORD PGDATABASE
: "${COACH_RELEASE:?COACH_RELEASE must be the pinned 64-hex release}"
[[ $COACH_RELEASE =~ ^[a-f0-9]{64}$ ]] || { echo 'COACH_RELEASE must be 64 lowercase hex' >&2; exit 1; }
: "${COACH_OPENING:?COACH_OPENING must match the reviewed opening}"
: "${COACH_REVIEWED_TRAINEE_TEXT:?COACH_REVIEWED_TRAINEE_TEXT must match the reviewed trainee turn}"
export COACH_RELEASE COACH_OPENING COACH_REVIEWED_TRAINEE_TEXT
socket=/var/run/postgresql
port=5432
owner=$(id -un)
dir=$(mktemp -d)
db=coach_browser_$(od -An -N6 -tu8 /dev/urandom | tr -d ' ')
admin=()
created=0
cleanup() {
  local failed=0
  if ((created)); then "${admin[@]}" dropdb -h "$socket" -p "$port" -- "$db" || failed=1; fi
  rm -rf -- "$dir"
  return "$failed"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
if ! createdb -h "$socket" -p "$port" -- "$db" >/dev/null 2>&1; then
  admin=(sudo -n -u postgres)
  "${admin[@]}" createdb -h "$socket" -p "$port" -O "$owner" -- "$db"
else
  admin=()
fi
created=1
printf '%s\n' "$db" > "$dir/db"
psql -Xq -h "$socket" -p "$port" -d "$db" -v ON_ERROR_STOP=1 \
  -v coach_release="$COACH_RELEASE" -v coach_opening="$COACH_OPENING" \
  -f db/migrations/001_create_initial_tables.sql -f db/migrations/002_add_auth_tables.sql \
  -f db/migrations/010_create_workspaces_table.sql -f db/migrations/011_add_workspace_id_to_users.sql \
  -f db/migrations/017_training_session_messages.sql -f db/migrations/031_training_journey_sessions.sql \
  -f docs/production-ready/rehearsal.sql -f - <<'SQL'
INSERT INTO users(email,password_hash,role,is_active,workspace_id)
SELECT role || '@example.invalid','not-used','therapist',true,w.id
FROM unnest(ARRAY['trainee','faculty','unrelated']) role
CROSS JOIN workspaces w WHERE w.slug='personal';
INSERT INTO auth_accounts(id,user_id,provider_id,provider)
SELECT sub,id,sub,'auth0' FROM (SELECT id,'auth0|fixture-' || split_part(email,'@',1) AS sub FROM users WHERE email LIKE '%@example.invalid') u;
INSERT INTO sessions(id,therapist_id,workspace_id,session_type,context,state)
SELECT ids.id, t.id,t.workspace_id,'training',
'{"practice":true,"synthetic":true,"difficultyLevel":1,"clientProfile":{"age":30,"name":"Fictional trainee exercise","gender":"unspecified","personalityType":"reserved","presentingProblem":"Practice reflective listening"}}','active'
FROM users t CROSS JOIN (VALUES
  ('00000000-0000-4000-8000-000000000001'::uuid),
  ('00000000-0000-4000-8000-000000000002'::uuid)
) AS ids(id) WHERE t.email='trainee@example.invalid';
INSERT INTO coach_assignment(session_id,tenant,trainee,faculty,opening,release,expires,revoked)
SELECT s.id,gen_random_uuid(),s.therapist_id,u.id,:'coach_opening',:'coach_release',now()+interval '30 minutes',false
FROM sessions s CROSS JOIN users u WHERE u.email='faculty@example.invalid' AND s.session_type='training';
SQL
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=localhost' \
  -addext 'subjectAltName=IP:127.0.0.1' -keyout "$dir/key" -out "$dir/cert" 2>"$dir/openssl.log" || { cat "$dir/openssl.log" >&2; exit 1; }
redis-cli --scan --pattern 'identity:sub:*fixture-*' | while read -r key; do redis-cli del -- "$key" >/dev/null; done
if [[ -n ${RECEIPT:-} ]]; then
  node scripts/testing/coach-stop-rehearsal.mjs "$dir" "$RECEIPT"
else
  node scripts/testing/coach-stop-rehearsal.mjs "$dir"
fi
cleanup
trap - EXIT
printf 'Disposable database removed: %s\n' "$db"
