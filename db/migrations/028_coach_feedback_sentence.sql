-- ============================================================================
-- Migration 028: coach feedback sentence
--
-- The v34 coach output is {turn, skill, feedback}: a short coaching sentence
-- the trainee reads, validated by the listener (structural + clinical-advice
-- guard). Store it alongside the skill and cited turn.
-- ============================================================================

BEGIN;

ALTER TABLE coach_result ADD COLUMN IF NOT EXISTS feedback text;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'coach_result_feedback_length'
      AND conrelid = 'coach_result'::regclass
  ) THEN
    ALTER TABLE coach_result
      ADD CONSTRAINT coach_result_feedback_length
      CHECK (feedback IS NULL OR length(feedback) BETWEEN 1 AND 400);
  END IF;
END $$;

COMMIT;
