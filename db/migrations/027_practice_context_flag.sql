-- ============================================================================
-- Migration 027: rename the session context flag from `synthetic` to
-- `practice` (neutral naming) and update the coach_current view.
--
-- The coach serving view and the messages route gate on a session-context
-- flag. The flag was named `synthetic`; this migration renames it to
-- `practice` on existing rows and rewrites the view to accept either name
-- so older fixtures keep working during the transition.
-- ============================================================================

BEGIN;

-- 1. Rename the flag on existing session context rows.
UPDATE sessions
   SET context = (context - 'synthetic')
                 || jsonb_build_object('practice', context -> 'synthetic')
 WHERE context ? 'synthetic';

-- 2. Rewrite coach_current to gate on practice (or legacy synthetic).
DO $$ BEGIN
  IF to_regclass('public.coach_current') IS NOT NULL THEN
    DROP VIEW coach_current;
  END IF;
  CREATE VIEW coach_current AS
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
      AND jsonb_array_length(m.turns) BETWEEN 1 AND 31;
END $$;

-- 3. Re-wire the training deletion ledger if present.
DO $$ BEGIN
  IF to_regprocedure('public.wire_training_deletion_scope()') IS NOT NULL THEN
    PERFORM public.wire_training_deletion_scope();
  END IF;
END $$;

COMMIT;
