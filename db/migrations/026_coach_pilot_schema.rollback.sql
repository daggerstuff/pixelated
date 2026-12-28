-- Rollback migration 026: drop the coach pilot serving schema.
BEGIN;
DROP VIEW IF EXISTS coach_current;
DROP TABLE IF EXISTS coach_result;
DROP FUNCTION IF EXISTS coach_rotate();
DROP TABLE IF EXISTS coach_assignment;
COMMIT;
