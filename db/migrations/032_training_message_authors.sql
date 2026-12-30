-- ============================================================================
-- Migration 032: Training message authors and scripted client turn metadata
-- Description: Adds author_role (trainee|client, existing rows backfilled as
--              trainee), scenario_turn_index, and reply_rule_id to
--              training_session_messages, plus session/author ordering indexes.
--              Replaces coach_current so only trainee turns are served to the
--              coach pilot route; client rows stay out of the bounded turn
--              snapshot and its revision hash.
--
-- Dependencies: 017_training_session_messages.sql,
--               026_coach_pilot_schema.sql
-- ============================================================================

ALTER TABLE training_session_messages
    ADD COLUMN IF NOT EXISTS author_role VARCHAR NOT NULL DEFAULT 'trainee'
        CONSTRAINT training_session_messages_author_role_check
        CHECK (author_role IN ('trainee', 'client')),
    ADD COLUMN IF NOT EXISTS scenario_turn_index INTEGER,
    ADD COLUMN IF NOT EXISTS reply_rule_id TEXT;

-- Backfill any pre-existing nullable column values before enforcing NOT NULL.
UPDATE training_session_messages
   SET author_role = 'trainee'
 WHERE author_role IS NULL;

ALTER TABLE training_session_messages
    ALTER COLUMN author_role SET DEFAULT 'trainee';
ALTER TABLE training_session_messages
    ALTER COLUMN author_role SET NOT NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
          FROM pg_constraint
         WHERE conrelid = 'training_session_messages'::regclass
           AND conname = 'training_session_messages_author_role_check'
    ) THEN
        ALTER TABLE training_session_messages
            ADD CONSTRAINT training_session_messages_author_role_check
            CHECK (author_role IN ('trainee', 'client'));
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_training_session_messages_session_author_created
    ON training_session_messages (session_id, author_role, created_at, id);

CREATE INDEX IF NOT EXISTS idx_training_session_messages_session_turn
    ON training_session_messages (session_id, scenario_turn_index)
    WHERE scenario_turn_index IS NOT NULL;

DO $$
BEGIN
    IF to_regclass('coach_assignment') IS NOT NULL THEN
        EXECUTE $view$
            CREATE OR REPLACE VIEW coach_current AS
             SELECT a.*, m.turns,
                    sha256(convert_to(m.turns::text,'UTF8'))::text AS revision
               FROM coach_assignment a
               JOIN sessions s ON s.id=a.session_id AND s.therapist_id=a.trainee
               CROSS JOIN LATERAL (
                 SELECT jsonb_agg(jsonb_build_object('id',id,'text',content) ORDER BY created_at,id) turns
                   FROM (SELECT id,content,created_at FROM training_session_messages
                     WHERE session_id=s.id AND therapist_id=a.trainee AND author_role='trainee'
                     ORDER BY created_at,id LIMIT 32) bounded
               ) m
              WHERE NOT a.revoked AND a.expires>clock_timestamp() AND s.session_type='training'
                AND (s.context->>'practice'='true' OR s.context->>'synthetic'='true')
                AND jsonb_array_length(m.turns) BETWEEN 1 AND 31
        $view$;
    END IF;
END $$;
