DO $$
BEGIN
  -- Coach tables are provisioned only in explicitly enabled rehearsals.
  IF to_regclass('coach_result') IS NULL THEN
    RETURN;
  END IF;

  IF EXISTS (
    SELECT FROM pg_constraint
    WHERE conrelid = 'coach_result'::regclass
      AND conname IN ('coach_result_turn_id_fkey', 'coach_result_turn_cascade_upgrade_fk')
      AND confrelid = 'training_session_messages'::regclass
      AND confdeltype = 'c' AND convalidated
  ) THEN
    RETURN;
  END IF;

  PERFORM set_config('lock_timeout', '5s', true);
  ALTER TABLE coach_result
    ADD CONSTRAINT coach_result_turn_cascade_upgrade_fk
    FOREIGN KEY (turn_id) REFERENCES training_session_messages(id) ON DELETE CASCADE;
END $$;
