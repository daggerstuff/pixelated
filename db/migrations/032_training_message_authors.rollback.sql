-- ============================================================================
-- Rollback for Migration 032: Training message authors and scripted turn metadata
-- Restores the migration 027 coach_current view before dropping the columns it
-- no longer depends on, then removes the indexes and author_role constraint.
-- ============================================================================

DO $$
BEGIN
    IF to_regclass('coach_current') IS NOT NULL THEN
        EXECUTE $view$
            CREATE OR REPLACE VIEW coach_current AS
             SELECT a.*, m.turns,
                    sha256(convert_to(m.turns::text,'UTF8'))::text AS revision
               FROM coach_assignment a
               JOIN sessions s ON s.id=a.session_id AND s.therapist_id=a.trainee
               CROSS JOIN LATERAL (
                 SELECT jsonb_agg(jsonb_build_object('id',id,'text',content) ORDER BY created_at,id) turns
                   FROM (SELECT id,content,created_at FROM training_session_messages
                     WHERE session_id=s.id AND therapist_id=a.trainee
                     ORDER BY created_at,id LIMIT 32) bounded
               ) m
              WHERE NOT a.revoked AND a.expires>clock_timestamp() AND s.session_type='training'
                AND (s.context->>'practice'='true' OR s.context->>'synthetic'='true')
                AND jsonb_array_length(m.turns) BETWEEN 1 AND 31
        $view$;
    END IF;
END $$;

DROP INDEX IF EXISTS idx_training_session_messages_session_turn;
DROP INDEX IF EXISTS idx_training_session_messages_session_author_created;

ALTER TABLE training_session_messages
    DROP CONSTRAINT IF EXISTS training_session_messages_author_role_check;

ALTER TABLE training_session_messages
    DROP COLUMN IF EXISTS reply_rule_id,
    DROP COLUMN IF EXISTS scenario_turn_index,
    DROP COLUMN IF EXISTS author_role;
