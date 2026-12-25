BEGIN;
SET LOCAL lock_timeout = '5s';
DROP TRIGGER capture_training_turn_deletion ON public.training_session_messages;
DROP TRIGGER reject_training_message_truncate ON public.training_session_messages;
DROP FUNCTION public.capture_training_turn_deletion();
DO $$ BEGIN
  IF pg_catalog.to_regclass('public.coach_assignment') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS remember_training_deletion_scope ON public.coach_assignment;
  END IF;
END $$;
DROP FUNCTION public.wire_training_deletion_scope();
DROP FUNCTION public.remember_training_deletion_scope();
-- Preserve deletion history; removing capture must not destroy replay evidence.
COMMIT;
