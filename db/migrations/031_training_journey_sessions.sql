-- ============================================================================
-- Migration 031: Training journey session scoping and attempt chains
-- Description: Adds workspace scoping and attempt-chain metadata to sessions.
--              Existing sessions are backfilled from users.workspace_id via
--              therapist_id before workspace_id becomes NOT NULL. The attempt
--              chain trigger keeps attempt_number consistent and requires each
--              attempt to share the root's trainee, workspace, scenario, and
--              scenario version. Existing practice/synthetic flag string values are
--              normalized to JSON boolean true (and new writes are normalized)
--              so JS strict checks and SQL text checks agree.
--
-- Dependencies: 001_create_initial_tables.sql, 010_create_workspaces_table.sql,
--               011_add_workspace_id_to_users.sql, 017_training_session_messages.sql
-- ============================================================================

ALTER TABLE sessions
    ADD COLUMN IF NOT EXISTS workspace_id UUID REFERENCES workspaces(id),
    ADD COLUMN IF NOT EXISTS scenario_id TEXT,
    ADD COLUMN IF NOT EXISTS scenario_version TEXT,
    ADD COLUMN IF NOT EXISTS attempt_number INTEGER NOT NULL DEFAULT 1,
    ADD COLUMN IF NOT EXISTS parent_session_id UUID REFERENCES sessions(id);

-- Keep the foreign keys present if a column already existed without one.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
          FROM pg_constraint
         WHERE conrelid = 'sessions'::regclass
           AND conname = 'sessions_workspace_id_fkey'
    ) THEN
        ALTER TABLE sessions
            ADD CONSTRAINT sessions_workspace_id_fkey
            FOREIGN KEY (workspace_id) REFERENCES workspaces(id);
    END IF;

    IF NOT EXISTS (
        SELECT 1
          FROM pg_constraint
         WHERE conrelid = 'sessions'::regclass
           AND conname = 'sessions_parent_session_id_fkey'
    ) THEN
        ALTER TABLE sessions
            ADD CONSTRAINT sessions_parent_session_id_fkey
            FOREIGN KEY (parent_session_id) REFERENCES sessions(id);
    END IF;
END $$;

-- Normalize attempt metadata before enforcing NOT NULL and the check.
UPDATE sessions
   SET attempt_number = 1
 WHERE attempt_number IS NULL;

ALTER TABLE sessions
    ALTER COLUMN attempt_number SET DEFAULT 1;
ALTER TABLE sessions
    ALTER COLUMN attempt_number SET NOT NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
          FROM pg_constraint
         WHERE conrelid = 'sessions'::regclass
           AND conname = 'sessions_attempt_number_check'
    ) THEN
        ALTER TABLE sessions
            ADD CONSTRAINT sessions_attempt_number_check
            CHECK (attempt_number >= 1);
    END IF;
END $$;

-- Backfill workspace_id from the therapist's workspace for legacy rows.
UPDATE sessions AS s
   SET workspace_id = u.workspace_id
  FROM users AS u
 WHERE s.workspace_id IS NULL
   AND u.id = s.therapist_id;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM sessions WHERE workspace_id IS NULL) THEN
        RAISE EXCEPTION
            'sessions.workspace_id could not be backfilled from users.workspace_id';
    END IF;
END $$;

ALTER TABLE sessions
    ALTER COLUMN workspace_id SET NOT NULL;

CREATE INDEX IF NOT EXISTS idx_sessions_workspace_id
    ON sessions (workspace_id);

CREATE INDEX IF NOT EXISTS idx_sessions_therapist_id
    ON sessions (therapist_id);

CREATE INDEX IF NOT EXISTS idx_sessions_scenario_id
    ON sessions (scenario_id);

-- A bootstrap schema or older deployment may already have a non-unique index
-- with this name; CREATE UNIQUE INDEX IF NOT EXISTS would silently keep it.
DO $$
DECLARE
    existing record;
BEGIN
    SELECT i.indrelid,
           i.indisunique,
           pg_get_expr(i.indpred, i.indrelid) AS predicate
      INTO existing
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_index i ON i.indexrelid = c.oid
     WHERE n.nspname = current_schema()
       AND c.relname = 'idx_sessions_parent_session_id'
     LIMIT 1;

    IF FOUND AND (
        existing.indrelid <> 'sessions'::regclass
        OR NOT existing.indisunique
        OR existing.predicate IS DISTINCT FROM '(parent_session_id IS NOT NULL)'
    ) THEN
        DROP INDEX IF EXISTS idx_sessions_parent_session_id;
    END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_parent_session_id
    ON sessions (parent_session_id)
    WHERE parent_session_id IS NOT NULL;

-- JS wrote the practice flag as either a JSON boolean or the string "true"
-- (and legacy rows use `synthetic`). Normalize both keys on existing rows so
-- JS strict equality and SQL text comparisons agree.
UPDATE sessions
   SET context = jsonb_set(
       context,
       ARRAY[flag.key],
       to_jsonb(lower(btrim(context->>flag.key)) = 'true'),
       false
   )
  FROM (VALUES ('practice'), ('synthetic')) AS flag(key)
 WHERE context IS NOT NULL
   AND jsonb_typeof(context) = 'object'
   AND context ? flag.key
   AND jsonb_typeof(context->flag.key) = 'string'
   AND lower(btrim(context->>flag.key)) IN ('true', 'false');

-- Keep new writes in the canonical JSON boolean form as well.
CREATE OR REPLACE FUNCTION normalize_sessions_synthetic()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    flag_key TEXT;
BEGIN
    IF NEW.context IS NOT NULL
       AND jsonb_typeof(NEW.context) = 'object'
    THEN
        FOREACH flag_key IN ARRAY ARRAY['practice', 'synthetic'] LOOP
            IF NEW.context ? flag_key
               AND jsonb_typeof(NEW.context->flag_key) = 'string'
               AND lower(btrim(NEW.context->>flag_key)) IN ('true', 'false')
            THEN
                NEW.context := jsonb_set(
                    NEW.context,
                    ARRAY[flag_key],
                    to_jsonb(lower(btrim(NEW.context->>flag_key)) = 'true'),
                    false
                );
            END IF;
        END LOOP;
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS normalize_sessions_synthetic ON sessions;
CREATE TRIGGER normalize_sessions_synthetic
    BEFORE INSERT OR UPDATE ON sessions
    FOR EACH ROW
    EXECUTE FUNCTION normalize_sessions_synthetic();

CREATE OR REPLACE FUNCTION enforce_sessions_attempt_chain()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    parent_session sessions%ROWTYPE;
    root_session sessions%ROWTYPE;
BEGIN
    IF TG_OP = 'UPDATE'
       AND EXISTS (SELECT 1 FROM sessions WHERE parent_session_id = NEW.id)
       AND (
           OLD.therapist_id IS DISTINCT FROM NEW.therapist_id
           OR OLD.workspace_id IS DISTINCT FROM NEW.workspace_id
           OR OLD.scenario_id IS DISTINCT FROM NEW.scenario_id
           OR OLD.scenario_version IS DISTINCT FROM NEW.scenario_version
           OR OLD.attempt_number IS DISTINCT FROM NEW.attempt_number
           OR OLD.parent_session_id IS DISTINCT FROM NEW.parent_session_id
       )
    THEN
        RAISE EXCEPTION
            'cannot change attempt chain fields for session % with child attempts',
            NEW.id
            USING ERRCODE = '23514';
    END IF;

    IF NEW.attempt_number IS NULL OR NEW.attempt_number < 1 THEN
        RAISE EXCEPTION 'attempt_number must be at least 1'
            USING ERRCODE = '23514';
    END IF;

    IF NEW.parent_session_id IS NULL THEN
        IF NEW.attempt_number <> 1 THEN
            RAISE EXCEPTION 'root session % must have attempt_number 1', NEW.id
                USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
    END IF;

    IF NEW.parent_session_id = NEW.id THEN
        RAISE EXCEPTION 'session % cannot be its own parent', NEW.id
            USING ERRCODE = '23514';
    END IF;

    SELECT * INTO parent_session
      FROM sessions
     WHERE id = NEW.parent_session_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'parent session % does not exist', NEW.parent_session_id
            USING ERRCODE = '23503';
    END IF;

    IF NEW.attempt_number <> parent_session.attempt_number + 1 THEN
        RAISE EXCEPTION
            'attempt_number % must equal parent attempt_number % + 1',
            NEW.attempt_number, parent_session.attempt_number
            USING ERRCODE = '23514';
    END IF;

    IF EXISTS (
        WITH RECURSIVE ancestors AS (
            SELECT s.id, s.parent_session_id, 0 AS depth
              FROM sessions s
             WHERE s.id = NEW.parent_session_id
            UNION ALL
            SELECT s.id, s.parent_session_id, a.depth + 1
              FROM sessions s
              JOIN ancestors a ON s.id = a.parent_session_id
             WHERE a.depth < 1000
        )
        SELECT 1 FROM ancestors WHERE id = NEW.id
    ) THEN
        RAISE EXCEPTION 'attempt chain for session % contains a cycle', NEW.id
            USING ERRCODE = '23514';
    END IF;

    WITH RECURSIVE ancestors AS (
        SELECT p.id, p.parent_session_id, 0 AS depth
          FROM sessions p
         WHERE p.id = NEW.parent_session_id
        UNION ALL
        SELECT p.id, p.parent_session_id, a.depth + 1
          FROM sessions p
          JOIN ancestors a ON p.id = a.parent_session_id
         WHERE a.depth < 1000
    )
    SELECT s.* INTO root_session
      FROM sessions s
      JOIN ancestors a ON a.id = s.id
     ORDER BY a.depth DESC
     LIMIT 1;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'root session for % could not be resolved', NEW.id
            USING ERRCODE = '23514';
    END IF;

    IF root_session.therapist_id IS DISTINCT FROM NEW.therapist_id THEN
        RAISE EXCEPTION 'attempt % must keep root trainee %', NEW.id,
            root_session.therapist_id
            USING ERRCODE = '23514';
    END IF;

    IF root_session.workspace_id IS DISTINCT FROM NEW.workspace_id THEN
        RAISE EXCEPTION 'attempt % must keep root workspace %', NEW.id,
            root_session.workspace_id
            USING ERRCODE = '23514';
    END IF;

    IF root_session.scenario_id IS DISTINCT FROM NEW.scenario_id THEN
        RAISE EXCEPTION 'attempt % must keep root scenario %', NEW.id,
            root_session.scenario_id
            USING ERRCODE = '23514';
    END IF;

    IF root_session.scenario_version IS DISTINCT FROM NEW.scenario_version THEN
        RAISE EXCEPTION 'attempt % must keep root scenario version %', NEW.id,
            root_session.scenario_version
            USING ERRCODE = '23514';
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS enforce_sessions_attempt_chain ON sessions;
CREATE TRIGGER enforce_sessions_attempt_chain
    BEFORE INSERT OR UPDATE ON sessions
    FOR EACH ROW
    EXECUTE FUNCTION enforce_sessions_attempt_chain();
