-- Rollback migration 034. Apply before rolling back the feedback table.

DROP VIEW IF EXISTS training_cohort_daily;
DROP VIEW IF EXISTS training_cohort_session_facts;
DROP TABLE IF EXISTS training_journey_events;
DROP INDEX IF EXISTS idx_training_journey_sessions_id_workspace;
