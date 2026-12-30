#!/usr/bin/env bash
set -euo pipefail
umask 077
unset PGHOST PGPORT PGUSER PGSERVICE PGOPTIONS PGPASSWORD PGDATABASE
socket=/var/run/postgresql
port=5432
owner=$(id -un)
dir=$(mktemp -d)
suffix=$(od -An -N6 -tu8 /dev/urandom | tr -d ' ')
source_db=coach_backup_${suffix}
restore_db=coach_restore_${suffix}
fresh_db=coach_fresh_${suffix}
created=()
cleanup() {
  local database failed=0
  for database in "${created[@]}"; do
    sudo -n -u postgres dropdb -h "$socket" -p "$port" -- "$database" || failed=1
  done
  rm -rf -- "$dir"
  return "$failed"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
for database in "$source_db" "$restore_db" "$fresh_db"; do
  sudo -n -u postgres createdb -h "$socket" -p "$port" -O "$owner" -- "$database"
  created+=("$database")
done
sql() {
  local database=$1
  shift
  psql -XqAt -h "$socket" -p "$port" -d "$database" -v ON_ERROR_STOP=1 "$@"
}
turn=00000000-0000-4000-8000-000000000002
second_turn=00000000-0000-4000-8000-000000000003
sql "$source_db" \
  -f db/migrations/001_create_initial_tables.sql -f db/migrations/010_create_workspaces_table.sql \
  -f db/migrations/011_add_workspace_id_to_users.sql \
  -f db/migrations/017_training_session_messages.sql -f db/migrations/031_training_journey_sessions.sql \
  -f db/migrations/025_training_deletion_ledger.sql -f docs/production-ready/rehearsal.sql -v turn="$turn" -v second_turn="$second_turn" -f - <<'SQL'
INSERT INTO users(email,password_hash,role,is_active,workspace_id)
SELECT 'trainee@example.invalid','not-used','therapist',true,id FROM workspaces WHERE slug='personal';
INSERT INTO sessions(id,therapist_id,workspace_id,session_type,context,state)
SELECT gen_random_uuid(), id, workspace_id,'training','{"practice":true,"synthetic":true}','active' FROM users WHERE email='trainee@example.invalid';
INSERT INTO training_session_messages(id,session_id,therapist_id,content)
SELECT :'turn',id,therapist_id,'Fictional deletion exercise' FROM sessions;
INSERT INTO coach_assignment(session_id,tenant,trainee,faculty,opening,release,expires,revoked)
SELECT id,gen_random_uuid(),therapist_id,gen_random_uuid(),'Fictional opening',repeat('0',64),now()+interval '1 hour',false FROM sessions;
INSERT INTO coach_result(session_id,tenant,epoch,revision,release,ticket,lease,turn_id,skill)
SELECT session_id,tenant,epoch,revision,release,gen_random_uuid(),now(),:'turn','reflect' FROM coach_current;
INSERT INTO training_session_messages(id,session_id,therapist_id,content)
SELECT :'second_turn',id,therapist_id,'Second fictional deletion exercise' FROM sessions;
INSERT INTO coach_result(session_id,tenant,epoch,revision,release,ticket,lease,turn_id,skill)
SELECT session_id,tenant,epoch,revision,release,gen_random_uuid(),now(),:'second_turn','reflect' FROM coach_current;
SQL
counts() {
  sql "$1" -c 'SELECT (SELECT count(*) FROM training_session_messages), (SELECT count(*) FROM coach_result)'
}
reapply_deletion() {
  local database=$1 journal=$2 receipt=$3 high_water=$4 start=${5:-1} ids
  [[ -s "$journal" && -s "$receipt" ]] || return 1
  ids=$(awk -F '|' -v end="$high_water" -v start="$start" '
    function uuid(value) {
      return length(value) == 36 && value ~ /^[0-9a-f]+-[0-9a-f]+-[0-9a-f]+-[0-9a-f]+-[0-9a-f]+$/ &&
        substr(value,9,1) == "-" && substr(value,14,1) == "-" &&
        substr(value,19,1) == "-" && substr(value,24,1) == "-"
    }
    NF != 4 || $1 != start + NR - 1 || !uuid($2) || $3 != "training-turn" || !uuid($4) || seen[$4]++ {exit 1}
    {printf "%s%s", (NR == 1 ? "" : ","), $4}
    END {if (NR != end - start + 1) exit 1}
  ' "$journal") || return 1
  cmp -s -- "$journal" "$receipt" || return 1
  sql "$database" -v ids="{$ids}" -f - <<'SQL'
BEGIN;
DELETE FROM training_session_messages WHERE id = ANY(:'ids'::uuid[]);
SELECT NOT EXISTS (SELECT FROM training_session_messages WHERE id = ANY(:'ids'::uuid[]))
   AND NOT EXISTS (SELECT FROM coach_result WHERE turn_id = ANY(:'ids'::uuid[])) AS reconciled \gset
\if :reconciled
COMMIT;
\else
ROLLBACK;
\endif
\echo :reconciled
SQL
}
[[ $(counts "$source_db") == '2|2' ]]
sql "$source_db" -f - <<'SQL'
DO $$ BEGIN
  BEGIN
    DELETE FROM training_deletion_scope;
    RAISE EXCEPTION 'scope erased while messages still exist';
  EXCEPTION WHEN feature_not_supported THEN NULL;
  END;
  IF NOT EXISTS (SELECT FROM training_deletion_scope JOIN coach_assignment USING(session_id,tenant)) THEN
    RAISE EXCEPTION 'late assignment scope was not wired';
  END IF;
END $$;
SQL
pg_dump -Fc -h "$socket" -p "$port" -f "$dir/before.dump" -- "$source_db"
atomic_delete() {
  local target=$1 finish=$2
  sql "$source_db" -v target="$target" -v finish="$finish" -f - <<'SQL'
BEGIN;
DELETE FROM training_session_messages WHERE id=:'target';
:finish;
SQL
}
sql "$source_db" -f - <<'SQL'
DO $$ BEGIN
  BEGIN
    TRUNCATE public.training_session_messages CASCADE;
    RAISE EXCEPTION 'truncate bypassed deletion capture';
  EXCEPTION WHEN feature_not_supported THEN NULL;
  END;
END $$;
SQL
# Aborting before commit must leave neither half of the operation persisted.
atomic_delete "$turn" ROLLBACK
[[ $(counts "$source_db") == '2|2' ]]
[[ $(sql "$source_db" -c 'SELECT count(*) FROM training_deletion_ledger') == 0 ]]
receipt="$dir/source-commit-receipt"
high_water=0
for deleted_turn in "$turn" "$second_turn"; do
  sequence=$((high_water + 1))
  # Independent fixture witness: read the target scope before deletion, then
  # confirm the committed absence through a separate connection, not the outbox.
  row=$(sql "$source_db" -v target="$deleted_turn" -v marker="$sequence" -f - <<'SQL'
SELECT :'marker',a.tenant,'training-turn',m.id
FROM training_session_messages m JOIN coach_assignment a USING(session_id)
WHERE m.id=:'target';
SQL
  )
  [[ -n "$row" ]]
  atomic_delete "$deleted_turn" COMMIT
  [[ $(sql "$source_db" -v target="$deleted_turn" -f - <<'SQL'
SELECT NOT EXISTS (SELECT FROM training_session_messages WHERE id=:'target');
SQL
  ) == t ]]
  printf '%s\n' "$row" >> "$receipt"
  high_water=$sequence
  [[ $(sql "$source_db" -c 'SELECT count(*) FROM training_deletion_ledger') == "$high_water" ]]
  if [[ $sequence == 1 ]]; then
    pg_dump -Fc -h "$socket" -p "$port" -f "$dir/eligible.dump" -- "$source_db"
  fi
done
[[ $(counts "$source_db") == '0|0' ]]
sql "$source_db" -f - <<'SQL'
INSERT INTO sessions(therapist_id,workspace_id,session_type) SELECT id,workspace_id,'individual' FROM users;
DELETE FROM sessions WHERE session_type='individual';
SQL
[[ $(sql "$source_db" -c 'SELECT count(*) FROM training_deletion_ledger') == 2 ]]
sql "$source_db" -f db/migrations/025_training_deletion_ledger.rollback.sql -f db/migrations/025_training_deletion_ledger.sql
[[ $(sql "$source_db" -c 'SELECT marker FROM training_deletion_cursor') == 2 ]]

pg_restore --exit-on-error --no-owner --no-privileges -h "$socket" -p "$port" -d "$restore_db" "$dir/before.dump"
[[ $(counts "$restore_db") == '2|2' ]]
echo 'Pre-deletion restore resurrected two messages and two citing results.'

journal="$dir/post-backup-deletions"
sudo -n -u postgres psql -XqAt -h "$socket" -p "$port" -d "$source_db" \
  -v ON_ERROR_STOP=1 -v recorder="coach_record_$suffix" -v reader="coach_replay_$suffix" -f - > "$journal" <<'SQL'
BEGIN;
CREATE ROLE :"recorder" NOLOGIN;
CREATE ROLE :"reader" NOLOGIN;
GRANT INSERT ON public.training_deletion_ledger TO :"recorder";
GRANT SELECT ON public.training_deletion_ledger TO :"reader";
SET LOCAL ROLE :"recorder";
DO $$
DECLARE statement text;
BEGIN
  FOREACH statement IN ARRAY ARRAY['SELECT * FROM public.training_deletion_ledger',
     'UPDATE public.training_deletion_ledger SET marker=1', 'DELETE FROM public.training_deletion_ledger',
      'INSERT INTO public.training_backup_eligibility VALUES (''test'',0,now(),now()+interval ''1 hour'')',
     'UPDATE public.training_backup_eligibility SET snapshot_marker=0', 'DELETE FROM public.training_backup_eligibility',
     'UPDATE public.training_deletion_cursor SET oldest_required=1',
     'TRUNCATE public.training_deletion_ledger'] LOOP
    BEGIN
      EXECUTE statement;
      RAISE EXCEPTION 'recorder unexpectedly permitted: %', statement;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;
END $$;
SAVEPOINT append_control;
INSERT INTO public.training_deletion_ledger(marker,session_id,scope,target)
VALUES (3,gen_random_uuid(),'training-turn',gen_random_uuid());
ROLLBACK TO append_control;
RESET ROLE;
SET LOCAL ROLE :"reader";
DO $$
DECLARE statement text;
BEGIN
  FOREACH statement IN ARRAY ARRAY[
     'INSERT INTO public.training_deletion_ledger(marker,session_id,scope,target) VALUES (3,gen_random_uuid(),''training-turn'',gen_random_uuid())',
     'UPDATE public.training_deletion_ledger SET marker=1', 'DELETE FROM public.training_deletion_ledger',
      'INSERT INTO public.training_backup_eligibility VALUES (''test'',0,now(),now()+interval ''1 hour'')',
     'UPDATE public.training_backup_eligibility SET snapshot_marker=0', 'DELETE FROM public.training_backup_eligibility',
     'UPDATE public.training_deletion_cursor SET oldest_required=1',
     'TRUNCATE public.training_deletion_ledger'] LOOP
    BEGIN
      EXECUTE statement;
      RAISE EXCEPTION 'reader unexpectedly permitted: %', statement;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;
END $$;
SELECT marker,tenant,scope,target FROM public.training_deletion_ledger ORDER BY marker;
ROLLBACK;
SQL
sql "$restore_db" -c 'SELECT marker,tenant,scope,target FROM training_deletion_ledger ORDER BY marker' > "$dir/stale-restored-ledger"
[[ ! -s "$dir/stale-restored-ledger" ]]
sudo -n -u postgres psql -XqAt -h "$socket" -p "$port" -d "$source_db" \
  -v ON_ERROR_STOP=1 -v app="coach_app_$suffix" -f - > "$dir/null-tenant" <<'SQL'
BEGIN;
CREATE ROLE :"app" NOLOGIN;
GRANT DELETE ON public.training_session_messages TO :"app";
INSERT INTO training_session_messages(session_id,therapist_id,content)
SELECT id,therapist_id,'Fictional direct delete' FROM sessions;
SET LOCAL ROLE :"app";
DO $$
DECLARE statement text;
BEGIN
  FOREACH statement IN ARRAY ARRAY[
    'ALTER TABLE public.training_session_messages DISABLE TRIGGER capture_training_turn_deletion',
    'ALTER TABLE public.training_session_messages ADD COLUMN forbidden integer',
    'INSERT INTO public.training_deletion_ledger DEFAULT VALUES',
    'UPDATE public.training_deletion_ledger SET marker=1',
    'DELETE FROM public.training_deletion_ledger'] LOOP
    BEGIN
      EXECUTE statement;
      RAISE EXCEPTION 'application role unexpectedly permitted: %', statement;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;
END $$;
DELETE FROM public.training_session_messages;
RESET ROLE;
DO $$ BEGIN
  IF (SELECT count(*) FROM public.training_deletion_ledger WHERE marker=3 AND tenant IS NOT NULL) <> 1 THEN
    RAISE EXCEPTION 'application delete was not captured with tenant';
  END IF;
END $$;
INSERT INTO training_session_messages(session_id,therapist_id,content)
SELECT id,therapist_id,'Fictional session cascade' FROM sessions;
DELETE FROM sessions;
DO $$ BEGIN
  IF (SELECT count(*) FROM public.training_deletion_ledger WHERE marker=4 AND tenant = (SELECT tenant FROM public.training_deletion_ledger WHERE marker=3)) <> 1 THEN
    RAISE EXCEPTION 'session cascade missing ledger entry';
  END IF;
END $$;
INSERT INTO sessions(therapist_id,workspace_id,session_type) SELECT id,workspace_id,'training' FROM users LIMIT 1;
INSERT INTO training_session_messages(session_id,therapist_id,content)
SELECT id,therapist_id,'Fictional unassigned cascade' FROM sessions;
DELETE FROM sessions;
DO $$ BEGIN
  IF (SELECT count(*) FROM public.training_deletion_ledger WHERE marker=5 AND tenant IS NULL) <> 1 THEN
    RAISE EXCEPTION 'unassigned cascade missing unscoped ledger entry';
  END IF;
END $$;
SELECT marker,tenant,scope,target FROM public.training_deletion_ledger ORDER BY marker;
ROLLBACK;
SQL
head -n 1 "$journal" > "$dir/incomplete"
sed '2s/^2|/3|/' "$journal" > "$dir/gap"
sed '2s/|[^|]*|/|00000000-0000-4000-8000-000000000000|/' "$journal" > "$dir/wrong-tenant"
sed '2s/|training-turn|/|faculty-account|/' "$journal" > "$dir/wrong-scope"
sed '2s/[^|]*$/invalid/' "$journal" > "$dir/malformed"
sed "2s/$second_turn/$turn/" "$journal" > "$dir/duplicate"
# Simulate loss after source commit without changing the real outbox.
: > "$dir/committed-without-journal"
for control in missing incomplete gap wrong-tenant wrong-scope malformed duplicate committed-without-journal partial-watermark unavailable-evidence stale-restored-ledger null-tenant; do
  input="$dir/$control"
  witness=$receipt
  end=$high_water
  case "$control" in
    # Use an identical witness for this format control so equality alone cannot reject it.
    null-tenant) witness=$input; end=5 ;;
    partial-watermark) input="$dir/incomplete"; end=1 ;;
    unavailable-evidence) input=$journal; witness="$dir/unavailable-receipt" ;;
  esac
  status=0
  output=$(reapply_deletion "$restore_db" "$input" "$witness" "$end") || status=$?
  [[ $status != 0 && -z "$output" && $(counts "$restore_db") == '2|2' ]] || {
    echo "Restore control failed: $control" >&2
    exit 1
  }
  echo "Rejected $control (exit $status, no receipt); both messages and results retained."
done
[[ $(reapply_deletion "$restore_db" "$journal" "$receipt" "$high_water") == t ]]
[[ $(reapply_deletion "$restore_db" "$journal" "$receipt" "$high_water") == t ]]
[[ $(counts "$restore_db") == '0|0' ]]
sql "$source_db" -f - <<'SQL'
DO $$ BEGIN
  BEGIN
    PERFORM training_required_floor();
    RAISE EXCEPTION 'missing eligibility accepted';
  EXCEPTION WHEN feature_not_supported THEN NULL;
  END;
END $$;
INSERT INTO training_backup_eligibility VALUES
 ('expired', 0, now()-interval '2 hours', now()-interval '1 hour'),
 ('eligible', 1, now()-interval '1 hour', now()+interval '1 hour');
DO $$ BEGIN
  BEGIN
    DELETE FROM training_deletion_ledger WHERE marker=1;
    RAISE EXCEPTION 'stale lower floor accepted';
  EXCEPTION WHEN feature_not_supported THEN NULL;
  END;
  BEGIN
    INSERT INTO training_backup_eligibility VALUES ('future-marker', 3, now(), now()+interval '1 hour');
    PERFORM training_required_floor();
    RAISE EXCEPTION 'future marker accepted';
  EXCEPTION WHEN feature_not_supported THEN NULL;
  END;
  BEGIN
    DELETE FROM training_deletion_scope;
    RAISE EXCEPTION 'active scope erased';
  EXCEPTION WHEN feature_not_supported THEN NULL;
  END;
END $$;
UPDATE training_deletion_cursor SET oldest_required=training_required_floor();
DO $$ BEGIN
  BEGIN
    DELETE FROM training_deletion_ledger WHERE marker BETWEEN 1 AND 2;
    RAISE EXCEPTION 'protected history was purged';
  EXCEPTION WHEN feature_not_supported THEN NULL;
  END;
  IF (SELECT count(*) FROM training_deletion_ledger) <> 2 THEN
    RAISE EXCEPTION 'rejected purge was not atomic';
  END IF;
END $$;
DELETE FROM training_deletion_ledger WHERE marker < 2;
SQL
sql "$source_db" -c 'SELECT marker,tenant,scope,target FROM training_deletion_ledger ORDER BY marker' > "$dir/retained"
tail -n +2 "$receipt" > "$dir/retained-witness"
digest() {
  local result
  result=$(sha256sum < "$1") || return 1
  printf '%s\n' "${result%% *}"
}
source_policy() {
  sql "$source_db" -c "SELECT jsonb_build_array(c.marker,c.oldest_required,training_required_floor(),
    (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.backup_id) FROM training_backup_eligibility e))
    FROM training_deletion_cursor c WHERE singleton"
}
source_schema_digest() {
  # Exclude per-dump random psql restriction tokens, not schema or grants.
  pg_dump --schema-only -h "$socket" -p "$port" "$source_db" |
    sed '/^\\restrict /d; /^\\unrestrict /d' | sha256sum | cut -d' ' -f1
}
manifest_body() {
  local policy archive witness schema
  policy=$(source_policy) && archive=$(digest "$dir/eligible.dump") && witness=$(digest "$dir/retained-witness") || return 1
  schema=$(source_schema_digest) || return 1
  printf 'coach-restore-v3\neligible\n1\n%s\n%s\n%s\n%s\n%s\n' "$archive" "$witness" "$policy" "$1" "$schema"
}
admit_backup() {
  local database=$1 backup=$2 manifest=${3:-} pin=${4:-} snapshot start expected observed scope expires now
  [[ -f $manifest && ! -L $manifest && -r $manifest && $pin =~ ^[0-9a-f]{64}$ ]] || return 1
  observed=$(digest "$manifest") && [[ $observed == "$pin" ]] || return 1
  expires=$(sed -n '7p' "$manifest") && [[ $expires =~ ^[1-9][0-9]{9}$ ]] || return 1
  expected=$(manifest_body "$expires") && [[ $observed == "$(printf '%s\n' "$expected" | sha256sum | cut -d' ' -f1)" ]] || return 1
  [[ $backup == eligible ]] || return 1
  scope=$(sql "$database" -c 'SELECT NOT EXISTS (SELECT FROM training_session_messages m LEFT JOIN training_deletion_scope s USING(session_id) LEFT JOIN coach_assignment a USING(session_id) WHERE s.tenant IS NULL OR a.tenant IS DISTINCT FROM s.tenant)') || return 1
  [[ $scope == t ]] || return 1
  snapshot=$(sql "$database" -c 'SELECT marker FROM training_deletion_cursor') || return 1
  start=$(sql "$source_db" -v backup="$backup" -v snapshot="$snapshot" -f - <<'SQL'
SELECT e.snapshot_marker+1 FROM training_backup_eligibility e
WHERE e.backup_id=:'backup' AND e.snapshot_marker=:'snapshot'::bigint
  AND statement_timestamp() >= e.eligible_from AND statement_timestamp() < e.eligible_until
  AND e.snapshot_marker+1 >= training_required_floor()
  AND (SELECT oldest_required=training_required_floor() FROM training_deletion_cursor);
SQL
  ) || return 1
  now=$(date +%s) || return 1
  [[ -n $start && $expires -gt $now && $expires -le $((now + 900)) ]] || return 1
  reapply_deletion "$database" "$dir/retained" "$dir/retained-witness" 2 "$start"
}
manifest="$dir/trusted-manifest"
manifest_body "$(( $(date +%s) + 900 ))" > "$manifest"
chmod 400 "$manifest"
pin=$(digest "$manifest")
pg_restore --exit-on-error --no-owner --no-privileges -h "$socket" -p "$port" -d "$fresh_db" "$dir/before.dump"
status=0
admit_backup "$fresh_db" expired "$manifest" "$pin" > "$dir/admission" || status=$?
[[ $status == 1 && ! -s "$dir/admission" && $(counts "$fresh_db") == '2|2' ]]
echo 'Expired pre-pruning backup refused (exit 1, no receipt); restored rows unchanged.'
sql "$source_db" -c "UPDATE training_backup_eligibility SET eligible_until=now()+interval '1 hour' WHERE backup_id='expired'"
status=0
admit_backup "$fresh_db" expired "$manifest" "$pin" > "$dir/admission" || status=$?
[[ $status == 1 && ! -s "$dir/admission" && $(counts "$fresh_db") == '2|2' ]]
sql "$source_db" -c "UPDATE training_backup_eligibility SET eligible_until=(SELECT eligible_from FROM training_backup_eligibility WHERE backup_id='eligible') WHERE backup_id='expired'"
echo 'Reactivated pre-pruning backup also refused (exit 1, no receipt).'

sudo -n -u postgres dropdb -h "$socket" -p "$port" -- "$fresh_db"
sudo -n -u postgres createdb -h "$socket" -p "$port" -O "$owner" -- "$fresh_db"
pg_restore --exit-on-error --no-owner --no-privileges -h "$socket" -p "$port" -d "$fresh_db" "$dir/eligible.dump"
[[ $(counts "$fresh_db") == '1|1' ]]
refuse_admission() {
  local label=$1 status=0
  shift
  admit_backup "$fresh_db" eligible "$@" > "$dir/admission" || status=$?
  [[ $status == 1 && ! -s "$dir/admission" && $(counts "$fresh_db") == '1|1' ]]
  printf 'Traffic gate refused %s (exit 1, no receipt).\n' "$label"
}
refuse_admission missing "$dir/absent" "$pin"
refuse_admission non-regular "$dir" "$pin"
cp "$manifest" "$dir/unreadable"
chmod 000 "$dir/unreadable"
if [[ -r $dir/unreadable ]]; then
  echo 'Unreadable-file control requires an unprivileged runner.' >&2
  exit 1
fi
refuse_admission unreadable "$dir/unreadable" "$pin"
manifest_body "$(( $(date +%s) - 1 ))" > "$dir/stale"
refuse_admission stale-manifest "$dir/stale" "$(digest "$dir/stale")"
manifest_body "$(( $(date +%s) + 3600 ))" > "$dir/overlong"
refuse_admission overlong-manifest "$dir/overlong" "$(digest "$dir/overlong")"
sed '3s/^1$/0/' "$manifest" > "$dir/tampered"
refuse_admission wrong-digest "$dir/tampered" "$pin"
refuse_admission older-marker "$dir/tampered" "$(digest "$dir/tampered")"
sql "$fresh_db" -c "SELECT 'eligible|0|self-issued'" > "$dir/self-issued"
refuse_admission restored-db-issued "$dir/self-issued" "$pin"
sql "$source_db" -c "INSERT INTO training_backup_eligibility SELECT 'owner-policy-change',snapshot_marker,eligible_from,eligible_until FROM training_backup_eligibility WHERE backup_id='eligible'"
refuse_admission changed-source-policy "$manifest" "$pin"
sql "$source_db" -c "DELETE FROM training_backup_eligibility WHERE backup_id='owner-policy-change'"
sql "$source_db" -c 'GRANT SELECT ON training_deletion_ledger TO PUBLIC'
refuse_admission changed-source-acl "$manifest" "$pin"
sql "$source_db" -c 'REVOKE SELECT ON training_deletion_ledger FROM PUBLIC'
sql "$source_db" -c 'ALTER TABLE training_session_messages DISABLE TRIGGER capture_training_turn_deletion'
refuse_admission changed-source-trigger "$manifest" "$pin"
sql "$source_db" -c 'ALTER TABLE training_session_messages ENABLE ALWAYS TRIGGER capture_training_turn_deletion'
sql "$source_db" -c 'ALTER FUNCTION capture_training_turn_deletion() SECURITY INVOKER'
refuse_admission changed-source-function "$manifest" "$pin"
sql "$source_db" -c 'ALTER FUNCTION capture_training_turn_deletion() SECURITY DEFINER'
sql "$fresh_db" -c 'ALTER TABLE training_deletion_scope DISABLE TRIGGER protect_training_deletion_scope; DELETE FROM training_deletion_scope'
refuse_admission missing-scope "$manifest" "$pin"
sql "$fresh_db" -c 'SELECT wire_training_deletion_scope(); ALTER TABLE training_deletion_scope ENABLE TRIGGER protect_training_deletion_scope'
sql "$fresh_db" -c "INSERT INTO training_backup_eligibility VALUES ('self-issued',0,now(),now()+interval '1 hour')"
[[ $(admit_backup "$fresh_db" eligible "$manifest" "$pin") == t && $(counts "$fresh_db") == '0|0' ]]
echo 'Traffic gate verified external evidence and ignored contradictory restored eligibility rows.'
sql "$fresh_db" -c "INSERT INTO training_deletion_scope VALUES (gen_random_uuid(),gen_random_uuid())"
[[ $(sql "$fresh_db" -c 'WITH removed AS (DELETE FROM training_deletion_scope s WHERE NOT EXISTS (SELECT FROM sessions WHERE id=s.session_id) RETURNING 1) SELECT count(*) FROM removed') == 1 ]]
echo 'Fresh eligible backup admitted; retained marker removed its remaining message and result.'
echo 'Complete journal removed both messages and both results; repeat replay changed nothing.'

sql "$restore_db" -f db/migrations/002_add_auth_tables.sql -f - <<'SQL'
DO $$
DECLARE
  target uuid;
  other_trainee uuid := gen_random_uuid();
  faculty_user uuid := gen_random_uuid();
  new_faculty uuid := gen_random_uuid();
  target_session uuid;
  other_session uuid := gen_random_uuid();
  target_turn uuid := gen_random_uuid();
  other_turn uuid := gen_random_uuid();
BEGIN
  SELECT id INTO STRICT target FROM users WHERE email='trainee@example.invalid';
  SELECT id INTO STRICT target_session FROM sessions WHERE therapist_id=target;
  INSERT INTO users(id,email,password_hash,role,is_active,workspace_id)
    SELECT id,email,password_hash,role,is_active,(SELECT w.id FROM workspaces w WHERE w.slug='personal')
    FROM (VALUES
      (other_trainee,'other@example.invalid','not-used','therapist',true),
      (faculty_user,'faculty@example.invalid','not-used','therapist',true),
      (new_faculty,'replacement@example.invalid','not-used','therapist',true)
    ) AS seed(id,email,password_hash,role,is_active);
  INSERT INTO sessions(id,therapist_id,workspace_id,session_type,context)
    SELECT other_session,other_trainee,u.workspace_id,'training','{"practice":true,"synthetic":true}' FROM users u WHERE u.id=other_trainee;
  UPDATE coach_assignment SET faculty=faculty_user WHERE session_id=target_session;
  INSERT INTO coach_assignment(session_id,tenant,trainee,faculty,opening,release,expires,revoked)
    VALUES(other_session,gen_random_uuid(),other_trainee,faculty_user,'Fictional opening',repeat('0',64),now()+interval '1 hour',false);
  INSERT INTO training_session_messages(id,session_id,therapist_id,content) VALUES
    (target_turn,target_session,target,'Fictional target turn'),
    (other_turn,other_session,other_trainee,'Fictional unrelated turn');
  INSERT INTO coach_result(session_id,tenant,epoch,revision,release,ticket,lease,turn_id,skill)
    SELECT c.session_id,c.tenant,c.epoch,c.revision,c.release,gen_random_uuid(),now(),m.id,'reflect'
      FROM coach_current c JOIN training_session_messages m USING(session_id);
  IF (SELECT count(*) FROM coach_current JOIN coach_result USING(session_id,tenant,epoch,revision,release)) <> 2 THEN
    RAISE EXCEPTION 'missing participant erasure fixtures';
  END IF;
  BEGIN
    DELETE FROM users WHERE id=target;
    RAISE EXCEPTION 'account-only deletion unexpectedly succeeded';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
  DELETE FROM coach_assignment WHERE session_id=target_session;
  DELETE FROM sessions WHERE therapist_id=target AND session_type='training' AND (context->>'practice'='true' OR context->>'synthetic'='true');
  IF NOT EXISTS (SELECT FROM training_deletion_ledger l JOIN training_deletion_scope s USING(session_id,tenant)
    WHERE l.session_id=target_session AND l.target=target_turn) THEN
    RAISE EXCEPTION 'session cascade lost tenant after assignment deletion';
  END IF;
  BEGIN
    DELETE FROM training_deletion_scope WHERE session_id=target_session;
    RAISE EXCEPTION 'scope erased before its replay references';
  EXCEPTION WHEN feature_not_supported THEN NULL;
  END;
  -- Simulate retiring all earlier restore points in this disposable database.
  DELETE FROM training_backup_eligibility;
  INSERT INTO training_backup_eligibility
    SELECT 'after-erasure',marker,now()-interval '1 minute',now()+interval '1 hour'
      FROM training_deletion_cursor WHERE singleton;
  UPDATE training_deletion_cursor SET oldest_required=training_required_floor() WHERE singleton;
  DELETE FROM training_deletion_ledger WHERE session_id=target_session;
  DELETE FROM training_deletion_scope WHERE session_id=target_session;
  IF EXISTS (SELECT FROM training_deletion_scope WHERE session_id=target_session)
    OR EXISTS (SELECT FROM training_deletion_ledger WHERE session_id=target_session)
    OR NOT EXISTS (SELECT FROM training_deletion_scope WHERE session_id=other_session) THEN
    RAISE EXCEPTION 'scope cleanup failed or affected an unrelated session';
  END IF;
  DELETE FROM users WHERE id=target;
  IF EXISTS(SELECT FROM users WHERE id=target)
    OR EXISTS(SELECT FROM sessions WHERE therapist_id=target)
    OR EXISTS(SELECT FROM training_session_messages WHERE session_id=target_session OR therapist_id=target)
    OR EXISTS(SELECT FROM coach_assignment WHERE session_id=target_session OR trainee=target)
    OR EXISTS(SELECT FROM coach_result WHERE session_id=target_session OR turn_id=target_turn)
    OR NOT EXISTS(SELECT FROM users u JOIN sessions s ON s.therapist_id=u.id
        JOIN training_session_messages m ON m.session_id=s.id
        JOIN coach_current c ON c.session_id=s.id
        JOIN coach_result r ON (r.session_id,r.tenant,r.epoch,r.revision,r.release) =
            (c.session_id,c.tenant,c.epoch,c.revision,c.release)
        WHERE u.id=other_trainee AND s.id=other_session AND m.id=other_turn AND r.turn_id=other_turn) THEN
    RAISE EXCEPTION 'participant erasure or unrelated control failed';
  END IF;

  UPDATE coach_assignment SET faculty=new_faculty WHERE session_id=other_session AND faculty=faculty_user;
  DELETE FROM users WHERE id=faculty_user;
  IF EXISTS(SELECT FROM users WHERE id=faculty_user)
    OR EXISTS(SELECT FROM coach_assignment WHERE faculty=faculty_user)
    OR EXISTS(SELECT FROM coach_current JOIN coach_result USING(session_id,tenant,epoch,revision,release))
    OR NOT EXISTS(SELECT FROM training_session_messages WHERE id=other_turn)
    OR NOT EXISTS(SELECT FROM coach_result WHERE turn_id=other_turn) THEN
    RAISE EXCEPTION 'faculty reassignment erasure boundary failed';
  END IF;
END $$;
SQL
echo 'Trainee account and training rows erased; unrelated rows preserved. Faculty reassignment removed old access without deleting trainee records.'
cleanup
trap - EXIT
echo 'Disposable databases and dump removed.'
