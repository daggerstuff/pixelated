-- ============================================================================
-- Migration 026: Coach pilot serving schema (allowlisted pilot cohort)
-- Description: Creates the coach assignment/result tables and the
--              coach_current view that the supervised-coaching route
--              (apps/web/src/pages/api/training/sessions/[sessionId]/coach.ts)
--              reads and writes. Powers the allowlisted pilot cohort stage
--              authorized by authorization-decision-2026-12-27 (window
--              2026-12-28 to 2027-01-25 UTC) on release
--              63ab84a9e065d666738860d590458749e224a37a2175b8d59cb65356258c21e3.
--
--              Mirrors docs/production-ready/rehearsal.sql, with IF NOT EXISTS
--              guards because the schema was applied to the production
--              database ahead of this migration on 2026-12-28.
--
--              coach_current restricts serving to synthetic training
--              sessions (s.context->>'synthetic'='true'), unrevoked,
--              unexpired assignments, and 1..31 bounded trainee turns; the
--              revision hash binds the snapshot the pinned listener saw.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS coach_assignment (
  session_id uuid PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  tenant uuid NOT NULL,
  trainee uuid NOT NULL,
  faculty uuid NOT NULL,
  opening text NOT NULL CHECK(length(opening) BETWEEN 1 AND 2000),
  release text NOT NULL CHECK(release ~ '^[a-f0-9]{64}$'),
  expires timestamptz NOT NULL,
  revoked boolean NOT NULL DEFAULT true,
  epoch uuid NOT NULL DEFAULT gen_random_uuid(),
  CHECK(trainee <> faculty)
);

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgname = 'rotate'
      AND tgrelid = 'coach_assignment'::regclass
  ) THEN
    CREATE OR REPLACE FUNCTION coach_rotate() RETURNS trigger LANGUAGE plpgsql AS $fn$
    BEGIN
      NEW.epoch := gen_random_uuid();
      RETURN NEW;
    END $fn$;
    CREATE TRIGGER rotate BEFORE UPDATE ON coach_assignment
      FOR EACH ROW EXECUTE FUNCTION coach_rotate();
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS coach_result (
  session_id uuid REFERENCES coach_assignment ON DELETE CASCADE,
  tenant uuid,
  epoch uuid,
  revision text,
  release text,
  ticket uuid NOT NULL,
  lease timestamptz NOT NULL,
  turn_id uuid REFERENCES training_session_messages(id) ON DELETE CASCADE,
  skill text CHECK(skill IN ('reflect','clarify')),
  CHECK((turn_id IS NULL) = (skill IS NULL)),
  PRIMARY KEY(session_id,tenant,epoch,revision,release)
);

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

-- Wire the training deletion ledger (migration 025) if present.
DO $$ BEGIN
  IF to_regprocedure('public.wire_training_deletion_scope()') IS NOT NULL THEN
    PERFORM public.wire_training_deletion_scope();
  END IF;
END $$;

COMMIT;
