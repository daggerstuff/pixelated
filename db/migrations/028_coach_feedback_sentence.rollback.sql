-- Rollback migration 028: drop the coach feedback sentence column.
--
-- Roll back the application to a release that does not read coach_result.feedback first:
-- every v34 coach GET and POST names that column, so dropping it while v34 is still
-- deployed fails those endpoints.
BEGIN;
ALTER TABLE coach_result DROP COLUMN IF EXISTS feedback;
COMMIT;
