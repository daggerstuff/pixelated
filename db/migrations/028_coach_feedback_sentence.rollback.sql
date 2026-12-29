-- Rollback migration 028: drop the coach feedback sentence column.
BEGIN;
ALTER TABLE coach_result DROP COLUMN IF EXISTS feedback;
COMMIT;
