-- ============================================================================
-- Rollback for Migration 035: Legacy session progress schema
-- Description: Drops the tables, index, and sessions progress columns added
--              by migration 035.
-- ============================================================================

DROP TABLE IF EXISTS session_comparisons;
DROP TABLE IF EXISTS session_milestones;
DROP TABLE IF EXISTS skill_development;
DROP TABLE IF EXISTS session_analytics;

-- evaluations can predate 035 (db/session.sql bootstrap). Drop it only when
-- migration 035 created and marked it.
DO $$
DECLARE
    evaluations_oid regclass := to_regclass('evaluations');
BEGIN
    IF evaluations_oid IS NOT NULL
       AND obj_description(evaluations_oid::oid, 'pg_class') =
           'pixelated:migration-035:legacy_session_progress' THEN
        DROP TABLE IF EXISTS evaluations;
    END IF;
END $$;

DROP INDEX IF EXISTS idx_sessions_therapist_progress;

ALTER TABLE sessions
    DROP COLUMN IF EXISTS progress_metrics,
    DROP COLUMN IF EXISTS progress_snapshots,
    DROP COLUMN IF EXISTS skill_scores;
