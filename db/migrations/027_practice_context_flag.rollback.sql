-- Rollback migration 027: restore the synthetic flag and the old view.
BEGIN;
UPDATE sessions
   SET context = (context - 'practice')
                 || jsonb_build_object('synthetic', context -> 'practice')
 WHERE context ? 'practice';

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
      AND s.context->>'synthetic'='true'
      AND jsonb_array_length(m.turns) BETWEEN 1 AND 31;
END $$;
COMMIT;
